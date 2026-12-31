// Decides what the agent knows for a request: the cache key, the stored answer if there is one,
// and otherwise the context pack drawn from this paper, other papers and fetched information.
import { normalize } from '../web/src/text.js';
import { GLOBAL_KINDS, cardKey, sha256hex, subjectKey } from './store.mjs';

const WEB_TTL_MS = 30 * 24 * 3600 * 1000;
const WEB_KINDS = new Set(['author', 'author_detail', 'reference']);

const RELATED_MAX = 5;
const RELATED_PER_PAPER = 2;
const RELATED_CHARS = 3000;

const HISTORY_TURNS = 6;
const HISTORY_ANSWER_CHARS = 6000;
const NOTES_CHARS = 12_000;
const NOTE_CHARS = 1500;
const PASSAGES = 8;

const STOPWORDS = new Set(
  `the and for with that this from are was were has have had not but can may our their its into
  than then also such these those which while where when what how why who will would could should
  been being between using used use via per each more most some any all one two over under about
  above below both other only same new paper show shown results method figure table section`
    .split(/\s+/));

export function ftsQuery(text) {
  const words = text.slice(0, 400).toLowerCase().match(/[\p{L}\p{N}]{3,}/gu) ?? [];
  const tokens = [...new Set(words.filter(word => !STOPWORDS.has(word)))].slice(0, 10);
  const parts = text.length <= 80 && tokens.length >= 2 ? [tokens.join(' '), ...tokens] : tokens;
  return parts.map(part => `"${part}"`).join(' OR ');
}

const digestOf = (store, paperId) => store.getCard(cardKey('digest', paperId, '', ''))?.data ?? null;

const isStale = card => WEB_KINDS.has(card.kind) && Date.now() - card.createdAt > WEB_TTL_MS;

/** Whether two normalized names can be one person, as `y lecun` and `yann lecun` can. */
function canBeSame(a, b) {
  const x = a.split(' ');
  const y = b.split(' ');
  if (x.pop() !== y.pop() || x.length === 0 || y.length === 0) return false;
  return x.slice(0, y.length).every((name, i) => name === y[i] ||
    ((name.length === 1 || y[i].length === 1) && name[0] === y[i][0]));
}

/**
 * Tells who the authors of a paper are among the people the library knows. An abbreviated name
 * alone proves nothing, so a similar name counts only together with a shared work or coauthor.
 */
function peopleOf(store, paperId) {
  const paper = store.getPaper(paperId);
  const title = normalize(paper?.title ?? '');
  const listed = (paper?.authors ?? []).map(normalize);
  const papers = store.otherPapers(paperId).map(other => ({
    id: other.id, title: other.title, norm: normalize(other.title), names: other.authors.map(normalize),
  }));
  const people = store.authorCards().filter(card => !isStale(card)).map(card => ({
    card,
    names: new Set([card.subject, card.data.fullName ?? ''].map(normalize).filter(Boolean)),
    works: new Set([...card.data.notable ?? [], ...card.data.recent ?? []].map(w => normalize(w.title))),
  }));

  /** `wanted` of this paper and `name` of the other one also share another coauthor. */
  const shareCoauthor = (wanted, name, other) => listed.some(coauthor => coauthor !== wanted &&
    other.names.some(theirs => theirs !== name && canBeSame(coauthor, theirs)));

  function cardOf(wanted, key) {
    // A full name with its own sourced card is never replaced by one that only claims to be it.
    const isAbbreviated = wanted.split(' ').some(name => name.length === 1);
    const own = people.find(person => person.card.key === key);
    if (own?.card.verified && !isAbbreviated) return own;
    const known = own?.names ?? new Set([wanted]);
    const isSame = ({ card, names, works }) => {
      if (card.key === key || !names.isDisjointFrom(known)) return true;
      const similar = [...names].filter(name => canBeSame(wanted, name));
      const ambiguous = listed.some(other => other !== wanted &&
        [...names].some(name => canBeSame(other, name)));
      if (similar.length === 0 || ambiguous) return false;
      return works.has(title) || papers.some(other =>
        similar.some(name => other.names.includes(name) && shareCoauthor(wanted, name, other)));
    };
    return people.filter(isSame).sort((a, b) => b.card.verified - a.card.verified ||
      b.card.subject.length - a.card.subject.length || b.card.createdAt - a.card.createdAt)[0];
  }

  return function find(name) {
    const wanted = normalize(name);
    const key = cardKey('author', null, subjectKey(name), '');
    const person = cardOf(wanted, key);
    const isIn = other => other.names.some(theirs => theirs === wanted || person?.names.has(theirs) ||
      (canBeSame(wanted, theirs) &&
        (person?.works.has(other.norm) || shareCoauthor(wanted, theirs, other))));
    return {
      name,
      key: person?.card.key ?? key,
      card: person?.card ?? null,
      alsoIn: papers.filter(isIn).map(({ id, title: theirTitle }) => ({ paperId: id, title: theirTitle })),
    };
  };
}

function describePaper(paper, digest) {
  return {
    id: paper?.id ?? '',
    title: paper?.title ?? '',
    authors: paper?.authors ?? [],
    abstract: (paper?.abstract ?? '').slice(0, 1200),
    tldr: digest?.tldr ?? '',
    outline: (paper?.sections ?? []).map(s => s.title).join(' · ').slice(0, 600),
  };
}

function glossaryEntry(digest, subject) {
  const wanted = normalize(subject);
  const concept = wanted && digest?.concepts?.find(c => normalize(c.term) === wanted);
  return concept ? { term: concept.term, gloss: concept.gloss } : null;
}

function findSeenBefore(store, paperId, subject) {
  return store.findCardsBySubject('explain', subjectKey(subject), paperId)
    .filter(card => card.variant === '')
    .slice(0, 2);
}

function findRelated(store, paperId, subject, skipKeys) {
  const perPaper = new Map();
  const related = [];
  let chars = 0;
  for (const hit of store.search(ftsQuery(subject), { excludePaperId: paperId, limit: 12 })) {
    if (related.length === RELATED_MAX || chars > RELATED_CHARS) break;
    if (hit.kind === 'card' && skipKeys.has(hit.ref)) continue;
    const count = perPaper.get(hit.paperId) ?? 0;
    if (count === RELATED_PER_PAPER) continue;
    perPaper.set(hit.paperId, count + 1);

    let where = 'summary';
    if (hit.kind === 'page') where = `p.${hit.ref}`;
    else if (hit.kind === 'card') where = store.getCard(hit.ref)?.subject || 'summary';
    const text = hit.text.slice(0, 600);
    chars += text.length;
    related.push({
      kind: hit.kind,
      paperId: hit.paperId,
      paperTitle: hit.paperId ? store.getTitle(hit.paperId) : 'Fetched information',
      where,
      text,
    });
  }
  return related;
}

function findBriefs(store, paper) {
  const query = ftsQuery(`${paper.title} ${paper.abstract}`);
  return store.search(query, { excludePaperId: paper.id, kind: 'brief', limit: 5 }).map(hit => ({
    paperId: hit.paperId,
    title: store.getTitle(hit.paperId),
    tldr: digestOf(store, hit.paperId)?.tldr ?? '',
  }));
}

/** What a question about the whole paper can draw on besides its text: `{history, notes, passages}`. */
function chatContext(store, paperId, key, question) {
  const turns = store.listCards(paperId, ['chat']);
  const at = turns.findIndex(turn => turn.key === key);
  const earlier = (at < 0 ? turns : turns.slice(0, at)).slice(-HISTORY_TURNS);

  // The newest notes are the likeliest to be meant, so they are the last to be left out.
  const notes = [];
  let chars = 0;
  for (const card of store.listCards(paperId, ['explain', 'followup', 'reference']).reverse()) {
    const text = card.text.slice(0, NOTE_CHARS);
    chars += text.length;
    if (chars > NOTES_CHARS) break;
    notes.push({ subject: card.subject, text });
  }

  return {
    history: earlier.map(turn => ({
      question: turn.subject, answer: turn.text.slice(0, HISTORY_ANSWER_CHARS),
    })),
    notes,
    passages: store.search(ftsQuery(question), { onlyPaperId: paperId, kind: 'page', limit: PASSAGES })
      .map(({ ref, text }) => ({ page: Number(ref), text })),
  };
}

export function buildContext(store, req) {
  const { paperId, kind, subject, passage = '', question = '' } = req;
  const variant = kind === 'followup'
    ? sha256hex(normalize(question)).slice(0, 16)
    : req.variant ?? '';
  const key = kind === 'author'
    ? peopleOf(store, paperId)(subject).key
    : cardKey(kind, GLOBAL_KINDS.has(kind) ? null : paperId, subjectKey(subject), variant);

  const paper = store.getPaper(paperId);
  const digest = digestOf(store, paperId);
  const saved = store.getCard(key);
  const stale = saved !== null && isStale(saved);
  const seen = findSeenBefore(store, paperId, subject);

  return {
    key,
    cached: stale ? null : saved,
    pack: {
      paper: describePaper(paper, digest),
      passage: passage.slice(0, 1800),
      glossary: glossaryEntry(digest, subject),
      seenBefore: seen.map(card => ({
        paperId: card.paperId,
        paperTitle: store.getTitle(card.paperId),
        subject: card.subject,
        text: card.text.slice(0, 600),
      })),
      related: findRelated(store, paperId, subject, new Set([key, ...seen.map(card => card.key)])),
      previous: stale ? saved.text.slice(0, 800) : '',
      briefs: kind === 'digest' && paper ? findBriefs(store, paper) : [],
      ...(kind === 'chat' && chatContext(store, paperId, key, subject)),
    },
  };
}

export const authorsFor = (store, paperId) =>
  store.getPaper(paperId).authors.map(peopleOf(store, paperId));
