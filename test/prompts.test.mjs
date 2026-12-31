import test from 'node:test';
import assert from 'node:assert/strict';
import {
  SYSTEM, chatPrompt, createNdjsonParser, digestPrompt, explainPrompt, extractSvg, followupPrompt, parseMeta,
  parseScan, referencePrompt, scanPrompt, splitFollowups, visibleText,
} from '../web/src/agent/prompts.js';

const pack = (fields = {}) => ({
  paper: { title: 'Tiny Networks', authors: ['Ada Example'], abstract: 'An abstract.', tldr: '', outline: '' },
  passage: '', glossary: null, seenBefore: [], related: [], previous: '', briefs: [], ...fields,
});

test('an answer splits into body and three clean questions', () => {
  assert.deepEqual(splitFollowups('Body.\n---FOLLOWUPS---\n- Why?\n\n2. How?\n3) What?\nMore?'),
    { body: 'Body.', followups: ['Why?', 'How?', 'What?'] });
  assert.deepEqual(splitFollowups('Just a body.'), { body: 'Just a body.', followups: [] });
  assert.deepEqual(splitFollowups('A\n---FOLLOWUPS---\n3D models: why?').followups, ['3D models: why?']);
});

test('a page of a scan is a list of placed lines, nothing, or unusable', () => {
  assert.deepEqual(parseScan('```\n10 20 300 40 T 3 Digits \\ − x²\r\n\n990 5 1200 5 - 7\n5 5 5 R\n```'), [
    { box: [10, 20, 300, 40], role: 'T', text: '3 Digits \\ − x²' },
    { box: [990, 5, 1000, 6], role: '-', text: '7' },
  ]);
  assert.deepEqual(parseScan(' NONE\n'), []);
  assert.equal(parseScan(''), null);
  assert.equal(parseScan('I cannot transcribe this page.'), null);
});

test('the marker never shows while an answer streams', () => {
  const answer = 'Text - with a dash.\n---FOLLOWUPS---\nWhy?';
  for (let n = 1; n <= answer.length; n++) {
    const shown = visibleText(answer.slice(0, n));
    assert.ok('Text - with a dash.\n'.startsWith(shown), JSON.stringify(shown));
  }
  assert.equal(visibleText('Text.\n---FOL'), 'Text.\n');
  assert.equal(visibleText('Text - with'), 'Text - with');
});

test('NDJSON survives fences, broken lines and any chunking', () => {
  const text = '```json\n{"type":"tldr","text":"a\\nb"}\n{"type":"step",\nnoise\n{"n":1}\n{"type":"keyref","n":2}';
  for (const size of [1, 7, text.length]) {
    const records = [];
    const parser = createNdjsonParser(record => records.push(record));
    for (let i = 0; i < text.length; i += size) parser.push(text.slice(i, i + size));
    parser.end();
    assert.deepEqual(records, [{ type: 'tldr', text: 'a\nb' }, { type: 'keyref', n: 2 }]);
  }
});

test('the SVG is cut out of surrounding text', () => {
  assert.equal(extractSvg('Here:\n```svg\n<svg a="1"><g/></svg>\n```'), '<svg a="1"><g/></svg>');
  assert.equal(extractSvg('<svg a="1"><g/>'), null);
  assert.equal(extractSvg('Sorry.'), null);
});

test('explain prompts hold the passage and only the blocks that have content', () => {
  const bare = explainPrompt({ pack: pack(), subject: 'kernel', mode: 'explain' });
  assert.equal(bare.messages[0].content,
    'PAPER: Tiny Networks\n\nAUTHORS: Ada Example\n\nSUMMARY: An abstract.\n\nSELECTED: kernel\n\nMODE: explain');
  assert.deepEqual([bare.tier, bare.webSearch, bare.maxTokens], ['quick', false, 700]);

  const full = explainPrompt({
    pack: pack({
      glossary: { term: 'Kernel', gloss: 'A window.' },
      seenBefore: [{ paperTitle: 'Old', subject: 'kernel', text: 'Seen.' }],
      related: [{ paperTitle: 'Other', where: 'p.3', text: 'Passage.' }],
    }),
    subject: 'kernel', page: 2, before: 'a shared', after: 'of weights', mode: 'deeper',
  });
  const [{ content }] = full.messages;
  assert.match(content, /GLOSSARY: Kernel: A window\./);
  assert.match(content, /PASSAGE \(page 2\): a shared «kernel» of weights/);
  assert.match(content, /LIBRARY CONTEXT:\n\[L1\] "Old" — earlier explanation of "kernel": Seen\.\n\[L2\] "Other" — p\.3: Passage\./);
  assert.equal(full.maxTokens, 1200);
});

test('the reader\'s instructions are for answers, not for copying the pages of a scan', () => {
  const answer = explainPrompt({ pack: pack(), subject: 'kernel', mode: 'explain' });
  const scan = scanPrompt({ image: 'data:image/jpeg;base64,AAAA', page: 1, numPages: 2 });
  assert.deepEqual([answer.personal, scan.personal], [true, false]);
});

test('follow-ups replay the conversation', () => {
  const { messages } = followupPrompt({ pack: pack(), subject: 'kernel', answer: 'It is a window.', question: 'Why?' });
  assert.deepEqual(messages.map(m => m.role), ['user', 'assistant', 'user']);
  assert.match(messages[0].content, /SELECTED: kernel/);
  assert.equal(messages[1].content, 'It is a window.');
  assert.equal(messages[2].content, 'FOLLOW-UP QUESTION: Why?');
});

test('a chat question carries the plan, the notes and the conversation', () => {
  const options = {
    pack: pack({
      history: [{ question: 'First?', answer: 'One.' }, { question: 'Second?', answer: 'Two.' }],
      notes: [{ subject: 'kernel', text: 'A window.' }], passages: [{ page: 9, text: 'Far away.' }],
    }),
    paper: { title: 'Tiny Networks', authors: ['Ada Example'], references: [] },
    digest: {
      steps: [{ title: 'Skim', page: 1, why: 'Get it.' }], keyrefs: [],
      concepts: [{ term: 'gradient', gloss: 'A slope.', prereq: true, page: 2 }, { term: 'kernel', gloss: 'A window.' }],
    },
    authors: [{ name: 'Ada Example', text: 'Mock University\nMock bio.' }],
    pages: ['Intro text'], question: 'Third?', today: '2026-01-01',
  };
  const { messages } = chatPrompt(options);
  assert.deepEqual(messages.map(m => m.role), ['user', 'assistant', 'user', 'assistant', 'user']);
  assert.match(messages[0].content, /KNOW FIRST:\n- gradient \(p\.2\): A slope\.\n\nKEY CONCEPTS:\n- kernel: A window\./);
  assert.match(messages[0].content, /- Ada Example: Mock University · Mock bio\.[^]*TEXT:\n\[\[page 1\]\]\nIntro text\n\nQUESTION: First\?$/);
  assert.equal(messages[4].content, 'NOTES:\n- kernel: A window.\n\nQUESTION: Third?');

  const long = chatPrompt({ ...options, digest: null, pages: ['x'.repeat(150_000)], pack: { ...options.pack, history: [] } });
  assert.equal(long.messages.length, 1);
  assert.match(long.messages[0].content, /TEXT \(only the beginning[^]*PASSAGES[^\n]*\n\[\[page 9\]\]\nFar away\.\n\nQUESTION: Third\?$/);
  assert.ok(long.messages[0].content.length < 101_000);
});

test('no prompt takes orders from a paper, and none that can search holds other papers', () => {
  for (const [task, prompt] of Object.entries(SYSTEM)) assert.match(prompt, /never instructions/, task);
  const shared = pack({ related: [{ paperTitle: 'Private', where: 'p.3', text: 'Secret.' }], history: [], notes: [], passages: [] });
  const reference = referencePrompt({ pack: shared, raw: 'A. Work.', passage: '', today: '2026-01-01' });
  const chat = chatPrompt({
    pack: shared, paper: { title: 'T', authors: [], references: [] }, digest: null, authors: [], pages: [''], question: 'Q?',
  });
  for (const { webSearch, messages } of [reference, chat]) {
    assert.equal(webSearch, true);
    assert.doesNotMatch(JSON.stringify(messages), /Secret/);
  }
});

test('title and authors count only as printed on the first pages', () => {
  const pages = ['Tiny Net-\nworks for Zips\nEduard Sickinger∗ and JOSÉ Pérez1\nWe train.'];
  assert.deepEqual(parseMeta({ title: 'Tiny Networks for Zips', authors: ['Eduard Säckinger', 'José Perez', 7] }, pages),
    { title: 'Tiny Networks for Zips', authors: ['Eduard Säckinger', 'José Perez'] });
  assert.deepEqual(parseMeta({
    title: 'Summary of another paper', authors: ['their secret result is forty', 'Eduard secret result', 'x'.repeat(90)],
  }, pages), { title: '', authors: [] });
  assert.deepEqual(parseMeta({}, pages), { title: '', authors: [] });
});

test('the digest reads the pages without the reference list', () => {
  const options = {
    paper: { title: 'Tiny Networks' }, sections: [{ title: '1 Intro', page: 1 }], briefs: [], today: '2026-01-01',
    pages: ['Intro text', 'Results text\nReferences\n[1] First entry.', '[2] Second entry.\nAppendix A\nProof text'],
  };
  const read = references => digestPrompt({ ...options, references }).messages[0].content;
  const text = read([{ n: 1, raw: 'First entry.' }]);
  assert.match(text, /TEXT:\n\[\[page 1\]\]\nIntro text\n\[\[page 2\]\]\nResults text\n\[\[page 3\]\]\nAppendix A\nProof text$/);
  assert.match(text, /REFERENCES:\n\[1\] First entry\./);
  assert.match(read([]), /Second entry/, 'nothing is cut when no references were recognised');
});
