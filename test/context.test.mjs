import test from 'node:test';
import assert from 'node:assert/strict';
import { authorsFor, buildContext, ftsQuery } from '../server/context.mjs';
import { cardKey, sha256hex, subjectKey } from '../server/store.mjs';
import { card, doc, startApp } from './helpers/app.mjs';

const DAY = 24 * 3600 * 1000;
const ONE = sha256hex('one');
const TWO = sha256hex('two');

async function twoPapers(t) {
  const { ctx: { store }, json } = await startApp(t);
  store.upsertPaper({ id: ONE, name: 'one.pdf', bytes: 1 });
  store.upsertPaper({ id: TWO, name: 'two.pdf', bytes: 1 });
  store.saveDoc(ONE, doc({
    title: 'Tiny Networks for Zip Code Digits', authors: ['Ada Example', 'Bob Sample'],
    abstract: 'A constrained network trained with backpropagation.',
    pages: ['We train a network with backpropagation.', 'Weight sharing helps.'],
  }));
  store.saveDoc(TWO, doc({
    title: 'Weight Sharing Revisited', authors: ['Cara Third', 'Ada Éxample'],
    abstract: 'Weight sharing in convolutional networks.',
    pages: ['Networks trained with backpropagation.'],
    sections: [{ title: '1 Introduction', page: 1, level: 1 }],
  }));
  return { store, json };
}

const explain = (store, paperId, subject, fields = {}) =>
  buildContext(store, { paperId, kind: 'explain', subject, ...fields });

test('explaining a term brings in passages and explanations from other papers', async t => {
  const { store } = await twoPapers(t);
  const before = explain(store, TWO, 'backpropagation');
  assert.equal(before.cached, null);
  assert.equal(before.pack.paper.outline, '1 Introduction');
  assert.ok(before.pack.related.length > 0);
  assert.ok(before.pack.related.every(r => r.paperId === ONE));
  assert.ok(before.pack.related.some(r => r.where === 'p.1'));
  assert.deepEqual(before.pack.seenBefore, []);

  const { key } = explain(store, ONE, 'Backpropagation');
  store.putCard(card({
    key, paperId: ONE, subject: 'Backpropagation', text: 'Backpropagation computes gradients.',
  }));
  assert.equal(explain(store, ONE, ' backpropagation ').cached.key, key);

  const after = explain(store, TWO, 'backpropagation');
  assert.equal(after.cached, null);
  assert.deepEqual(after.pack.seenBefore, [{
    paperId: ONE, paperTitle: 'Tiny Networks for Zip Code Digits',
    subject: 'Backpropagation', text: 'Backpropagation computes gradients.',
  }]);
  assert.ok(!after.pack.related.some(r => r.text.includes('computes gradients')),
    'an explanation listed under seenBefore is not repeated');
});

test('related passages are bounded per paper and in total', async t => {
  const { store } = await twoPapers(t);
  for (let i = 0; i < 4; i++) {
    const id = `p${i}`;
    store.upsertPaper({ id, name: `${id}.pdf`, bytes: 1 });
    store.saveDoc(id, doc({ title: id, pages: Array(4).fill('kernel '.repeat(150)) }));
  }
  const { related } = explain(store, TWO, 'kernel').pack;
  assert.equal(related.length, 5);
  assert.ok(related.every(r => r.text.length <= 600));
  for (const id of ['p0', 'p1', 'p2', 'p3']) {
    assert.ok(related.filter(r => r.paperId === id).length <= 2);
  }
});

test('the digest supplies the glossary, the summary and briefs of related papers', async t => {
  const { store } = await twoPapers(t);
  const { key } = buildContext(store, { paperId: ONE, kind: 'digest', subject: '' });
  store.putCard(card({
    key, paperId: ONE, kind: 'digest', text: 'Small nets read digits.',
    data: {
      tldr: 'Small nets read digits.',
      concepts: [{ term: 'Weight sharing', gloss: 'One weight, many uses.' }],
    },
  }));
  const { pack } = explain(store, ONE, 'weight-sharing');
  assert.deepEqual(pack.glossary, { term: 'Weight sharing', gloss: 'One weight, many uses.' });
  assert.equal(pack.paper.tldr, 'Small nets read digits.');

  const { pack: digestPack } = buildContext(store, { paperId: TWO, kind: 'digest', subject: '' });
  assert.deepEqual(digestPack.briefs, [{
    paperId: ONE, title: 'Tiny Networks for Zip Code Digits', tldr: 'Small nets read digits.',
  }]);
});

test('web facts expire after 30 days and return as earlier notes', async t => {
  const { store } = await twoPapers(t);
  const request = { paperId: ONE, kind: 'author', subject: 'Ada Example' };
  const { key } = buildContext(store, request);
  assert.equal(key, buildContext(store, { ...request, paperId: TWO }).key, 'authors are shared');

  const saved = age => store.putCard(card({
    key, kind: 'author', subject: 'Ada Example', text: 'Works at Mock University.',
    verified: true, createdAt: Date.now() - age * DAY,
  }));
  saved(29);
  assert.equal(buildContext(store, request).cached.key, key);
  assert.equal(authorsFor(store, ONE)[0].card.key, key);

  saved(31);
  const { cached, pack } = buildContext(store, request);
  assert.equal(cached, null);
  assert.equal(pack.previous, 'Works at Mock University.');
  assert.deepEqual(pack.related, [], 'the stale card is not also offered as related context');
  assert.equal(authorsFor(store, ONE)[0].card, null);
});

test('follow-up keys depend on the question', async t => {
  const { store } = await twoPapers(t);
  const key = question => buildContext(store,
    { paperId: ONE, kind: 'followup', subject: 'kernel', question }).key;
  assert.equal(key('Why does it matter?'), key('why does it matter'));
  assert.notEqual(key('Why does it matter?'), key('How is it computed?'));
});

test('a chat question brings the notes, passages and earlier questions of its own paper', async t => {
  const { store } = await twoPapers(t);
  const question = 'What about backpropagation?';
  const chat = turn => buildContext(store, { paperId: ONE, kind: 'chat', subject: question, variant: turn });
  const put = (key, kind, subject, createdAt, paperId = ONE, text = `About ${subject}`) =>
    store.putCard(card({ key, kind, subject, paperId, createdAt, text }));
  put('n1', 'explain', 'kernel', 1);
  put('n2', 'followup', 'stride', 2);
  put('other', 'explain', 'elsewhere', 3, TWO);
  for (let i = 0; i < 8; i++) put(`q${i}`, 'chat', `Question ${i}`, 10 + i);

  const { key, cached, pack } = chat('a');
  assert.equal(cached, null);
  assert.notEqual(key, chat('b').key, 'the same question can be asked again');
  assert.deepEqual(pack.notes.map(n => n.subject), ['stride', 'kernel']);
  assert.deepEqual(pack.passages, [{ page: 1, text: 'We train a network with backpropagation.' }]);
  assert.deepEqual(pack.history.map(h => h.question), [2, 3, 4, 5, 6, 7].map(i => `Question ${i}`));

  put(key, 'chat', question, 12);
  assert.deepEqual(chat('a').pack.history.map(h => h.question), [0, 1, 2].map(i => `Question ${i}`),
    'answering again looks at what came before');

  for (let i = 0; i < 9; i++) put(`l${i}`, 'explain', `long ${i}`, 40 + i, ONE, 'x'.repeat(5000));
  const { notes } = chat('a').pack;
  assert.equal(notes[0].subject, 'long 8');
  assert.ok(notes.reduce((sum, n) => sum + n.text.length, 0) <= 12_000);
});

test('authors list the other papers they wrote', async t => {
  const { store, json } = await twoPapers(t);
  const [ada, bob] = authorsFor(store, ONE);
  assert.deepEqual([ada.name, ada.card, ada.alsoIn],
    ['Ada Example', null, [{ paperId: TWO, title: 'Weight Sharing Revisited' }]]);
  assert.deepEqual([bob.name, bob.card, bob.alsoIn], ['Bob Sample', null, []]);
  assert.equal(ada.key,
    buildContext(store, { paperId: TWO, kind: 'author', subject: 'Ada Example' }).key);
  const { body } = await json('GET', `/api/authors?paperId=${ONE}`);
  assert.equal(body.authors.length, 2);
});

/** Stores papers `{id: [title, authors]}` and author cards `[subject, fullName, works, verified]`. */
async function people(t, papers, cards) {
  const { ctx: { store } } = await startApp(t);
  for (const [id, [title, authors]] of Object.entries(papers)) {
    store.upsertPaper({ id, name: `${id}.pdf`, bytes: 1 });
    store.saveDoc(id, doc({ title, authors }));
  }
  for (const [subject, fullName = subject, works = [], verified = true] of cards) {
    store.putCard(card({
      key: cardKey('author', null, subjectKey(subject), ''),
      kind: 'author', subject, verified, createdAt: Date.now(),
      data: { fullName, notable: works.map(title => ({ title, year: null })), recent: [] },
    }));
  }
  return id => authorsFor(store, id).map(a => [a.name, a.card?.subject ?? null, a.alsoIn.map(p => p.paperId)]);
}

test('an abbreviated author is recognised by a work or a coauthor', async t => {
  const byWork = await people(t, {
    zip: ['Reading Zip Codes', ['Y. LeCun', 'B. Boser']], sign: ['Signatures', ['Yann LeCun', 'Jane Bromley']],
  }, [['Yann LeCun', 'Yann LeCun', ['Reading zip codes']]]);
  assert.deepEqual(byWork('zip'), [['Y. LeCun', 'Yann LeCun', ['sign']], ['B. Boser', null, []]]);
  assert.deepEqual(byWork('sign'), [['Yann LeCun', 'Yann LeCun', ['zip']], ['Jane Bromley', null, []]]);

  const byCoauthor = await people(t, {
    one: ['One', ['Y. LeCun', 'J. S. Denker']], two: ['Two', ['Yann LeCun', 'John Denker']],
  }, [['Yann LeCun']]);
  assert.deepEqual(byCoauthor('one'), [['Y. LeCun', 'Yann LeCun', ['two']], ['J. S. Denker', null, ['two']]]);
});

test('cards of one person are merged, preferring sources and then the longer name', async t => {
  const papers = { zip: ['Zip', ['Y. LeCun']], sign: ['Signatures', ['Yann LeCun', 'Eduard Sickinger']] };
  const both = await people(t, papers, [['Y. LeCun', 'Yann LeCun'], ['Yann LeCun']]);
  assert.deepEqual([both('zip')[0][1], both('sign')[0][1]], ['Yann LeCun', 'Yann LeCun']);
  const sourced = await people(t, papers,
    [['Y. LeCun', 'Yann LeCun'], ['Yann LeCun', 'Yann LeCun', [], false], ['Eduard Säckinger']]);
  assert.deepEqual(sourced('sign').map(a => a[1]), ['Y. LeCun', null]);
});

test('a sourced card of a full name is not replaced by one that claims to be the same person', async t => {
  const list = await people(t, { one: ['One', ['Yann LeCun']] },
    [['Yann LeCun'], ['Yann Andre LeCun', 'Yann LeCun', ['One']]]);
  assert.equal(list('one')[0][1], 'Yann LeCun');
});

test('a similar name alone does not make two authors one', async t => {
  const strangers = await people(t, {
    one: ['One', ['J. Wang', 'A. Example']], two: ['Two', ['Jing Wang', 'B. Sample']],
  }, [['Jing Wang']]);
  assert.deepEqual(strangers('one')[0], ['J. Wang', null, []]);

  const siblings = await people(t, { one: ['One', ['J. Wang', 'Jing Wang', 'Jun Wang']] },
    [['Jing Wang', 'Jing Wang', ['One']], ['Jun Wang', 'Jun Wang', ['One']]]);
  assert.deepEqual(siblings('one').map(a => a[1]), [null, 'Jing Wang', 'Jun Wang']);

  const others = await people(t, { one: ['One', ['Y. LeCun', 'John Denker', 'LeCun']] },
    [['Paul LeCun', 'Paul LeCun', ['One']], ['James Denker', 'James Denker', ['One']]]);
  assert.deepEqual(others('one').map(a => a[1]), [null, null, null]);
});

test('the context endpoint validates its input', async t => {
  const { json } = await twoPapers(t);
  const post = body => json('POST', '/api/context', body);
  assert.equal((await post({ paperId: ONE, kind: 'explain', subject: 'kernel' })).status, 200);
  assert.equal((await post({ paperId: 'nope', kind: 'explain', subject: 'kernel' })).status, 404);
  assert.equal((await post({ paperId: ONE, kind: 'poem', subject: 'kernel' })).status, 400);
  assert.equal((await post({ paperId: ONE, kind: 'explain' })).status, 400);
});

test('selections become safe full-text queries', () => {
  assert.equal(ftsQuery('weight sharing'), '"weight sharing" OR "weight" OR "sharing"');
  assert.equal(ftsQuery('the and'), '');
  assert.equal(ftsQuery('Kernel'), '"kernel"');
  assert.equal(ftsQuery('a "quoted" NEAR(x) *'), '"quoted near" OR "quoted" OR "near"');
});
