// What the line under the tabs says, and which tabs show that their content is on its way.
import test from 'node:test';
import assert from 'node:assert/strict';
import { panelStatus } from '../web/src/panel/status.js';

const CONNECTED = { active: 'compat', models: { compat: { quick: 'mock', deep: 'mock' } } };
const DIGEST = { tldr: '', steps: [], concepts: [], keyrefs: [], done: true, error: undefined };
const ALL = { plan: true, authors: true, references: true };
const NONE = { plan: false, authors: false, references: false };

const app = (fields = {}) => ({
  opening: null, paper: null, digest: null, authors: [], cards: [], inLibrary: {}, notice: null,
  scan: null, providers: CONNECTED, ...fields,
});
const paper = { id: 'a', name: 'a.pdf', title: 'Tiny Networks', hasDoc: true };
const author = (status, error = null) => ({ name: 'Ada Example', status, error });
const scanned = (scan, fields = {}) => app({
  paper: { ...paper, title: '', hasDoc: false },
  notice: 'no_text',
  scan: { total: 50, missing: [], running: false, error: null, ...scan },
  ...fields,
});
const pages = count => Array.from({ length: count }, (_, i) => i + 1);

test('nothing is said without a paper', () => {
  assert.equal(panelStatus(app()), null);
});

test('a paper that is being opened is named as soon as its name is known', () => {
  assert.deepEqual(panelStatus(app({ opening: { name: 'x.pdf' } })),
    { name: 'x.pdf', text: 'Opening…', busy: true, tabs: ALL });
  assert.deepEqual(panelStatus(app({ opening: { name: '' } })),
    { name: '', text: 'Opening paper…', busy: true, tabs: ALL });
});

test('until the text is read every tab waits, and the file name stands in for the title', () => {
  assert.deepEqual(panelStatus(app({ paper: { ...paper, title: '', hasDoc: false } })),
    { name: 'a.pdf', text: 'Reading the text…', busy: true, tabs: ALL });
});

test('a scan counts its pages while it is read', () => {
  assert.deepEqual(panelStatus(scanned({ running: true, missing: pages(38) })),
    { name: 'a.pdf', text: 'Reading scan: 12 of 50 pages', busy: true, tabs: ALL });
});

test('a scan that is not being read does not look busy', () => {
  const texts = [
    scanned({ missing: pages(50) }),
    scanned({ missing: pages(1) }),
    scanned({ missing: pages(50) }, { providers: { active: null, models: {} } }),
    scanned({ missing: pages(50), error: { message: 'Refused.' } }),
  ].map(state => {
    const { text, busy, tabs } = panelStatus(state);
    assert.equal(busy, false);
    assert.deepEqual(tabs, NONE);
    return text;
  });
  assert.deepEqual(texts, [
    'Scan with 50 unread pages', 'Scan with 1 unread page', 'No AI provider connected',
    'Reading the scan failed',
  ]);
});

test('the plan and the authors are reported while they are under way', () => {
  const running = { ...DIGEST, done: false };
  const pending = [author('ready'), author('pending')];
  const status = fields => {
    const { text, busy, tabs } = panelStatus(app({ paper, ...fields }));
    assert.equal(busy, true);
    return [text, tabs];
  };
  assert.deepEqual(status({ digest: running, authors: pending }),
    ['Preparing plan and authors…', { plan: true, authors: true, references: false }]);
  assert.deepEqual(status({ digest: running, authors: [author('ready')] }),
    ['Preparing the reading plan…', { plan: true, authors: false, references: false }]);
  assert.deepEqual(status({ digest: DIGEST, authors: pending }),
    ['Looking up the authors…', { plan: false, authors: true, references: false }]);
});

test('a prepared paper is ready, also when nothing was found about an author', () => {
  assert.deepEqual(panelStatus(app({ paper, digest: DIGEST, authors: [author('ready'), author('error')] })),
    { name: 'Tiny Networks', text: 'Ready', busy: false, tabs: NONE });
});

test('nothing is said to be prepared when nothing is running', () => {
  const failure = { message: 'Refused.' };
  const text = fields => {
    const status = panelStatus(app({ paper, ...fields }));
    assert.equal(status.busy, false);
    assert.deepEqual(status.tabs, NONE);
    return status.text;
  };
  assert.equal(text({ providers: { active: null, models: {} } }), 'No AI provider connected');
  assert.equal(text({ providers: { active: 'compat', models: {} } }), 'No AI models chosen');
  assert.equal(text({}), 'No reading plan yet');
  assert.equal(text({ digest: { ...DIGEST, error: failure } }), 'The reading plan failed');
  assert.equal(text({ digest: DIGEST, authors: [author('error', failure)] }), 'The author lookup failed');
  assert.equal(text({ digest: { ...DIGEST, error: failure }, authors: [author('error', failure)] }),
    'Plan and author lookup failed');
});
