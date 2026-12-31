// The reading agent: prepares a paper in the background and answers what the reader selects.
import { missingSetup } from '../providers.js';
import { normalize } from '../text.js';
import {
  bodySize, classifySelection, docFromScan, findAbstract, findAuthors, findReferences, findSections,
  findTitle, isScan, pageText, toLines,
} from './extract.js';
import {
  authorDetailPrompt, authorsPrompt, chatPrompt, createNdjsonParser, diagramPrompt, digestPrompt,
  explainPrompt, extractSvg, followupPrompt, parseScan, referencePrompt, scanPrompt, splitFollowups,
  visibleText,
} from './prompts.js';
import { createQueue } from './queue.js';

const MAX_AUTHOR_LOOKUPS = 8;
const PASSAGE_CHARS = 800;
const NO_SEARCH = 'Web search is not available with this provider or model.';

class TaskError extends Error {
  constructor({ code, message, action = null }) {
    super(message);
    this.code = code;
    this.action = action;
  }
}

const today = () => new Date().toISOString().slice(0, 10);
const describeError = ({ code = 'internal', message, action = null }) => ({ code, message, action });
const asText = value => (typeof value === 'string' ? value.trim() : '');

/** Text for a field that shows no links: web searches cite inside it, as in `… ([site](https://…))`. */
const asPlainText = value => asText(value)
  .replace(/\s*\((?:\[[^\]]*\]\(https?:[^\s)]+\)[,;\s]*)+\)/g, '')
  .replace(/\[([^\]]*)\]\(https?:[^\s)]+\)/g, '$1');

/** Stored papers the context came from, one entry per paper. */
function libraryItems({ seenBefore, related }) {
  const items = new Map();
  for (const { paperId, paperTitle } of seenBefore) {
    if (!items.has(paperId)) items.set(paperId, { paperId, title: paperTitle, where: 'explained earlier' });
  }
  for (const { paperId, paperTitle, where } of related) {
    if (paperId && !items.has(paperId)) items.set(paperId, { paperId, title: paperTitle, where });
  }
  return [...items.values()];
}

function nonEmpty(text) {
  if (!text) throw new TaskError({ code: 'empty', message: 'The model returned an empty answer.' });
  return text;
}

function completeAnswer(text, data) {
  const { body, followups } = splitFollowups(text);
  return {
    text: nonEmpty(body),
    data: { ...data, followups },
    events: followups.length > 0 ? [{ type: 'followups', items: followups }] : [],
  };
}

function toAuthorData(name, record) {
  const works = list => (Array.isArray(list) ? list : [])
    .filter(work => asText(work?.title))
    .map(work => ({ title: asPlainText(work.title), year: Number(work.year) || null }));
  return {
    name,
    fullName: asPlainText(record.fullName) || name,
    affiliation: asPlainText(record.affiliation),
    bio: asPlainText(record.bio),
    notable: works(record.notable),
    recent: works(record.recent),
    homepage: asText(record.homepage) || null,
  };
}

/** The pages an author record names; models do not attach citations to JSON answers. */
const toSources = list => (Array.isArray(list) ? list : [])
  .filter(source => /^https?:\/\//i.test(asText(source?.url)))
  .map(({ url, title }) => ({ url: asText(url), title: asText(title) || asText(url) }))
  .slice(0, 4);

function authorText({ name, fullName, affiliation, bio, notable, recent }) {
  const works = [...notable, ...recent].map(w => (w.year ? `${w.title} (${w.year})` : w.title));
  return [fullName !== name && fullName, affiliation, bio, ...works].filter(Boolean).join('\n');
}

/** Folds the digest's NDJSON records into one object; returns whether a record was usable. */
function addRecord(digest, record, { numPages, sections, references }) {
  const toPage = value => (Number.isInteger(value) ? Math.min(Math.max(value, 1), numPages) : null);
  switch (record.type) {
    case 'meta':
      digest.meta = {
        title: asText(record.title).slice(0, 300),
        authors: (Array.isArray(record.authors) ? record.authors : []).map(asText).filter(Boolean),
      };
      return true;
    case 'tldr':
      digest.tldr = asText(record.text);
      return true;
    case 'step': {
      const section = asText(record.section);
      digest.steps.push({
        title: asText(record.title),
        why: asText(record.why),
        section,
        page: toPage(record.page) ?? sections.find(s => s.title === section)?.page ?? null,
        minutes: Number(record.minutes) || null,
      });
      return true;
    }
    case 'concept':
      if (!asText(record.term)) return false;
      digest.concepts.push({
        term: asText(record.term),
        gloss: asText(record.gloss),
        prereq: record.prereq === true,
        page: toPage(record.page),
      });
      return true;
    case 'keyref':
      if (!references.some(r => r.n === record.n)) return false;
      digest.keyrefs.push({ n: record.n, why: asText(record.why) });
      return true;
    default:
      return false;
  }
}

/** The message handlers of the agent worker. `push(type, payload)` reaches the page unasked. */
export function createTasks({ api, stream, push }) {
  const queue = createQueue();
  let current = null;

  const pushUpdate = (p, part, fields) => {
    if (p === current) push('paper.update', { paperId: p.paperId, part, ...fields });
  };

  // ---- Shared steps ----

  /** Streams one LLM request; `emit` gets status, note and sources events. */
  async function ask(request, signal, { onDelta, emit = () => {} }) {
    const result = { provider: '', model: '', sources: [], searched: false };
    let done = false;
    for await (const event of stream('/api/llm/stream', request, signal)) {
      switch (event.type) {
        case 'start':
          result.provider = event.provider;
          result.model = event.model;
          if (request.webSearch && !event.webSearch) emit({ type: 'note', text: NO_SEARCH });
          break;
        case 'delta':
          onDelta(event.text);
          break;
        case 'status':
          result.searched = true;
          emit(event);
          break;
        case 'sources':
          result.searched = true;
          result.sources = event.sources;
          emit(event);
          break;
        case 'done':
          done = true;
          break;
        case 'error':
          throw new TaskError(event);
      }
    }
    if (done) return result;
    throw new TaskError({
      code: 'interrupted', message: 'The connection ended before the response completed.',
    });
  }

  const contextFor = (p, request, signal) =>
    api('POST', '/api/context', { paperId: p.paperId, ...request }, signal);

  const loadCard = async (key, signal) => (await api('GET', `/api/cards/${key}`, undefined, signal)).card;

  async function saveCard(p, key, fields, { provider, model, sources }) {
    const { card } = await api('PUT', `/api/cards/${key}`, {
      paperId: p.paperId, ...fields, sources, verified: sources.length > 0, provider, model,
    });
    return card;
  }

  async function pagesOf(p) {
    p.pages ??= (await api('GET', `/api/papers/${p.paperId}/text`)).pages;
    return p.pages;
  }

  /** Stores what was extracted from the text of the paper. */
  async function saveDoc(p, doc) {
    const { paper, inLibrary } = await api('PUT', `/api/papers/${p.paperId}/doc`,
      { numPages: p.numPages, ...doc });
    p.pages = doc.pages;
    p.paper = paper;
    pushUpdate(p, 'doc', { paper, inLibrary });
  }

  // ---- Cards the reader asked for ----

  /**
   * Answers one card. A recipe says what to ask and how to read the answer:
   *   context   what identifies the card and drives retrieval
   *   title     the subject shown on the card
   *   request   (pack) → LLM request
   *   complete  (whole answer) → {text, data, events}
   *   visible   (answer so far) → text to show; absent when the raw answer is not for the reader
   *   gloss     (pack) → a line known before the model answers
   *   quiet     true when library matches and a missing web search are not worth mentioning
   */
  async function runCard(p, recipe, { emit, signal, fresh = false }) {
    const { key, cached, pack } = await contextFor(p, recipe.context, signal);
    const { kind, variant = '' } = recipe.context;
    const card = {
      kind, variant, subject: recipe.title, page: recipe.page ?? null, parentKey: recipe.parentKey ?? null,
    };
    emit({ type: 'card', card: { key, ...card } });
    if (cached && !fresh) {
      emit({ type: 'cached', card: cached });
      return;
    }
    // Another run is already writing this card.
    if (signal.aborted || queue.has(key)) return;

    const gloss = recipe.gloss?.(pack);
    if (gloss) emit({ type: 'gloss', text: gloss });
    const library = recipe.quiet ? [] : libraryItems(pack);
    if (library.length > 0) emit({ type: 'library', items: library });

    const job = queue.add(async taskSignal => {
      let answer = '';
      let shown = 0;
      const result = await ask(recipe.request(pack), taskSignal, {
        emit: recipe.quiet ? event => event.type !== 'note' && emit(event) : emit,
        onDelta(delta) {
          answer += delta;
          const visible = recipe.visible?.(answer) ?? '';
          if (visible.length <= shown) return;
          emit({ type: 'delta', text: visible.slice(shown) });
          shown = visible.length;
        },
      });
      const { text, data, events = [] } = recipe.complete(answer);
      events.forEach(emit);
      return saveCard(p, key, { ...card, text, data: { ...data, gloss }, library }, result);
    }, { priority: 1, key });
    signal.addEventListener('abort', job.cancel, { once: true });
    emit({ type: 'done', card: await job.promise });
  }

  const explainRecipe = ({ subject, variant = '', page, before = '', after = '', parentKey }) => ({
    context: { kind: 'explain', subject, variant },
    title: subject,
    page,
    parentKey,
    gloss: pack => pack.glossary?.gloss,
    request: pack => explainPrompt({ pack, subject, page, before, after, mode: variant || 'explain' }),
    visible: visibleText,
    complete: text => completeAnswer(text, { before, after }),
  });

  /** `root` is the selection the conversation started from; it stays the subject throughout. */
  const followupRecipe = ({ root, question, answer, page, before = '', after = '', parentKey }) => ({
    context: { kind: 'followup', subject: root, question },
    title: question,
    page,
    parentKey,
    request: pack => followupPrompt({ pack, subject: root, page, before, after, answer, question }),
    visible: visibleText,
    complete: text => completeAnswer(text, { root, question, before, after }),
  });

  /** `turn` tells a question from the same one asked again, which deserves a new answer. */
  async function chatRecipe(p, { question, turn }) {
    const pages = await pagesOf(p);
    return {
      context: { kind: 'chat', subject: question, variant: turn },
      title: question,
      quiet: true,
      request: pack => chatPrompt({
        pack,
        paper: p.paper,
        digest: p.digest,
        // Without a key the card is still being written.
        authors: p.authors.filter(a => a.card?.key).map(a => ({ name: a.name, text: a.card.text })),
        pages,
        question,
        today: today(),
      }),
      visible: visibleText,
      complete: text => completeAnswer(text, {}),
    };
  }

  const diagramRecipe = ({ subject, answer, page, parentKey }) => ({
    context: { kind: 'diagram', subject },
    title: subject,
    page,
    parentKey,
    request: pack => diagramPrompt({ pack, subject, answer }),
    complete(text) {
      const svg = extractSvg(text);
      if (!svg) throw new TaskError({ code: 'bad_svg', message: 'The diagram could not be rendered.' });
      return { text: '', data: { svg }, events: [{ type: 'svg', svg }] };
    },
  });

  function referenceRecipe(p, { n, passage = '', page }) {
    const reference = p.paper.references.find(r => r.n === n);
    if (!reference) {
      throw new TaskError({ code: 'not_found', message: `Reference ${n} is not in the list.` });
    }
    const { raw, label } = reference;
    return {
      context: { kind: 'reference', subject: raw, variant: String(n), passage },
      title: `${label ?? `#${n}`} ${raw.slice(0, 80)}`,
      page,
      gloss: () => raw,
      request: pack => referencePrompt({ pack, raw, passage: pack.passage, today: today() }),
      visible: text => text,
      complete: text => ({ text: nonEmpty(text.trim()), data: { n, passage } }),
    };
  }

  const authorDetailRecipe = (p, { name, known, parentKey }) => ({
    context: { kind: 'author_detail', subject: name },
    title: name,
    parentKey,
    request: pack => authorDetailPrompt({
      name, paper: p.paper, previous: [known, pack.previous].filter(Boolean).join('\n\n'), today: today(),
    }),
    visible: text => text,
    complete: text => ({ text: nonEmpty(text.trim()), data: { known } }),
  });

  /** The passage around the first mention of a term, for cards not opened from a selection. */
  async function findPassage(p, term, page) {
    const pages = await pagesOf(p);
    const wanted = term.toLowerCase();
    for (const number of [page ?? 1, ...pages.map((_, i) => i + 1)]) {
      const text = pages[number - 1] ?? '';
      const at = text.toLowerCase().indexOf(wanted);
      if (at < 0) continue;
      const end = at + term.length;
      return {
        page: number,
        before: text.slice(Math.max(0, at - PASSAGE_CHARS), at).replace(/\s+/g, ' ').trim(),
        after: text.slice(end, end + PASSAGE_CHARS).replace(/\s+/g, ' ').trim(),
      };
    }
    return { page };
  }

  async function parentText(card, signal) {
    if (!card.parentKey) return '';
    try {
      return (await loadCard(card.parentKey, signal)).text;
    } catch (error) {
      if (error.code === 'not_found') return '';
      throw error;
    }
  }

  async function regenerate(p, card, io) {
    const again = { ...io, fresh: true };
    const { subject, variant, page, parentKey, data } = card;
    switch (card.kind) {
      case 'explain':
        return runCard(p, explainRecipe({ subject, variant, page, parentKey, ...data }), again);
      case 'followup':
        return runCard(p, followupRecipe({
          ...data, answer: await parentText(card, io.signal), page, parentKey,
        }), again);
      case 'diagram':
        return runCard(p, diagramRecipe({
          subject, answer: await parentText(card, io.signal), page, parentKey,
        }), again);
      case 'reference':
        return runCard(p, referenceRecipe(p, { ...data, page }), again);
      case 'chat':
        return runCard(p, await chatRecipe(p, { question: subject, turn: variant }), again);
      case 'author':
        return runAuthor(p, subject, again);
      case 'author_detail':
        return runCard(p, authorDetailRecipe(p, { name: subject, known: data.known, parentKey }), again);
    }
  }

  async function runAction(p, { cardKey, action, question }, io) {
    const card = await loadCard(cardKey, io.signal);
    const { key: parentKey, subject, page, data } = card;
    switch (action) {
      case 'regenerate':
        return regenerate(p, card, io);
      case 'simpler':
      case 'deeper': {
        // For a follow-up the question is the subject and its answer is the passage.
        const around = card.kind === 'followup' ? { after: card.text.slice(0, PASSAGE_CHARS) } : data;
        return runCard(p, explainRecipe({
          subject, variant: action, page, before: around.before, after: around.after, parentKey,
        }), io);
      }
      case 'diagram':
        return runCard(p, diagramRecipe({ subject, answer: card.text, page, parentKey }), io);
      case 'followup':
        return runCard(p, followupRecipe({
          root: data.root ?? subject, question, answer: card.text, page,
          before: data.before, after: data.after, parentKey,
        }), io);
      case 'author_detail':
        return runCard(p, authorDetailRecipe(p, { name: subject, known: card.text, parentKey }), io);
    }
  }

  // ---- Authors ----

  function setAuthor(p, key, fields) {
    const author = p.authors.find(a => a.key === key);
    if (!author) return;
    Object.assign(author, fields);
    pushUpdate(p, 'authors', { authors: p.authors });
  }

  /** Looks up `[{name, key}]` in one request; resolves to a Map of key → saved card. */
  function lookUpAuthors(p, wanted, { priority, emit, signal }) {
    const byName = new Map(wanted.map(author => [normalize(author.name), author]));
    const job = queue.add(async taskSignal => {
      const found = new Map();
      const parser = createNdjsonParser(record => {
        const author = record.type === 'author' && byName.get(normalize(asText(record.name)));
        if (!author || found.has(author.key)) return;
        const data = toAuthorData(author.name, record);
        found.set(author.key, { data, sources: toSources(record.sources) });
        // Whether the facts are backed by sources is known only when the answer ends.
        setAuthor(p, author.key, { status: 'ready', card: { data, sources: [], verified: null } });
      });
      const result = await ask(authorsPrompt({
        paper: p.paper, names: wanted.map(author => author.name), today: today(),
      }), taskSignal, { emit, onDelta: parser.push });
      parser.end();
      const saved = new Map();
      for (const [key, { data, sources }] of found) {
        // Pages named without a search would come from the model's memory.
        const card = await saveCard(p, key,
          { kind: 'author', subject: data.name, text: authorText(data), data },
          { ...result, sources: result.searched ? sources : [] });
        saved.set(key, card);
        setAuthor(p, key, { status: 'ready', card, error: null });
      }
      return saved;
    }, { priority });
    signal.addEventListener('abort', job.cancel, { once: true });
    for (const { key } of wanted) p.lookups.set(key, job.promise);
    return job.promise.finally(() => {
      for (const { key } of wanted) p.lookups.delete(key);
    });
  }

  async function runAuthor(p, name, { emit, signal, fresh = false }) {
    const { key, cached } = await contextFor(p, { kind: 'author', subject: name }, signal);
    emit({ type: 'card', card: { key, kind: 'author', subject: name, page: null, parentKey: null } });
    if (cached && !fresh) {
      emit({ type: 'cached', card: cached });
      return;
    }
    emit({ type: 'status', status: 'searching' });
    // The background lookup may be about to find this author anyway.
    const underway = await p.lookups.get(key)?.catch(() => null);
    if (signal.aborted) return;
    const card = underway?.get(key) ??
      (await lookUpAuthors(p, [{ name, key }], { priority: 1, emit, signal })).get(key);
    if (!card) throw new TaskError({ code: 'not_found', message: 'No information found.' });
    emit({ type: 'done', card });
  }

  /** Shows the authors with what the library already knows about them. */
  async function listAuthors(p, canAsk) {
    const { authors } = await api('GET', `/api/authors?paperId=${p.paperId}`);
    p.authors = authors.slice(0, MAX_AUTHOR_LOOKUPS).map(({ name, key, card, alsoIn }) => ({
      name, key, card, alsoIn, status: card ? 'ready' : canAsk ? 'pending' : 'idle', error: null,
    }));
    pushUpdate(p, 'authors', { authors: p.authors });
  }

  async function prepareAuthors(p, canAsk) {
    if (p.preparingAuthors) return;
    p.preparingAuthors = true;
    try {
      await listAuthors(p, canAsk);
      const missing = p.authors.filter(author => author.status === 'pending');
      if (missing.length > 0 && p === current) await fillAuthors(p, missing);
    } finally {
      p.preparingAuthors = false;
    }
  }

  async function fillAuthors(p, missing) {
    let error = null;
    try {
      await lookUpAuthors(p, missing, { priority: 0, signal: p.abort.signal });
    } catch (reason) {
      error = describeError(reason);
    }
    // The list may have been read again meanwhile, so look at the authors as they are now.
    const keys = new Set(missing.map(author => author.key));
    for (const { key, card } of p.authors) {
      if (keys.has(key) && !card?.key) setAuthor(p, key, { status: 'error', card: null, error });
    }
  }

  // ---- Reading plan ----

  /** The model reads names off the first page more reliably than the layout rules do. */
  async function applyMeta(p, { title, authors }) {
    const patch = { ...(title && { title }), ...(authors.length > 0 && { authors }) };
    if (Object.keys(patch).length === 0) return;
    const { paper } = await api('PATCH', `/api/papers/${p.paperId}`, patch);
    p.paper = paper;
    pushUpdate(p, 'doc', { paper });
  }

  async function writeDigest(p, digest, signal) {
    const { key, pack } = await contextFor(p, { kind: 'digest', subject: '' }, signal);
    const pages = await pagesOf(p);
    const { sections, references } = p.paper;
    let named = null;
    const parser = createNdjsonParser(record => {
      if (!addRecord(digest, record, { numPages: p.numPages, sections, references })) return;
      pushUpdate(p, 'digest', { digest, done: false });
      if (record.type === 'meta') {
        named = applyMeta(p, digest.meta).catch(console.error)
          .then(() => runInBackground(prepareAuthors(p, true)));
      }
    });
    const result = await ask(digestPrompt({
      paper: p.paper, sections, references, pages, briefs: pack.briefs, today: today(),
    }), signal, { onDelta: parser.push });
    parser.end();
    if (!digest.tldr && digest.steps.length === 0) {
      throw new TaskError({
        code: 'bad_digest', message: 'The answer did not contain a reading plan.',
      });
    }
    await named;
    const glossary = digest.concepts.map(c => `${c.term}: ${c.gloss}`);
    await saveCard(p, key,
      { kind: 'digest', subject: '', text: [digest.tldr, ...glossary].join('\n'), data: digest }, result);
  }

  async function prepareDigest(p) {
    const key = `digest ${p.paperId}`;
    if (p !== current || p.digest || queue.has(key)) return;
    const digest = { meta: null, tldr: '', steps: [], concepts: [], keyrefs: [] };
    pushUpdate(p, 'digest', { digest, done: false });
    const job = queue.add(signal => writeDigest(p, digest, signal), { key });
    p.abort.signal.addEventListener('abort', job.cancel, { once: true });
    try {
      await job.promise;
      p.digest = digest;
      pushUpdate(p, 'digest', { digest, done: true });
    } catch (error) {
      if (p !== current) return;
      pushUpdate(p, 'digest', { digest, done: true, error: describeError(error) });
    }
    // Without a meta record the author lookup is still waiting for the names.
    if (!digest.meta) await prepareAuthors(p, true);
  }

  function runInBackground(work) {
    work.catch(error => {
      if (error.name !== 'AbortError') console.error(error);
    });
  }

  async function prepare(p) {
    const canAsk = missingSetup(await api('GET', '/api/providers')) === null;
    if (p !== current || !p.paper.hasDoc) return;
    if (canAsk && !p.digest) {
      // The lookup itself waits for the names the digest reads off the first page.
      await listAuthors(p, true);
      await prepareDigest(p);
    } else {
      await prepareAuthors(p, canAsk);
    }
  }

  // ---- Messages ----

  /** Wraps a handler that drives one card: errors reach the card, cancelled work stays silent. */
  const cardRun = handler => async (payload, { emit, signal }) => {
    const p = current;
    if (payload.paperId !== p?.paperId) return;
    const linked = AbortSignal.any([signal, p.abort.signal]);
    try {
      await handler(p, payload, { emit, signal: linked });
    } catch (error) {
      if (linked.aborted) return;
      if (error.code === undefined) console.error(error);
      emit({ type: 'error', ...describeError(error) });
    }
  };

  return {
    'paper.open'({ paperId, numPages, outline, info, paper, digest, scan }) {
      current?.abort.abort();
      current = {
        paperId, numPages, outline, info, paper,
        digest: digest?.data ?? null,
        lines: [],
        /** Page number → the lines a model read off that page of a scan. */
        scan: new Map(scan.map(({ page, lines }) => [page, lines])),
        pages: null,
        firstPage: null,
        authors: [],
        preparingAuthors: false,
        /** Author card key → promise of the lookup that includes it. */
        lookups: new Map(),
        abort: new AbortController(),
      };
      if (paper.hasDoc) runInBackground(prepare(current));
      else if (scan.length > 0) pushUpdate(current, 'notice', { code: 'no_text' });
    },

    'paper.page'(message) {
      const p = current;
      if (message.paperId !== p?.paperId) return;
      if (message.page === 1) p.firstPage = { width: message.width, height: message.height };
      p.lines.push(toLines(message));
    },

    async 'paper.pagesDone'({ paperId }) {
      const p = current;
      if (paperId !== p?.paperId) return;
      const pages = p.lines.map(pageText);
      if (isScan(pages)) {
        pushUpdate(p, 'notice', { code: 'no_text' });
        return;
      }
      const lines = p.lines.flat();
      const body = bodySize(lines);
      const { title, end } = findTitle(p.lines[0], p.firstPage.height, p.info, p.paper.name);
      await saveDoc(p, {
        title,
        authors: findAuthors(p.lines[0], end, p.info),
        abstract: findAbstract(lines),
        pages,
        sections: findSections(lines, p.outline, body),
        references: findReferences(lines, body, p.firstPage.width),
      });
      p.lines = [];
      await prepare(p);
    },

    /** Has the model read one page of a scan; resolves to its `{box, role, text}` lines. */
    async 'scan.page'({ paperId, page, image }) {
      const p = current;
      if (paperId !== p?.paperId) return [];
      const { signal } = p.abort;
      let answer = '';
      try {
        await ask(scanPrompt({ image, page, numPages: p.numPages }), signal, {
          onDelta(delta) { answer += delta; },
        });
      } catch (error) {
        if (signal.aborted) return [];
        throw error;
      }
      const lines = parseScan(answer);
      if (!lines) throw new TaskError({ code: 'bad_scan', message: `The model could not read page ${page}.` });
      await api('PUT', `/api/papers/${paperId}/scan/${page}`, { lines });
      p.scan.set(page, lines);
      return lines;
    },

    /** All pages of a scan have been read: from here on it is a paper like any other. */
    async 'scan.done'({ paperId }) {
      const p = current;
      if (paperId !== p?.paperId) return;
      const doc = docFromScan(Array.from({ length: p.numPages }, (_, i) => p.scan.get(i + 1)));
      if (doc.pages.every(text => text === '')) {
        throw new TaskError({ code: 'no_text', message: 'The model found no text on the pages of this PDF.' });
      }
      doc.title ||= findTitle([], 0, p.info, p.paper.name).title;
      await saveDoc(p, doc);
      pushUpdate(p, 'notice', { code: null });
      runInBackground(prepare(p));
    },

    /** A provider was connected, or the reader asked to try again. */
    async prepare() {
      if (current) await prepare(current);
    },

    async digest({ paperId }) {
      if (paperId === current?.paperId) await prepareDigest(current);
    },

    select: cardRun(async (p, { text, page, before, after }, io) => {
      const { authors, references } = p.paper;
      const choice = classifySelection(text, { authors, references, page });
      if (choice.kind === 'author') return runAuthor(p, choice.name, io);
      if (choice.kind === 'explain') {
        return runCard(p, explainRecipe({ subject: text, page, before, after }), io);
      }
      const [first, ...rest] = choice.ns;
      if (rest.length > 0) {
        push('cards.more', { items: rest.map(n => ({ paperId: p.paperId, kind: 'reference', n })) });
      }
      const passage = `${before} ${text} ${after}`;
      return runCard(p, referenceRecipe(p, { n: first, passage, page }), io);
    }),

    'card.open': cardRun(async (p, { kind, subject, n, page }, io) => {
      if (kind === 'reference') return runCard(p, referenceRecipe(p, { n }), io);
      if (kind === 'author') return runAuthor(p, subject, io);
      return runCard(p, explainRecipe({ subject, ...await findPassage(p, subject, page) }), io);
    }),

    chat: cardRun(async (p, message, io) => runCard(p, await chatRecipe(p, message), io)),

    action: cardRun(runAction),
  };
}
