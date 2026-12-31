// Turns PDF.js text items into lines and finds the title, authors, abstract, sections and references.
import { normalize } from '../text.js';

const TITLE_MAX_LINES = 5;
const MAX_AUTHORS = 30;
const MAX_REFERENCES = 300;
const MIN_PAGE_CHARS = 100;

const REFERENCES_HEADING =
  /^\s*(\d{1,2}\.?\s+)?(references|bibliography|literature cited|references and notes)\s*$/i;
const APPENDIX_HEADING =
  /^\s*((\d{1,2}|[A-Z])\.?\s+)?(appendix|appendices|supplementary material|supplemental material)\b/i;
const NUMBERED_HEADING = /^(\d{1,2}(?:\.\d{1,2}){0,2})\.?\s+\p{Lu}/u;
/** A heading with the text of its section on the same line, as in `2.1 Data. We collected …`. */
const RUN_IN_HEADING = /^(.{3,}?)\.\s+\p{Lu}.{15,}$/u;
const NAMED_HEADINGS = new Set(['abstract', 'introduction', 'related work', 'background', 'method',
  'methods', 'methodology', 'approach', 'experiments', 'results', 'evaluation', 'discussion',
  'conclusion', 'conclusions', 'limitations', 'acknowledgments', 'acknowledgements', 'references',
  'bibliography', 'appendix']);

const ABSTRACT_HEADING = /^\s*abstract\b[\s.:—-]*/i;
const INSTITUTION = /\b(universi\p{L}+|institut\p{L}*|departments?|school|college|laborator\p{L}+|labs?|research|google|microsoft|inc)\b/iu;

/** Reference list styles by how entries begin; the captured part is a number or a key like `VSP+17`. */
const REFERENCE_STYLES = [
  { marker: /^\[(\d{1,3})\]\s*/, ascending: false },
  { marker: /^\[(\p{L}[\p{L}\p{N}+*-]{1,15})\]\s*/u, ascending: false },
  // Other lines may begin with a number and a dot too, so these must count upwards.
  { marker: /^(\d{1,3})\.\s+(?=\S)/, ascending: true },
];

export const isReferencesHeading = text => REFERENCES_HEADING.test(text);
export const isAppendixHeading = text => APPENDIX_HEADING.test(text);

const collapse = text => text.replace(/\s+/g, ' ').trim();

/**
 * Groups the `[str, x, y, size, eol, width]` items of a page into `{text, cells, x, y, size, page}`.
 * `cells` is the text split at wide gaps, as between names set side by side.
 */
export function toLines({ page, items }) {
  const lines = [];
  let line = null;
  let lastY = 0;
  let endX = 0;
  const flush = () => {
    if (line) {
      line.cells = line.text.split('\t').map(collapse).filter(Boolean);
      line.text = line.cells.join(' ');
      if (line.text) lines.push(line);
    }
    line = null;
  };
  for (const [str, x, y, size, eol, width] of items) {
    if (str) {
      // The larger size decides, so a superscript stays on the line it belongs to.
      if (line && Math.abs(y - lastY) > 0.5 * Math.max(size, line.size)) flush();
      if (!line) line = { text: '', x, y, size, page };
      else if (x - endX > 0.25 * size) line.text += x - endX > size ? '\t' : ' ';
      // PDF.js reports the space between words as an item of its own.
      line.text += str.trim() === '' && width > size ? '\t' : str.replaceAll('\t', ' ');
      line.size = Math.max(line.size, size);
      lastY = y;
      endX = x + width;
    }
    if (eol) flush();
  }
  flush();
  return lines;
}

/** Joins line texts, undoing hyphenation at line ends. */
function joinLines(texts, separator) {
  let out = '';
  for (const text of texts) {
    if (out === '') out = text;
    else if (out.endsWith('-') && /^\p{Ll}/u.test(text)) out = out.slice(0, -1) + text;
    else out += separator + text;
  }
  return out;
}

export const pageText = lines => joinLines(lines.map(line => line.text), '\n');

/** The pages of a scan are pictures: at most a cover sheet, or a stamp on each page, is text. */
export const isScan = pages =>
  pages.reduce((sum, text) => sum + text.length, 0) < MIN_PAGE_CHARS * pages.length;

/** The size, rounded to 0.5, that covers the most characters. */
export function bodySize(lines) {
  const chars = new Map();
  for (const { size, text } of lines) {
    const rounded = Math.round(size * 2) / 2;
    chars.set(rounded, (chars.get(rounded) ?? 0) + text.length);
  }
  let best = 0;
  for (const [size, count] of chars) {
    if (count > (chars.get(best) ?? 0)) best = size;
  }
  return best;
}

/** `{title, end}`, where `end` is the index of the first line after the title block. */
export function findTitle(page1Lines, pageHeight, info, fileName) {
  // arXiv prints its identifier up the margin in type larger than many titles.
  const isCandidate = line =>
    line.y > 0.4 * pageHeight && line.text.length >= 4 && !/^arXiv:/i.test(line.text);
  const size = Math.max(0, ...page1Lines.filter(isCandidate).map(line => line.size));
  const start = page1Lines.findIndex(line => isCandidate(line) && line.size === size);
  if (start >= 0) {
    let end = start + 1;
    while (end < page1Lines.length && Math.abs(page1Lines[end].size - size) <= 0.5) end++;
    if (end - start <= TITLE_MAX_LINES) {
      const texts = page1Lines.slice(start, end).map(line => line.text);
      return { title: joinLines(texts, ' ').slice(0, 300), end };
    }
  }
  const title = info?.Title?.trim();
  if (title && title.length >= 8) return { title, end: 0 };
  return { title: fileName.replace(/\.pdf$/i, ''), end: 0 };
}

function splitNames(text) {
  // Footnote marks separate names as reliably as commas do.
  return text.split(/[\d*∗†‡§¶,;&]|\s+and\s+|^and\s+|\s+and$/)
    .map(part => part.trim())
    .filter(part => /^\p{Lu}[\p{L}.'’-]*(\s+\p{Lu}[\p{L}.'’-]*){1,3}$/u.test(part) &&
      !INSTITUTION.test(part));
}

export function findAuthors(page1Lines, titleEnd, info) {
  const names = new Set();
  // An abstract marks the end of the author block; without one, look only just below the title.
  const abstract = page1Lines.findIndex((line, i) => i >= titleEnd && ABSTRACT_HEADING.test(line.text));
  for (const { text, cells } of page1Lines.slice(titleEnd, abstract < 0 ? titleEnd + 8 : abstract)) {
    if (/^\s*(abstract|introduction|1\.?\s)/i.test(text)) break;
    if (!text.includes('@')) cells.flatMap(splitNames).forEach(name => names.add(name));
  }
  if (names.size === 0 && info?.Author) splitNames(info.Author).forEach(name => names.add(name));
  return [...names].slice(0, MAX_AUTHORS);
}

export function findAbstract(lines) {
  const early = lines.filter(line => line.page <= 2);
  const start = early.findIndex(line => ABSTRACT_HEADING.test(line.text));
  if (start < 0) return '';
  const texts = [];
  let length = 0;
  const first = early[start].text.replace(ABSTRACT_HEADING, '');
  if (first) texts.push(first);
  const size = (first ? early[start] : early[start + 1])?.size;
  for (const line of early.slice(start + 1)) {
    if (/^(\d\.?\s+|I\.\s+)?introduction\b/i.test(line.text) ||
      /^(keywords|index terms|ccs concepts)\b/i.test(line.text) || length > 3000) break;
    // Footnotes and margin stamps come before the introduction too, in another size.
    if (Math.abs(line.size - size) > 0.6) continue;
    texts.push(line.text);
    length += line.text.length;
  }
  return joinLines(texts, ' ').slice(0, 3000);
}

/** `[start, end)` of the lines below the last references heading, or null. */
function referenceRange(lines, body) {
  const start = lines.findLastIndex(line => isReferencesHeading(line.text)) + 1;
  if (start === 0) return null;
  // The list ends at an appendix or at the next line set like its own heading. Running heads are
  // no such sign: they are often larger than the entries, which tend to be in small type.
  const headingSize = lines[start - 1].size;
  const isLarger = headingSize > bodySize(lines.slice(start, start + 40)) + 0.9;
  const length = lines.slice(start).findIndex(({ text, size }) =>
    (isLarger && size > headingSize - 0.3) || (isAppendixHeading(text) && size >= body));
  return [start, length < 0 ? lines.length : start + length];
}

/** Tells whether a line is a page number, or stands at the same place on at least three pages. */
function pageFurniture(lines) {
  const place = ({ text, y }) => `${Math.round(y)} ${text}`;
  const pages = new Map();
  for (const line of lines) {
    const key = place(line);
    if (!pages.has(key)) pages.set(key, new Set());
    pages.get(key).add(line.page);
  }
  // A year alone on a line is the end of an entry, not a page number.
  return line => /^(?!(?:19|20)\d\d$)\d{1,4}$/.test(line.text) || pages.get(place(line)).size >= 3;
}

export function findSections(lines, outline, body) {
  if (outline.length >= 3) return outline;
  const range = referenceRange(lines, body);
  const seen = new Set();
  const sections = [];
  lines.forEach(({ text, size, page }, i) => {
    // Numbered reference entries look just like numbered headings.
    if (text.length > 90 || (range && i >= range[0] && i < range[1])) return;
    const number = NUMBERED_HEADING.exec(text)?.[1];
    const isNumbered = number !== undefined && size >= body - 0.2;
    const isNamed = NAMED_HEADINGS.has(text.toLowerCase()) &&
      (size > body + 0.3 || text === text.toUpperCase());
    if (!isNumbered && !isNamed) return;
    const key = `${page} ${text}`;
    if (seen.has(key)) return;
    seen.add(key);
    sections.push({ title: text, page, level: isNumbered ? Math.min(2, number.split('.').length) : 1 });
  });
  return sections;
}

/** Entry starts `{i, n, label}` of a list in the given style, or null when it is not in that style. */
function markedStarts(block, { marker, ascending }) {
  const starts = [];
  let last = 0;
  block.forEach(({ text }, i) => {
    const match = marker.exec(text);
    if (!match) return;
    const n = Number(match[1]) || null;
    if (ascending && last > 0 && (n <= last || n > last + 5)) return;
    starts.push({ i, n, label: match[0].trim() });
    last = n;
  });
  return starts.length >= 3 || starts[0]?.i === 0 ? starts : null;
}

/** Entry starts of an unnumbered list: hanging indents, else sentences that begin a line. */
function unnumberedStarts(block, pageWidth) {
  const columnOf = line => `${line.page} ${line.x < pageWidth / 2 - 10 ? 'left' : 'right'}`;
  const margins = new Map();
  for (const line of block) {
    const column = columnOf(line);
    margins.set(column, Math.min(margins.get(column) ?? Infinity, line.x));
  }
  const indents = block.map(line => line.x - margins.get(columnOf(line)));
  const hanging = indents.some(indent => indent > 4);
  const starts = [];
  block.forEach(({ text }, i) => {
    const afterStop = i === 0 || block[i - 1].text.endsWith('.');
    const isStart = hanging
      ? indents[i] <= 1 && (afterStop || indents[i + 1] > 4)
      : afterStop && /^\p{Lu}/u.test(text);
    if (isStart) starts.push({ i, n: null, label: null });
  });
  return starts;
}

function toReferences(block, starts) {
  const references = [];
  starts.forEach(({ i, n, label }, index) => {
    const texts = block.slice(i, starts[index + 1]?.i).map(line => line.text);
    if (label) texts[0] = texts[0].slice(label.length);
    const raw = joinLines(texts, ' ').trim().slice(0, 600);
    if (raw.length < 20 || references.length === MAX_REFERENCES) return;
    // arXiv identifiers such as 2005.14165 would read as years.
    const years = raw.replace(/\d{4}\.\d{4,5}/g, '').match(/\b(?:19|20)\d{2}[a-z]?\b/g);
    references.push({
      n: n ?? references.length + 1,
      label,
      raw,
      year: years?.at(-1) ?? null,
    });
  });
  return references;
}

export function findReferences(lines, body, pageWidth) {
  const range = referenceRange(lines, body);
  if (!range) return [];
  const isFurniture = pageFurniture(lines);
  const block = lines.slice(...range).filter(line => !isFurniture(line));
  let starts = null;
  for (const style of REFERENCE_STYLES) starts ??= markedStarts(block, style);
  return toReferences(block, starts ?? unnumberedStarts(block, pageWidth));
}

function scanReferences(lines) {
  const first = lines.findIndex(line => line.role === 'R');
  if (first < 0) return [];
  const last = lines.findLastIndex(line => line.role === 'R');
  const end = lines.findIndex((line, i) => i > last && line.role === 'H');
  const block = lines.slice(first, end < 0 ? undefined : end);
  const marker = REFERENCE_STYLES.find(style => style.marker.test(block[0].text))?.marker;
  const starts = [];
  block.forEach(({ role, text }, i) => {
    if (role !== 'R') return;
    const match = marker?.exec(text);
    starts.push({ i, n: Number(match?.[1]) || null, label: match?.[0].trim() ?? null });
  });
  return toReferences(block, starts);
}

/**
 * Everything the functions above find by layout, for a scan: there the model that read the pages
 * told the role of each line. `pages` holds the `{role, text}` lines of every page.
 */
export function docFromScan(pages) {
  const kept = pages.map((page, i) => page
    .filter(line => line.role !== 'P')
    .map(({ role, text }) => ({ role, text, page: i + 1, size: 1 })));
  const lines = kept.flat();
  const titlePage = kept.find(page => page.some(line => line.role === 'T')) ?? [];
  const names = lines.filter(line => line.role === 'A').flatMap(line => splitNames(line.text));
  return {
    title: joinLines(titlePage.filter(line => line.role === 'T').map(line => line.text), ' ').slice(0, 300),
    authors: [...new Set(names)].slice(0, MAX_AUTHORS),
    abstract: findAbstract(lines),
    pages: kept.map(pageText),
    sections: lines.filter(line => line.role === 'H').map(({ text, page }) => ({
      title: RUN_IN_HEADING.exec(text)?.[1] ?? text,
      page,
      level: Math.min(2, NUMBERED_HEADING.exec(text)?.[1].split('.').length ?? 1),
    })),
    references: scanReferences(lines),
  };
}

function citedNumbers(text) {
  const numbers = [];
  for (const [, from, to] of text.matchAll(/(\d{1,3})(?:\s*[–-]\s*(\d{1,3}))?/g)) {
    for (let n = Number(from); n <= Number(to ?? from); n++) numbers.push(n);
  }
  return numbers;
}

/** Decides whether a selection is a citation, an author or something to explain. */
export function classifySelection(text, { authors, references, page }) {
  if (/^\[?\s*\d{1,3}(\s*[,–-]\s*\d{1,3})*\s*\]?$/.test(text)) {
    const known = new Set(references.map(r => r.n));
    const ns = [...new Set(citedNumbers(text))].filter(n => known.has(n)).slice(0, 3);
    if (ns.length > 0) return { kind: 'reference', ns };
  }
  // Keys such as `[VSP+17, DGM06]`, all of which must be in the list.
  const keyed = text.replace(/^\[|\]$/g, '').split(/\s*[,;]\s*/)
    .map(key => references.find(r => r.label === `[${key}]`)?.n);
  if (keyed.every(Boolean)) return { kind: 'reference', ns: keyed.slice(0, 3) };

  const wanted = normalize(text);
  const author = authors.find(name => normalize(name) === wanted) ??
    (page === 1 && wanted.length >= 4
      ? authors.find(name => normalize(name).split(' ').at(-1) === wanted)
      : undefined);
  if (author !== undefined) return { kind: 'author', name: author };

  const citation = /(\p{Lu}[\p{L}'’-]+)(?: et al\.?| and \p{Lu}[\p{L}'’-]+| & \p{Lu}[\p{L}'’-]+)?,?\s*\(?((?:19|20)\d{2}[a-z]?)\)?/u
    .exec(text);
  if (citation) {
    const [, surname, year] = citation;
    const reference = references.find(r => r.raw.includes(surname) && r.raw.includes(year));
    if (reference) return { kind: 'reference', ns: [reference.n] };
  }
  return { kind: 'explain' };
}
