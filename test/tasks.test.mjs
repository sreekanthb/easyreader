// The agent's tasks against the real server and a mock model; only the browser is missing.
import test from 'node:test';
import assert from 'node:assert/strict';
import { getDocument } from '../node_modules/pdfjs-dist/legacy/build/pdf.mjs';
import { createTasks } from '../web/src/agent/tasks.js';
import { ApiError } from '../web/src/api.js';
import { SYSTEM } from '../web/src/agent/prompts.js';
import { fixture, startApp } from './helpers/app.mjs';
import { startMockLLM } from './helpers/mock-llm.mjs';

async function readPages(name) {
  const task = getDocument({ data: new Uint8Array(fixture(name)), verbosity: 0 });
  const doc = await task.promise;
  const pages = [];
  for (let number = 1; number <= doc.numPages; number++) {
    const { items } = await (await doc.getPage(number)).getTextContent();
    pages.push({
      page: number, width: 612, height: 792,
      items: items.map(i => [i.str, i.transform[4], i.transform[5], i.transform[3], i.hasEOL ? 1 : 0, i.width]),
    });
  }
  await task.destroy();
  return pages;
}

async function setup(t, { connect = true } = {}) {
  const mock = await startMockLLM();
  t.after(mock.close);
  const server = await startApp(t);
  const useMock = async (apiStyle = 'responses') => {
    await server.json('PUT', '/api/providers/compat', { baseUrl: `${mock.url}/v1`, apiStyle, key: '' });
    await server.json('PUT', '/api/settings', { models: { compat: { quick: 'mock', deep: 'mock' } } });
  };
  if (connect) await useMock();

  const api = async (method, path, body) => {
    const response = await server.call(method, path, body);
    const result = await response.json();
    if (!response.ok) throw new ApiError(response.status, result.error.code, result.error.message);
    return result;
  };
  async function* stream(path, body, signal) {
    const response = await fetch(server.origin + path, {
      method: 'POST', headers: { Origin: server.origin, 'Content-Type': 'application/json' },
      body: JSON.stringify(body), signal,
    });
    for (const frame of (await response.text()).split('\n\n').filter(Boolean)) yield JSON.parse(frame.slice(6));
  }

  const pushes = [];
  const waiting = new Set();
  const tasks = createTasks({
    api, stream,
    push(type, payload) {
      pushes.push({ type, ...structuredClone(payload) });
      for (const check of waiting) check();
    },
  });
  /** Resolves with the first push, past or future, that satisfies `matches`. */
  const pushed = matches => new Promise(resolve => {
    const check = () => {
      const found = pushes.find(matches);
      if (!found) return;
      waiting.delete(check);
      resolve(found);
    };
    waiting.add(check);
    check();
  });

  /** With `asScan` the pages are opened as if they were pictures. */
  async function open(name, { asScan = false } = {}) {
    const { body: { id: paperId } } = await server.upload(name);
    const { paper, digest, scan } = await api('GET', `/api/papers/${paperId}`);
    const pages = await readPages(name);
    if (asScan) for (const page of pages) page.items = [];
    pushes.length = 0;
    tasks['paper.open']({ paperId, numPages: pages.length, outline: [], info: {}, paper, digest, scan });
    if (!paper.hasDoc && scan.length === 0) {
      for (const page of pages) tasks['paper.page']({ paperId, ...page });
      await tasks['paper.pagesDone']({ paperId });
    }
    return paperId;
  }
  const settled = () => Promise.all([
    pushed(p => p.part === 'digest' && p.done),
    pushed(p => p.part === 'authors' && p.authors.every(a => a.status === 'ready' && a.card.key)),
  ]);

  async function run(type, payload, signal = new AbortController().signal) {
    const events = [];
    await tasks[type](payload, { emit: event => events.push(structuredClone(event)), signal });
    return events;
  }
  return { ...server, api, mock, useMock, tasks, open, settled, pushes, pushed, run };
}

const kinds = events => events.map(e => e.type).filter((type, i, all) => type !== all[i - 1]);
const asked = (mock, system) => mock.requests.filter(r => r.body.instructions === system).length;

test('opening a paper extracts it, plans the reading and looks up the authors', async t => {
  const { api, mock, open, settled, pushed } = await setup(t);
  const paperId = await open('sample-paper.pdf');
  const { paper } = await pushed(p => p.part === 'doc');
  assert.equal(paper.title, 'Tiny Networks for Zip Code Digits');
  assert.deepEqual(paper.authors, ['Ada Example', 'Bob Sample']);
  assert.match(paper.abstract, /^We train a small .* generalizes well \[1\]\.$/);
  assert.deepEqual(paper.sections.map(s => [s.title, s.page]),
    [['Abstract', 1], ['1 Introduction', 1], ['2 Method', 2], ['3 Results', 2], ['References', 3]]);
  assert.deepEqual(paper.references.map(r => [r.label, r.raw.slice(0, 12), r.year]),
    [['[1]', 'Y. LeCun, B.', '1989'], ['[2]', 'D. Rumelhart', '1986']]);

  const [{ digest }, { authors }] = await settled();
  assert.equal(digest.tldr, 'Mock summary of the paper.');
  assert.deepEqual(digest.steps.map(s => s.page), [1, 2, 2]);
  assert.equal(digest.concepts[0].term, 'backpropagation');
  assert.deepEqual(authors.map(a => [a.name, a.card.data.affiliation, a.card.verified, a.card.sources]), [
    ['Ada Example', 'Mock University', true,
      [{ title: 'Profile of Ada Example', url: 'https://example.org/Ada%20Example' }]],
    ['Bob Sample', 'Mock University', true,
      [{ title: 'Profile of Bob Sample', url: 'https://example.org/Bob%20Sample' }]],
  ]);

  const stored = await api('GET', `/api/papers/${paperId}`);
  assert.deepEqual(stored.digest.data.steps, digest.steps);
  assert.deepEqual([asked(mock, SYSTEM.digest), asked(mock, SYSTEM.authors)], [1, 1]);

  await open('sample-paper.pdf');
  await pushed(p => p.part === 'authors' && p.authors.every(a => a.status === 'ready'));
  assert.equal(mock.requests.length, 2, 'opening it again asks for nothing');
});

test('a selection becomes an explanation, then variants, follow-ups and a diagram', async t => {
  const { api, mock, open, settled, run } = await setup(t);
  const paperId = await open('sample-paper.pdf');
  await settled();
  const selection = { paperId, text: 'backpropagation', page: 1, before: 'network with', after: 'to read' };

  const events = await run('select', selection);
  assert.deepEqual(kinds(events), ['card', 'gloss', 'delta', 'followups', 'done']);
  assert.equal(events[1].text, 'Mock gloss.');
  const { card } = events.at(-1);
  assert.equal(card.text, '**Mock explanation** of the selected text.');
  assert.equal(events.filter(e => e.type === 'delta').map(e => e.text).join('').trim(), card.text);
  assert.match(mock.requests.at(-1).body.input[0].content, /network with «backpropagation» to read/);

  const asksBefore = mock.requests.length;
  assert.deepEqual(kinds(await run('select', selection)), ['card', 'cached']);
  assert.equal(mock.requests.length, asksBefore);

  const act = (action, cardKey = card.key, question) =>
    run('action', { paperId, cardKey, action, question });
  const deeper = (await act('deeper')).at(-1).card;
  assert.deepEqual([deeper.variant, deeper.parentKey, deeper.subject], ['deeper', card.key, 'backpropagation']);
  assert.match(mock.requests.at(-1).body.input[0].content, /network with «backpropagation» to read[^]*MODE: deeper/);

  const followup = (await act('followup', card.key, 'Why does it matter?')).at(-1).card;
  assert.deepEqual([followup.subject, followup.parentKey], ['Why does it matter?', card.key]);
  const nested = (await act('followup', followup.key, 'How is it computed?')).at(-1).card;
  assert.equal(nested.data.root, 'backpropagation', 'the thread keeps its subject');
  assert.match(mock.requests.at(-1).body.input[0].content, /SELECTED: backpropagation/);

  const drawn = await act('diagram');
  assert.deepEqual(kinds(drawn), ['card', 'svg', 'done']);
  assert.match(drawn.at(-1).card.data.svg, /^<svg.*<\/svg>$/);

  const asksSoFar = mock.requests.length;
  const again = await act('regenerate');
  assert.equal(again.at(-1).type, 'done');
  assert.equal(again.at(-1).card.key, card.key);
  assert.equal(mock.requests.length, asksSoFar + 1);

  const { cards } = await api('GET', `/api/papers/${paperId}`);
  assert.deepEqual(cards.map(c => c.kind).sort(), ['diagram', 'explain', 'explain', 'followup', 'followup']);
});

test('questions about the paper know the plan, the notes and each other', async t => {
  const { api, mock, open, settled, run } = await setup(t);
  const paperId = await open('sample-paper.pdf');
  await settled();
  await run('select', { paperId, text: 'kernel', page: 2, before: '', after: '' });

  const question = 'Explain all the know first';
  const first = await run('chat', { paperId, question, turn: 'one' });
  assert.deepEqual(kinds(first), ['card', 'status', 'delta', 'sources', 'followups', 'done']);
  const { card } = first.at(-1);
  assert.deepEqual([card.kind, card.subject, card.data.followups.length], ['chat', question, 3]);
  assert.match(card.text, /```clojure\n/);
  const sent = mock.requests.at(-1).body.input;
  assert.match(sent[0].content, /KNOW FIRST:\n- backpropagation \(p\.1\): Mock gloss\./);
  assert.match(sent[0].content, /ABOUT THE AUTHORS:\n- Ada Example: Mock University/);
  assert.match(sent[0].content, /NOTES:\n- kernel: \*\*Mock explanation\*\*/);

  const second = (await run('chat', { paperId, question, turn: 'two' })).at(-1).card;
  assert.notEqual(second.key, card.key);
  assert.deepEqual(mock.requests.at(-1).body.input.map(m => m.role), ['user', 'assistant', 'user']);

  const again = (await run('action', { paperId, cardKey: card.key, action: 'regenerate' })).at(-1).card;
  assert.equal(again.key, card.key);
  assert.equal(mock.requests.at(-1).body.input.length, 1, 'later questions do not leak into an earlier one');

  const { cards } = await api('GET', `/api/papers/${paperId}`);
  assert.deepEqual(cards.map(c => c.key).slice(1), [card.key, second.key], 'the conversation keeps its order');
});

test('citations open references with sources; further ones are handed back', async t => {
  const { mock, open, settled, run, pushed } = await setup(t);
  const paperId = await open('sample-paper.pdf');
  await settled();
  const events = await run('select', { paperId, text: '[1, 2]', page: 1, before: 'as in', after: 'before' });
  assert.deepEqual(kinds(events), ['card', 'gloss', 'status', 'delta', 'sources', 'done']);
  assert.match(events[1].text, /^Y\. LeCun/);
  assert.match(events.at(-1).card.subject, /^\[1\] Y\. LeCun/);
  assert.equal(events.at(-1).card.verified, true);
  assert.match(mock.requests.at(-1).body.input[0].content, /CITING CONTEXT: as in \[1, 2\] before/);
  const { items } = await pushed(p => p.type === 'cards.more');
  assert.deepEqual(items, [{ paperId, kind: 'reference', n: 2 }]);
  assert.equal((await run('card.open', items[0])).at(-1).card.data.n, 2);
  assert.equal((await run('card.open', { ...items[0], n: 7 })).at(-1).code, 'not_found');
});

test('authors come from the background lookup; more is one step away', async t => {
  const { mock, open, settled, run } = await setup(t);
  const paperId = await open('sample-paper.pdf');
  await settled();
  const asks = mock.requests.length;
  const events = await run('select', { paperId, text: 'Ada Example', page: 1, before: '', after: '' });
  assert.deepEqual(kinds(events), ['card', 'cached']);
  assert.equal(events[1].card.data.affiliation, 'Mock University');
  assert.equal(mock.requests.length, asks);

  const more = await run('action', { paperId, cardKey: events[1].card.key, action: 'author_detail' });
  assert.equal(more.at(-1).card.kind, 'author_detail');
  assert.match(mock.requests.at(-1).body.input[0].content, /EARLIER NOTES: Mock University\nMock bio\./);
});

test('a second paper draws on the first', async t => {
  const { mock, open, settled, run, pushes, pushed } = await setup(t);
  const first = await open('sample-paper.pdf');
  await settled();
  await run('select', { paperId: first, text: 'backpropagation', page: 1, before: '', after: '' });

  const second = await open('sample-paper-2.pdf');
  const doc = pushes.find(p => p.part === 'doc');
  assert.deepEqual(doc.inLibrary, { 1: { paperId: first, title: 'Tiny Networks for Zip Code Digits' } });
  const { authors } = await pushed(p => p.part === 'authors');
  const ada = authors.find(a => a.name === 'Ada Example');
  assert.equal(ada.status, 'ready');
  assert.deepEqual(ada.alsoIn, [{ paperId: first, title: 'Tiny Networks for Zip Code Digits' }]);
  await settled();
  assert.match(mock.requests.filter(r => r.body.instructions === SYSTEM.authors).at(-1).body.input[0].content,
    /AUTHORS:\n- Cara Third$/, 'only the unknown author is looked up');

  const events = await run('select', { paperId: second, text: 'backpropagation', page: 1, before: '', after: '' });
  assert.deepEqual(events.find(e => e.type === 'library').items,
    [{ paperId: first, title: 'Tiny Networks for Zip Code Digits', where: 'explained earlier' }]);
  assert.match(mock.requests.at(-1).body.input[0].content, /LIBRARY CONTEXT:\n\[L1\] "Tiny Networks/);
});

test('without a provider nothing is asked; connecting one starts the work', async t => {
  const { mock, useMock, open, pushed, run, settled, tasks } = await setup(t, { connect: false });
  const paperId = await open('sample-paper.pdf');
  const { authors } = await pushed(p => p.part === 'authors');
  assert.deepEqual(authors.map(a => a.status), ['idle', 'idle']);
  const failed = await run('select', { paperId, text: 'kernel', page: 2, before: '', after: '' });
  assert.deepEqual([failed.at(-1).code, failed.at(-1).action], ['no_provider', 'settings']);
  assert.equal(mock.requests.length, 0);

  await useMock();
  await tasks.prepare();
  await settled();
});

test('changing settings during the preparation neither repeats nor loses work', async t => {
  const { mock, open, settled, tasks, pushes } = await setup(t);
  await open('sample-paper.pdf');
  await Promise.all([tasks.prepare(), tasks.prepare()]);
  await settled();
  await tasks.prepare();
  const last = pushes.findLast(p => p.part === 'authors');
  assert.deepEqual(last.authors.map(a => a.status), ['ready', 'ready']);
  assert.ok(!pushes.some(p => p.authors?.some(a => a.status === 'error')));
  assert.deepEqual([asked(mock, SYSTEM.digest), asked(mock, SYSTEM.authors)], [1, 1]);
});

test('without web search answers are marked unverified', async t => {
  const { useMock, open, settled, run } = await setup(t, { connect: false });
  await useMock('chat');
  const paperId = await open('sample-paper.pdf');
  const [, { authors }] = await settled();
  assert.deepEqual([authors[0].card.verified, authors[0].card.sources], [false, []]);
  const events = await run('card.open', { paperId, kind: 'reference', n: 1 });
  assert.deepEqual(kinds(events), ['card', 'gloss', 'note', 'delta', 'done']);
  assert.equal(events.at(-1).card.verified, false);
});

const image = 'data:image/jpeg;base64,AAAA';

test('a scan is read page by page, then prepared like any paper', async t => {
  const { api, mock, open, settled, pushed, pushes, run, tasks } = await setup(t);
  const paperId = await open('sample-paper.pdf', { asScan: true });
  assert.deepEqual(pushes.map(p => [p.part, p.code]), [['notice', 'no_text']]);
  assert.equal((await api('GET', `/api/papers/${paperId}`)).paper.hasDoc, false);
  assert.equal(mock.requests.length, 0);

  const read = page => tasks['scan.page']({ paperId, page, image });
  const [first, second, blank] = await Promise.all([read(1), read(2), read(3)]);
  assert.deepEqual(first[1], { box: [200, 100, 800, 120], role: 'T', text: 'Tiny Networks for' });
  assert.deepEqual([second.length, blank], [5, []]);
  assert.deepEqual(mock.requests[0].body.input[0].content, [
    { type: 'input_image', image_url: image, detail: 'high' }, { type: 'input_text', text: 'PAGE: 1 of 3' },
  ]);

  await tasks['scan.done']({ paperId });
  const { paper } = await pushed(p => p.part === 'doc');
  assert.equal(paper.title, 'Tiny Networks for Zip Code Digits');
  assert.deepEqual(paper.authors, ['Ada Example', 'Bob Sample']);
  assert.deepEqual(paper.references.map(r => [r.n, r.year, r.raw]), [
    [1, '1989', 'LeCun, Y. 1989. Backpropagation applied to handwritten zip code recognition. Neural Computation 1.'],
    [2, '1986', 'Rumelhart, D. 1986. Learning representations. Nature 323.'],
  ]);
  assert.ok(pushes.some(p => p.part === 'notice' && p.code === null));
  await settled();
  assert.match(mock.requests.find(r => r.body.instructions === SYSTEM.digest).body.input[0].content,
    /\[\[page 1\]\]\nTiny Networks for\n[^]*Learning with backpropagation scales/);

  const [card] = await run('select', { paperId, text: '(LeCun 1989)', page: 1, before: '', after: '' });
  assert.equal(card.card.kind, 'reference', 'citations work as in other papers');

  const asks = mock.requests.length;
  await open('sample-paper.pdf', { asScan: true });
  await pushed(p => p.part === 'authors' && p.authors.every(a => a.status === 'ready'));
  assert.equal(mock.requests.length, asks, 'opening it again asks for nothing');
});

test('a half-read scan resumes; unreadable and blank pages are told apart', async t => {
  const { api, open, pushes, tasks } = await setup(t);
  const paperId = await open('sample-paper.pdf', { asScan: true });
  await tasks['scan.page']({ paperId, page: 1, image });
  await assert.rejects(tasks['scan.page']({ paperId, page: 4, image }),
    { code: 'bad_scan', message: 'The model could not read page 4.' });

  await open('sample-paper.pdf', { asScan: true });
  assert.deepEqual(pushes.map(p => [p.part, p.code]), [['notice', 'no_text']]);
  const { paper, scan } = await api('GET', `/api/papers/${paperId}`);
  assert.deepEqual(scan.map(s => s.page), [1], 'the refused page is not stored');
  await tasks['scan.page']({ paperId, page: 2, image });
  await tasks['scan.page']({ paperId, page: 3, image });
  await tasks['scan.done']({ paperId });
  assert.equal((await api('GET', `/api/papers/${paperId}/text`)).pages.length, 3);

  tasks['paper.open']({
    paperId, numPages: 2, outline: [], info: {}, paper, digest: null,
    scan: [1, 2].map(page => ({ page, lines: [] })),
  });
  await assert.rejects(tasks['scan.done']({ paperId }), { code: 'no_text' });
});

test('reading a scan stops when another paper is opened', async t => {
  const { api, open, tasks } = await setup(t);
  const paperId = await open('sample-paper.pdf', { asScan: true });
  const reading = tasks['scan.page']({ paperId, page: 1, image });
  await open('sample-paper-2.pdf');
  assert.deepEqual(await reading, []);
  assert.deepEqual((await api('GET', `/api/papers/${paperId}`)).scan, []);
});

test('a failing provider is reported with its remedy', async t => {
  const { open, tasks } = await setup(t, { connect: false });
  const paperId = await open('sample-paper.pdf', { asScan: true });
  await assert.rejects(tasks['scan.page']({ paperId, page: 1, image }),
    { code: 'no_provider', action: 'settings' });
});

test('stopping an answer saves nothing and stays silent', async t => {
  const { api, open, settled, run } = await setup(t);
  const paperId = await open('sample-paper.pdf');
  await settled();
  const abort = new AbortController();
  setTimeout(() => abort.abort(), 25);
  const events = await run('select', { paperId, text: 'kernel', page: 2, before: '', after: '' }, abort.signal);
  assert.ok(!events.some(e => e.type === 'done' || e.type === 'error'), kinds(events).join());
  assert.deepEqual((await api('GET', `/api/papers/${paperId}`)).cards, []);
});
