import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { cardKey, chunkText, openStore, subjectKey } from '../server/store.mjs';
import { card, doc, tempHome } from './helpers/app.mjs';

function openTemp(t) {
  const home = tempHome(t);
  fs.mkdirSync(path.join(home, 'papers'));
  const store = openStore(home);
  t.after(() => store.close());
  const add = (id, fields) => {
    store.writePdf(id, Buffer.from('%PDF-'));
    store.upsertPaper({ id, name: `${id}.pdf`, bytes: 5 });
    store.saveDoc(id, doc(fields));
  };
  return { home, store, add };
}

test('page text is searchable, stemmed and can exclude a paper', t => {
  const { store, add } = openTemp(t);
  add('a', { title: 'First', pages: ['nothing here', 'We share weights across the image.'] });
  add('b', { title: 'Second', pages: ['Sharing a weight reduces parameters.'] });

  const hits = store.search('"weight"', { kind: 'page', limit: 5 });
  assert.deepEqual(hits.map(h => h.paperId).sort(), ['a', 'b']);
  const others = store.search('"weight"', { excludePaperId: 'b', kind: 'page', limit: 5 });
  assert.deepEqual(others.map(h => [h.paperId, h.ref]), [['a', '2']]);

  assert.deepEqual(store.search('', { limit: 5 }), []);
  assert.deepEqual(store.search('"unterminated', { limit: 5 }), []);
});

test('saving a document again replaces its chunks', t => {
  const { store, add } = openTemp(t);
  add('a', { title: 'First', pages: ['perceptron'] });
  store.saveDoc('a', doc({ title: 'Renamed', pages: ['transformer'] }));
  assert.equal(store.search('"perceptron"', { limit: 5 }).length, 0);
  assert.equal(store.search('"transformer"', { limit: 5 }).length, 1);
  assert.equal(store.search('"first"', { limit: 5 }).length, 0);
  store.patchPaper('a', { title: 'Attention' });
  assert.equal(store.search('"renamed"', { limit: 5 }).length, 0);
  assert.equal(store.search('"attention"', { limit: 5 }).length, 1);
});

test('a card has one searchable chunk; diagrams have none', t => {
  const { store, add } = openTemp(t);
  add('a');
  const base = card({ key: 'k', paperId: 'a', subject: 'kernel' });
  store.putCard({ ...base, text: 'old words' });
  store.putCard({ ...base, text: 'new words', data: { followups: ['Why?'] }, page: 2 });
  assert.equal(store.search('"kernel"', { limit: 5 }).length, 1);
  assert.equal(store.search('"old"', { limit: 5 }).length, 0);
  const saved = store.getCard('k');
  assert.deepEqual([saved.text, saved.data, saved.page, saved.verified],
    ['new words', { followups: ['Why?'] }, 2, false]);

  store.putCard(card({ key: 'd', paperId: 'a', kind: 'diagram', subject: 'zebra', text: 'x' }));
  assert.equal(store.search('"zebra"', { limit: 5 }).length, 0);
});

test('deleting a paper removes its rows, chunks and file but keeps shared cards', t => {
  const { home, store, add } = openTemp(t);
  add('a', { title: 'Gone', pages: ['perceptron'] });
  store.putCard(card({ key: 'k', paperId: 'a', subject: 'perceptron', text: 'unit' }));
  store.putCard(card({ key: 'g', kind: 'author', subject: 'Ada Example', text: 'perceptron pioneer' }));
  store.deletePaper('a');
  assert.equal(store.getPaper('a'), null);
  assert.equal(store.getCard('k'), null);
  assert.deepEqual(store.getPages('a'), []);
  assert.equal(fs.existsSync(path.join(home, 'papers', 'a.pdf')), false);
  assert.deepEqual(store.search('"perceptron"', { limit: 5 }).map(h => h.ref), ['g']);
});

test('subjects normalise to one key and long ones are hashed', () => {
  assert.equal(subjectKey(' Back-Propagation '), 'back propagation');
  assert.equal(subjectKey('Café'), subjectKey('cafe'));
  const long = subjectKey('word '.repeat(40));
  assert.match(long, /^h:[0-9a-f]{32}$/);
  assert.equal(cardKey('explain', 'a', 'x', ''), cardKey('explain', 'a', 'x', ''));
  assert.notEqual(cardKey('explain', 'a', 'x', ''), cardKey('explain', 'b', 'x', ''));
  assert.notEqual(cardKey('explain', 'a', 'x', ''), cardKey('explain', 'a', 'x', 'deeper'));
});

test('chunks respect the limit and lose no words', () => {
  const text = ['one two three', 'x'.repeat(25), 'alpha beta gamma delta', '', 'end'].join('\n');
  const chunks = chunkText(text, 10);
  assert.ok(chunks.every(c => c.length <= 10 && c.trim() === c && c));
  assert.equal(chunks.join('').replace(/\s/g, ''), text.replace(/\s/g, ''));
});

test('an older library is upgraded: papers stay, stored scans are still to be read', t => {
  const home = tempHome(t);
  fs.mkdirSync(path.join(home, 'papers'));
  const before = openStore(home);
  for (const [id, pages] of [['text', ['word '.repeat(60)]], ['scan', ['', '']]]) {
    before.upsertPaper({ id, name: `${id}.pdf`, bytes: 5 });
    before.saveDoc(id, doc({ numPages: pages.length, title: id, pages }));
  }
  before.putCard(card({ key: 'bare', kind: 'author', subject: 'Ada Example', createdAt: 5 }));
  before.putCard(card({ key: 'sourced', kind: 'author', subject: 'Bob Sample', verified: true, createdAt: 5 }));
  before.close();
  const db = new DatabaseSync(path.join(home, 'library.db'));
  db.exec('DROP TABLE scans; PRAGMA user_version = 1');
  db.close();

  const store = openStore(home);
  t.after(() => store.close());
  assert.deepEqual(['text', 'scan'].map(id => [store.getPaper(id).title, store.getPaper(id).hasDoc]),
    [['text', true], ['scan', false]]);
  assert.deepEqual(['bare', 'sourced'].map(key => store.getCard(key).createdAt), [0, 5],
    'author cards without sources are looked up again');

  const lines = [{ box: [1, 2, 3, 4], role: '-', text: 'read' }];
  store.saveScanPage('scan', 2, []);
  store.saveScanPage('scan', 2, lines);
  store.saveScanPage('scan', 1, []);
  assert.deepEqual(store.getScan('scan'), [{ page: 1, lines: [] }, { page: 2, lines }]);
  store.deletePaper('scan');
  assert.deepEqual(store.getScan('scan'), []);
});

test('a library from a newer version is refused', t => {
  const home = tempHome(t);
  fs.mkdirSync(path.join(home, 'papers'));
  openStore(home).close();
  const file = path.join(home, 'library.db');
  const bytes = fs.readFileSync(file);
  bytes.writeUInt32BE(1000, 60);
  fs.writeFileSync(file, bytes);
  assert.throws(() => openStore(home), /Unsupported library version/);
});
