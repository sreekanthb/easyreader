import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { normalize } from '../web/src/text.js';

/** Each entry takes a library from one version to the next; PRAGMA user_version counts them. */
const MIGRATIONS = [`
CREATE TABLE papers(
  id TEXT PRIMARY KEY, name TEXT NOT NULL, title TEXT NOT NULL DEFAULT '',
  authors TEXT NOT NULL DEFAULT '[]', abstract TEXT NOT NULL DEFAULT '',
  num_pages INTEGER NOT NULL DEFAULT 0, bytes INTEGER NOT NULL,
  sections TEXT NOT NULL DEFAULT '[]', refs TEXT NOT NULL DEFAULT '[]',
  progress TEXT NOT NULL DEFAULT '{"doneSteps":[]}', has_doc INTEGER NOT NULL DEFAULT 0,
  added_at INTEGER NOT NULL, opened_at INTEGER NOT NULL) STRICT;
CREATE TABLE pages(
  paper_id TEXT NOT NULL REFERENCES papers(id) ON DELETE CASCADE,
  page INTEGER NOT NULL, text TEXT NOT NULL, PRIMARY KEY(paper_id, page)) STRICT;
CREATE TABLE cards(
  key TEXT PRIMARY KEY, paper_id TEXT REFERENCES papers(id) ON DELETE CASCADE,
  kind TEXT NOT NULL, subject TEXT NOT NULL, subject_norm TEXT NOT NULL,
  variant TEXT NOT NULL DEFAULT '', text TEXT NOT NULL DEFAULT '',
  data TEXT NOT NULL DEFAULT '{}', sources TEXT NOT NULL DEFAULT '[]',
  library TEXT NOT NULL DEFAULT '[]', verified INTEGER NOT NULL DEFAULT 0,
  page INTEGER, parent_key TEXT, provider TEXT NOT NULL DEFAULT '',
  model TEXT NOT NULL DEFAULT '', created_at INTEGER NOT NULL) STRICT;
CREATE INDEX cards_paper ON cards(paper_id, created_at);
CREATE INDEX cards_subject ON cards(kind, subject_norm);
CREATE TABLE settings(k TEXT PRIMARY KEY, v TEXT NOT NULL) STRICT;
CREATE VIRTUAL TABLE chunks USING fts5(
  text, kind UNINDEXED, paper_id UNINDEXED, ref UNINDEXED, tokenize='porter unicode61');
`, `
CREATE TABLE scans(
  paper_id TEXT NOT NULL REFERENCES papers(id) ON DELETE CASCADE,
  page INTEGER NOT NULL, lines TEXT NOT NULL, PRIMARY KEY(paper_id, page)) STRICT;
-- Scans used to be stored as papers without text; now they are still to be read.
UPDATE papers SET has_doc = 0 WHERE 100 * num_pages >
  (SELECT COALESCE(SUM(LENGTH(text)), 0) FROM pages WHERE paper_id = papers.id);
`, `
-- Author cards used to be stored without the sources they were based on: let them expire.
UPDATE cards SET created_at = 0 WHERE kind = 'author' AND verified = 0;
`];

export const PAPER_KINDS = new Set(['digest', 'explain', 'followup', 'diagram', 'reference', 'chat']);
/** Cards about people are shared by every paper, so they carry no paper id. */
export const GLOBAL_KINDS = new Set(['author', 'author_detail']);

export function sha256hex(input) {
  return crypto.createHash('sha256').update(input).digest('hex');
}

export function subjectKey(subject) {
  const n = normalize(subject);
  return n.length <= 80 ? n : 'h:' + sha256hex(n).slice(0, 32);
}

export function cardKey(kind, paperId, subjectKeyValue, variant) {
  return sha256hex([kind, paperId ?? '', subjectKeyValue, variant].join('\n'));
}

export function chunkText(text, max = 1200) {
  const chunks = [];
  let current = '';
  const flush = () => {
    const chunk = current.trim();
    if (chunk) chunks.push(chunk);
    current = '';
  };
  for (let line of text.split('\n')) {
    if (current && current.length + 1 + line.length > max) flush();
    while (line.length > max) {
      const space = line.lastIndexOf(' ', max);
      const cut = space > 0 ? space : max;
      current = line.slice(0, cut);
      flush();
      line = line.slice(cut).trimStart();
    }
    current = current ? `${current}\n${line}` : line;
  }
  flush();
  return chunks;
}

function toPaper(row) {
  return {
    id: row.id,
    name: row.name,
    title: row.title,
    authors: JSON.parse(row.authors),
    abstract: row.abstract,
    numPages: row.num_pages,
    sections: JSON.parse(row.sections),
    references: JSON.parse(row.refs),
    progress: JSON.parse(row.progress),
    hasDoc: row.has_doc === 1,
    addedAt: row.added_at,
    openedAt: row.opened_at,
  };
}

function toCard(row) {
  return {
    key: row.key,
    paperId: row.paper_id,
    kind: row.kind,
    subject: row.subject,
    variant: row.variant,
    text: row.text,
    data: JSON.parse(row.data),
    sources: JSON.parse(row.sources),
    library: JSON.parse(row.library),
    verified: row.verified === 1,
    page: row.page,
    parentKey: row.parent_key,
    provider: row.provider,
    model: row.model,
    createdAt: row.created_at,
  };
}

export function openStore(home) {
  const file = path.join(home, 'library.db');
  const db = new DatabaseSync(file);
  db.exec('PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON; PRAGMA synchronous=NORMAL;');
  for (const suffix of ['', '-wal', '-shm']) {
    if (fs.existsSync(file + suffix)) fs.chmodSync(file + suffix, 0o600);
  }
  const { user_version: version } = db.prepare('PRAGMA user_version').get();
  if (version > MIGRATIONS.length) {
    db.close();
    throw new Error('Unsupported library version');
  }

  function transaction(work) {
    db.exec('BEGIN IMMEDIATE');
    try {
      const result = work();
      db.exec('COMMIT');
      return result;
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
  }

  if (version < MIGRATIONS.length) {
    transaction(() => {
      for (const migration of MIGRATIONS.slice(version)) db.exec(migration);
      db.exec(`PRAGMA user_version = ${MIGRATIONS.length}`);
    });
  }

  const sql = {
    paper: db.prepare('SELECT * FROM papers WHERE id = ?'),
    papers: db.prepare(`SELECT id, name, title, authors, num_pages, added_at, opened_at
      FROM papers ORDER BY opened_at DESC`),
    others: db.prepare('SELECT id, title, authors FROM papers WHERE id != ? ORDER BY added_at'),
    title: db.prepare("SELECT CASE title WHEN '' THEN name ELSE title END AS title FROM papers WHERE id = ?"),
    insertPaper: db.prepare(`INSERT INTO papers(id, name, bytes, added_at, opened_at)
      VALUES (?, ?, ?, ?, ?)`),
    touchPaper: db.prepare('UPDATE papers SET opened_at = ? WHERE id = ?'),
    saveDoc: db.prepare(`UPDATE papers SET num_pages = ?, title = ?, authors = ?, abstract = ?,
      sections = ?, refs = ?, has_doc = 1 WHERE id = ?`),
    patchPaper: db.prepare('UPDATE papers SET title = ?, authors = ?, progress = ? WHERE id = ?'),
    deletePaper: db.prepare('DELETE FROM papers WHERE id = ?'),
    pages: db.prepare('SELECT text FROM pages WHERE paper_id = ? ORDER BY page'),
    insertPage: db.prepare('INSERT INTO pages(paper_id, page, text) VALUES (?, ?, ?)'),
    deletePages: db.prepare('DELETE FROM pages WHERE paper_id = ?'),
    scan: db.prepare('SELECT page, lines FROM scans WHERE paper_id = ? ORDER BY page'),
    saveScanPage: db.prepare('INSERT OR REPLACE INTO scans(paper_id, page, lines) VALUES (?, ?, ?)'),
    card: db.prepare('SELECT * FROM cards WHERE key = ?'),
    cards: db.prepare('SELECT * FROM cards WHERE paper_id = ? ORDER BY created_at, rowid'),
    cardsBySubject: db.prepare(`SELECT * FROM cards
      WHERE kind = ? AND subject_norm = ? AND paper_id IS NOT ? ORDER BY created_at DESC`),
    authorCards: db.prepare("SELECT * FROM cards WHERE kind = 'author'"),
    putCard: db.prepare(`INSERT OR REPLACE INTO cards(key, paper_id, kind, subject, subject_norm,
        variant, text, data, sources, library, verified, page, parent_key, provider, model, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`),
    insertChunk: db.prepare('INSERT INTO chunks(text, kind, paper_id, ref) VALUES (?, ?, ?, ?)'),
    deleteChunks: db.prepare('DELETE FROM chunks WHERE paper_id = ?'),
    deleteChunksOfKind: db.prepare('DELETE FROM chunks WHERE paper_id = ? AND kind = ?'),
    deleteCardChunk: db.prepare("DELETE FROM chunks WHERE kind = 'card' AND ref = ?"),
    search: db.prepare(`SELECT kind, paper_id AS paperId, ref, text, bm25(chunks) AS score
      FROM chunks WHERE chunks MATCH $query
        AND ($exclude IS NULL OR paper_id != $exclude)
        AND ($only IS NULL OR paper_id = $only)
        AND ($kind IS NULL OR kind = $kind)
      ORDER BY bm25(chunks) LIMIT $limit`),
    setting: db.prepare('SELECT v FROM settings WHERE k = ?'),
    putSetting: db.prepare('INSERT OR REPLACE INTO settings(k, v) VALUES (?, ?)'),
  };

  const pdfPath = id => path.join(home, 'papers', `${id}.pdf`);

  function writeBrief(id, title, abstract) {
    sql.deleteChunksOfKind.run(id, 'brief');
    sql.insertChunk.run(`${title}\n${abstract}`, 'brief', id, '');
  }

  const store = {
    close: () => db.close(),
    pdfPath,

    writePdf(id, bytes) {
      const file = pdfPath(id);
      if (fs.existsSync(file)) return;
      const temporary = `${file}.${process.pid}.tmp`;
      fs.writeFileSync(temporary, bytes, { mode: 0o600 });
      fs.renameSync(temporary, file);
    },

    upsertPaper({ id, name, bytes }) {
      const now = Date.now();
      const known = sql.touchPaper.run(now, id).changes > 0;
      if (!known) sql.insertPaper.run(id, name, bytes, now, now);
      return { known };
    },

    touchPaper: id => sql.touchPaper.run(Date.now(), id).changes > 0,

    getPaper(id) {
      const row = sql.paper.get(id);
      return row ? toPaper(row) : null;
    },

    listPapers: () => sql.papers.all().map(row => ({
      id: row.id,
      name: row.name,
      title: row.title,
      authors: JSON.parse(row.authors),
      numPages: row.num_pages,
      addedAt: row.added_at,
      openedAt: row.opened_at,
    })),

    /** Title and authors of every stored paper except `id`. */
    otherPapers: id => sql.others.all(id).map(row => ({
      id: row.id,
      title: row.title,
      authors: JSON.parse(row.authors),
    })),

    /** The title, or the file name while the paper has no title yet. */
    getTitle: id => sql.title.get(id)?.title ?? '',

    getPages: id => sql.pages.all(id).map(row => row.text),

    /** The pages of a scan that a model has read, as `{page, lines}`. */
    getScan: id => sql.scan.all(id).map(row => ({ page: row.page, lines: JSON.parse(row.lines) })),

    saveScanPage: (id, page, lines) => void sql.saveScanPage.run(id, page, JSON.stringify(lines)),

    saveDoc(id, { numPages, title, authors, abstract, pages, sections, references }) {
      transaction(() => {
        sql.saveDoc.run(numPages, title, JSON.stringify(authors), abstract,
          JSON.stringify(sections), JSON.stringify(references), id);
        sql.deletePages.run(id);
        sql.deleteChunksOfKind.run(id, 'page');
        pages.forEach((text, i) => {
          sql.insertPage.run(id, i + 1, text);
          for (const chunk of chunkText(text)) {
            sql.insertChunk.run(chunk, 'page', id, String(i + 1));
          }
        });
        writeBrief(id, title, abstract);
      });
    },

    patchPaper(id, patch) {
      transaction(() => {
        const paper = store.getPaper(id);
        const next = { ...paper, ...patch };
        sql.patchPaper.run(
          next.title, JSON.stringify(next.authors), JSON.stringify(next.progress), id);
        if (next.title !== paper.title) writeBrief(id, next.title, paper.abstract);
      });
    },

    deletePaper(id) {
      transaction(() => {
        sql.deletePaper.run(id);
        sql.deleteChunks.run(id);
      });
      fs.rmSync(pdfPath(id), { force: true });
    },

    getCard(key) {
      const row = sql.card.get(key);
      return row ? toCard(row) : null;
    },

    listCards: (paperId, kinds) =>
      sql.cards.all(paperId).filter(row => kinds.includes(row.kind)).map(toCard),

    findCardsBySubject: (kind, subjectNorm, excludePaperId) =>
      sql.cardsBySubject.all(kind, subjectNorm, excludePaperId).map(toCard),

    authorCards: () => sql.authorCards.all().map(toCard),

    putCard(card) {
      transaction(() => {
        // A question answered again keeps its place in the conversation.
        const asked = card.kind === 'chat' ? sql.card.get(card.key)?.created_at : undefined;
        sql.putCard.run(card.key, card.paperId, card.kind, card.subject, subjectKey(card.subject),
          card.variant, card.text, JSON.stringify(card.data), JSON.stringify(card.sources),
          JSON.stringify(card.library), card.verified ? 1 : 0, card.page, card.parentKey,
          card.provider, card.model, card.createdAt ?? asked ?? Date.now());
        sql.deleteCardChunk.run(card.key);
        if (card.kind !== 'diagram' && card.text) {
          sql.insertChunk.run(`${card.subject}\n${card.text}`, 'card', card.paperId ?? '', card.key);
        }
      });
    },

    search(ftsQuery, { excludePaperId = null, onlyPaperId = null, kind = null, limit }) {
      if (!ftsQuery) return [];
      try {
        return sql.search.all({
          $query: ftsQuery, $exclude: excludePaperId, $only: onlyPaperId, $kind: kind, $limit: limit,
        });
      } catch (error) {
        if (error.code === 'ERR_SQLITE_ERROR') return [];
        throw error;
      }
    },

    getSetting(k, fallback) {
      const row = sql.setting.get(k);
      return row ? JSON.parse(row.v) : fallback;
    },

    setSetting: (k, v) => void sql.putSetting.run(k, JSON.stringify(v)),
  };
  return store;
}
