import { once } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import { pipeline } from 'node:stream';
import { withReaderInstructions } from '../web/src/agent/prompts.js';
import { INSTRUCTIONS_LIMIT } from '../web/src/config.js';
import { normalize } from '../web/src/text.js';
import * as chatgpt from './auth/chatgpt.mjs';
import * as openrouter from './auth/openrouter.mjs';
import { authorsFor, buildContext } from './context.mjs';
import { downloadPdf } from './download.mjs';
import { HttpError, readBytes, readJson, sendJson } from './http.mjs';
import { streamLLM } from './llm/index.mjs';
import * as providers from './llm/providers.mjs';
import { GLOBAL_KINDS, PAPER_KINDS, sha256hex } from './store.mjs';

const THREAD_KINDS = ['explain', 'followup', 'diagram', 'reference', 'chat'];
/** Extracted text of a long book still has to fit. */
const DOC_LIMIT = 20_000_000;
const PROMPT_LIMIT = 400_000;

const badRequest = message => new HttpError(400, 'bad_request', message);

function check(condition, message) {
  if (!condition) throw badRequest(message);
}

const isObject = v => v !== null && typeof v === 'object' && !Array.isArray(v);
const isString = v => typeof v === 'string';
const isStrings = v => Array.isArray(v) && v.every(isString);
const isObjects = v => Array.isArray(v) && v.every(isObject);
const isPage = v => v === null || Number.isInteger(v);

const IMAGE_URL = /^data:image\/(?:jpeg|png);base64,[A-Za-z0-9+/]+={0,2}$/;
const isPart = ({ type, text, url }) =>
  (type === 'text' && isString(text)) || (type === 'image' && isString(url) && IMAGE_URL.test(url));
const isContent = v => isString(v) || (isObjects(v) && v.length > 0 && v.every(isPart));
const textLength = content => (isString(content)
  ? content.length
  : content.reduce((sum, part) => sum + (part.text?.length ?? 0), 0));

function requirePaper(ctx, id) {
  const paper = ctx.store.getPaper(id);
  if (!paper) throw new HttpError(404, 'not_found', 'This paper is not in the library.');
  return paper;
}

/** References of `paper` that are themselves stored papers, by reference number. */
function inLibrary(ctx, paper) {
  const others = ctx.store.otherPapers(paper.id)
    .map(other => ({ id: other.id, title: other.title, norm: normalize(other.title) }))
    .filter(other => other.norm.length >= 12);
  const found = {};
  if (others.length === 0) return found;
  for (const { n, raw } of paper.references) {
    const entry = normalize(raw);
    const match = others.find(other => entry.includes(other.norm));
    if (match) found[n] = { paperId: match.id, title: match.title };
  }
  return found;
}

function uploadName(header) {
  let name;
  try {
    name = decodeURIComponent(header ?? '');
  } catch {
    name = '';
  }
  return path.basename(name.replaceAll('\\', '/')).slice(0, 200) || 'document.pdf';
}

async function uploadPaper(ctx, req, res) {
  const bytes = await readBytes(req);
  if (bytes.subarray(0, 5).toString('latin1') !== '%PDF-') {
    throw new HttpError(415, 'not_pdf', 'This file is not a PDF.');
  }
  addPaper(ctx, res, bytes, req.headers['x-file-name']);
}

/** `name` may be percent-encoded. */
function addPaper(ctx, res, bytes, name) {
  const id = sha256hex(bytes);
  ctx.store.writePdf(id, bytes);
  const { known } = ctx.store.upsertPaper({ id, name: uploadName(name), bytes: bytes.length });
  sendJson(res, 200, { id, known, paper: ctx.store.getPaper(id) });
}

async function importPaper(ctx, req, res) {
  const { url } = await readJson(req);
  check(isString(url) && url.length <= 4000, 'url must be a string.');
  const abort = new AbortController();
  res.on('close', () => abort.abort());
  const { bytes, name } = await downloadPdf(url.trim(), { signal: abort.signal, isPrivate: ctx.isPrivate });
  addPaper(ctx, res, bytes, name);
}

function getPaper(ctx, req, res, [id]) {
  ctx.store.touchPaper(id);
  const paper = requirePaper(ctx, id);
  sendJson(res, 200, {
    paper,
    digest: ctx.store.listCards(id, ['digest'])[0] ?? null,
    cards: ctx.store.listCards(id, THREAD_KINDS),
    inLibrary: inLibrary(ctx, paper),
    scan: ctx.store.getScan(id),
  });
}

function getPaperFile(ctx, req, res, [id]) {
  requirePaper(ctx, id);
  const file = ctx.store.pdfPath(id);
  const stat = fs.statSync(file, { throwIfNoEntry: false });
  if (!stat) throw new HttpError(404, 'not_found', 'The PDF file is missing from the library.');
  res.writeHead(200, {
    'Content-Type': 'application/pdf',
    'Content-Length': stat.size,
    'Cache-Control': 'private, no-cache',
  });
  pipeline(fs.createReadStream(file), res, () => {}); // closes the file when the browser leaves
}

function getPaperText(ctx, req, res, [id]) {
  requirePaper(ctx, id);
  sendJson(res, 200, { pages: ctx.store.getPages(id) });
}

async function putDoc(ctx, req, res, [id]) {
  const body = await readJson(req, DOC_LIMIT);
  requirePaper(ctx, id);
  const { numPages, title, authors, abstract, pages, sections, references } = body;
  check(Number.isInteger(numPages) && numPages >= 0, 'numPages must be a whole number.');
  check(isString(title) && isString(abstract), 'title and abstract must be strings.');
  check(isStrings(authors) && isStrings(pages), 'authors and pages must be arrays of strings.');
  check(isObjects(sections) && sections.every(s => isString(s.title) && isPage(s.page)),
    'sections must be an array of {title, page, level}.');
  check(isObjects(references) && references.every(r => Number.isInteger(r.n) && isString(r.raw)),
    'references must be an array of {n, label, raw, year}.');
  ctx.store.saveDoc(id, { numPages, title, authors, abstract, pages, sections, references });
  const paper = ctx.store.getPaper(id);
  sendJson(res, 200, { paper, inLibrary: inLibrary(ctx, paper) });
}

async function putScanPage(ctx, req, res, [id, page]) {
  const { lines } = await readJson(req);
  requirePaper(ctx, id);
  check(isObjects(lines) && lines.every(({ box, role, text }) => isString(role) && isString(text) &&
    Array.isArray(box) && box.length === 4 && box.every(Number.isInteger)),
  'lines must be an array of {box, role, text}.');
  ctx.store.saveScanPage(id, Number(page), lines);
  sendJson(res, 200, { ok: true });
}

async function patchPaper(ctx, req, res, [id]) {
  const { title, authors, progress } = await readJson(req);
  requirePaper(ctx, id);
  const patch = {};
  if (title !== undefined) {
    check(isString(title), 'title must be a string.');
    patch.title = title;
  }
  if (authors !== undefined) {
    check(isStrings(authors), 'authors must be an array of strings.');
    patch.authors = authors;
  }
  if (progress !== undefined) {
    check(isObject(progress) && Array.isArray(progress.doneSteps) &&
      progress.doneSteps.every(Number.isInteger), 'progress must be {doneSteps: number[]}.');
    patch.progress = { doneSteps: progress.doneSteps };
  }
  ctx.store.patchPaper(id, patch);
  sendJson(res, 200, { paper: ctx.store.getPaper(id) });
}

function deletePaper(ctx, req, res, [id]) {
  requirePaper(ctx, id);
  ctx.store.deletePaper(id);
  sendJson(res, 200, { ok: true });
}

async function putCard(ctx, req, res, [key]) {
  const body = await readJson(req);
  const {
    kind, subject, variant = '', text = '', data = {}, sources = [], library = [],
    verified = false, page = null, parentKey = null, provider = '', model = '',
  } = body;
  const global = GLOBAL_KINDS.has(kind);
  check(global || PAPER_KINDS.has(kind), 'Unknown card kind.');
  check([subject, variant, text, provider, model].every(isString),
    'subject, variant, text, provider and model must be strings.');
  check(isObject(data) && isObjects(sources) && isObjects(library),
    'data must be an object; sources and library must be arrays of objects.');
  check(typeof verified === 'boolean' && isPage(page) &&
    (parentKey === null || isString(parentKey)), 'verified, page or parentKey has a wrong type.');
  check(global || isString(body.paperId), 'paperId is required for this card kind.');
  if (!global) requirePaper(ctx, body.paperId);
  ctx.store.putCard({
    key, paperId: global ? null : body.paperId, kind, subject, variant, text, data, sources,
    library, verified, page, parentKey, provider, model,
  });
  sendJson(res, 200, { card: ctx.store.getCard(key) });
}

function getCard(ctx, req, res, [key]) {
  const card = ctx.store.getCard(key);
  if (!card) throw new HttpError(404, 'not_found', 'This card is no longer in the library.');
  sendJson(res, 200, { card });
}

async function postContext(ctx, req, res) {
  const body = await readJson(req);
  const { paperId, kind, subject, variant = '', passage = '', question = '' } = body;
  check(GLOBAL_KINDS.has(kind) || PAPER_KINDS.has(kind), 'Unknown card kind.');
  check([paperId, subject, variant, passage, question].every(isString),
    'paperId, subject, variant, passage and question must be strings.');
  if (PAPER_KINDS.has(kind)) requirePaper(ctx, paperId);
  sendJson(res, 200,
    buildContext(ctx.store, { paperId, kind, subject, variant, passage, question }));
}

function getAuthors(ctx, req, res, params, url) {
  const id = url.searchParams.get('paperId') ?? '';
  requirePaper(ctx, id);
  sendJson(res, 200, { authors: authorsFor(ctx.store, id) });
}

async function postStream(ctx, req, res) {
  const { tier, system, messages, webSearch, maxTokens, personal = false } = await readJson(req);
  check(tier === 'quick' || tier === 'deep', 'tier must be quick or deep.');
  check(typeof personal === 'boolean', 'personal must be true or false.');
  check(isString(system), 'system must be a string.');
  check(isObjects(messages) && messages.length > 0 && messages.every(m =>
    (m.role === 'user' || m.role === 'assistant') && isContent(m.content)),
  'messages must be a non-empty array of {role, content}.');
  check(typeof webSearch === 'boolean', 'webSearch must be true or false.');
  check(Number.isInteger(maxTokens) && maxTokens >= 256 && maxTokens <= 8192,
    'maxTokens must be between 256 and 8192.');
  const length = messages.reduce((sum, m) => sum + textLength(m.content), system.length);
  if (length > PROMPT_LIMIT) throw new HttpError(413, 'too_large', 'The prompt is too long.');

  const abort = new AbortController();
  res.on('close', () => abort.abort());
  res.writeHead(200, {
    'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-store',
  });
  const instructions = personal ? ctx.store.getSetting('instructions', '') : '';
  const request = {
    tier,
    system: withReaderInstructions(system, instructions),
    messages,
    webSearch,
    // An answer in another language or in more detail needs more room.
    maxTokens: instructions ? Math.min(maxTokens * 2, 8192) : maxTokens,
  };
  for await (const event of streamLLM(ctx, request, abort.signal)) {
    if (!res.write(`data: ${JSON.stringify(event)}\n\n`)) {
      await once(res, 'drain', { signal: abort.signal }).catch(() => {});
    }
  }
  res.end();
}

const sendStatus = (ctx, res) => sendJson(res, 200, providers.status(ctx));

async function getModels(ctx, req, res, [id]) {
  sendJson(res, 200, { models: await providers.listModels(ctx, id) });
}

/** Anything else cannot be sent in a header, and the error about it would show the key. */
const isKey = v => isString(v) && /^[\x21-\x7e]*$/.test(v.trim());

async function putAnthropic(ctx, req, res) {
  const { key } = await readJson(req);
  check(isKey(key) && key.trim(), 'Enter an API key.');
  providers.connectAnthropic(ctx, key.trim());
  sendStatus(ctx, res);
}

async function putCompat(ctx, req, res) {
  const { baseUrl, apiStyle, key } = await readJson(req);
  const url = isString(baseUrl) ? URL.parse(baseUrl.trim()) : null;
  check(url && /^https?:$/.test(url.protocol), 'Enter a base URL that starts with http or https.');
  check(!url.username && !url.password && !url.search && !url.hash,
    'The base URL must not contain a user name, a password or a query.');
  check(apiStyle === 'responses' || apiStyle === 'chat', 'apiStyle must be responses or chat.');
  check(key === undefined || isKey(key), 'This is not a valid API key.');
  providers.connectCompat(ctx, {
    baseUrl: baseUrl.trim().replace(/\/+$/, ''), apiStyle, key: key?.trim(),
  });
  sendStatus(ctx, res);
}

async function deleteProvider(ctx, req, res, [id]) {
  await providers.disconnect(ctx, id);
  sendStatus(ctx, res);
}

async function putSettings(ctx, req, res) {
  const { provider, models, ui, instructions } = await readJson(req);
  if (instructions !== undefined) {
    check(isString(instructions) && instructions.length <= INSTRUCTIONS_LIMIT,
      `instructions must be a string of up to ${INSTRUCTIONS_LIMIT} characters.`);
  }
  if (provider !== undefined) {
    check(providers.isConnected(ctx, provider), 'This provider is not connected.');
  }
  if (models !== undefined) {
    check(isObject(models) && Object.entries(models).every(([id, m]) =>
      providers.PROVIDERS.includes(id) && isObject(m) && isString(m.quick) && isString(m.deep)),
    'models must be {provider: {quick, deep}}.');
  }
  if (ui !== undefined) {
    check(isObject(ui) && typeof ui.chatgptWelcomed === 'boolean',
      'ui must be {chatgptWelcomed: boolean}.');
  }
  if (provider !== undefined) ctx.store.setSetting('provider', provider);
  if (models !== undefined) {
    ctx.store.setSetting('models', { ...ctx.store.getSetting('models', {}), ...models });
  }
  if (ui !== undefined) ctx.store.setSetting('ui', { chatgptWelcomed: ui.chatgptWelcomed });
  if (instructions !== undefined) ctx.store.setSetting('instructions', instructions.trim());
  sendStatus(ctx, res);
}

const ID = '([0-9a-f]{64})';
const PROVIDER = `(${providers.PROVIDERS.join('|')})`;
const paperPath = suffix => new RegExp(`^/api/papers/${ID}${suffix}$`);

const ROUTES = [
  ['GET', /^\/api\/health$/, (ctx, req, res) => sendJson(res, 200, { ok: true })],
  ['POST', /^\/api\/papers$/, uploadPaper],
  ['POST', /^\/api\/papers\/import$/, importPaper],
  ['GET', /^\/api\/papers$/, (ctx, req, res) => sendJson(res, 200, { papers: ctx.store.listPapers() })],
  ['GET', paperPath(''), getPaper],
  ['PATCH', paperPath(''), patchPaper],
  ['DELETE', paperPath(''), deletePaper],
  ['GET', paperPath('/file'), getPaperFile],
  ['GET', paperPath('/text'), getPaperText],
  ['PUT', paperPath('/doc'), putDoc],
  ['PUT', paperPath('/scan/([1-9]\\d{0,4})'), putScanPage],
  ['PUT', new RegExp(`^/api/cards/${ID}$`), putCard],
  ['GET', new RegExp(`^/api/cards/${ID}$`), getCard],
  ['POST', /^\/api\/context$/, postContext],
  ['GET', /^\/api\/authors$/, getAuthors],
  ['POST', /^\/api\/llm\/stream$/, postStream],
  ['GET', /^\/api\/providers$/, (ctx, req, res) => sendStatus(ctx, res)],
  ['GET', new RegExp(`^/api/providers/${PROVIDER}/models$`), getModels],
  ['PUT', /^\/api\/providers\/anthropic$/, putAnthropic],
  ['PUT', /^\/api\/providers\/compat$/, putCompat],
  ['DELETE', new RegExp(`^/api/providers/${PROVIDER}$`), deleteProvider],
  ['PUT', /^\/api\/settings$/, putSettings],
  ['GET', /^\/auth\/chatgpt\/start$/, chatgpt.start],
  ['GET', /^\/auth\/callback$/, chatgpt.callback],
  ['GET', /^\/auth\/openrouter\/start$/, openrouter.start],
  ['GET', /^\/auth\/openrouter\/callback\/([\w-]{43})$/, openrouter.callback],
];

/** Runs the matching route; resolves false when none matches. */
export async function handleApi(ctx, req, res, url) {
  for (const [method, pattern, handler] of ROUTES) {
    if (method !== req.method) continue;
    const match = pattern.exec(url.pathname);
    if (!match) continue;
    await handler(ctx, req, res, match.slice(1), url);
    return true;
  }
  return false;
}
