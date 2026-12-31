import test from 'node:test';
import assert from 'node:assert/strict';
import {
  bodySize, classifySelection, docFromScan, findAbstract, findAuthors, findReferences, findSections,
  findTitle, isScan, pageText, toLines,
} from '../web/src/agent/extract.js';

const PAGE = { width: 612, height: 792 };
const BODY = 10;

/** Lays out `[text, size?, x?]` rows from the top of a page, one text item per row. */
function page(number, rows) {
  const items = rows.map(([text, size = BODY, x = 72], i) =>
    [text, x, 720 - i * 24, size, 1, text.length * size * 0.5]);
  return toLines({ page: number, ...PAGE, items });
}

const texts = lines => lines.map(line => line.text);

test('items become lines: spacing, superscripts and line ends', () => {
  const lines = toLines({
    page: 1,
    items: [
      ['Ada', 72, 700, 10, 0, 15], ['Example', 90, 700, 10, 0, 35],
      ['1', 125, 704, 6, 0, 3], [', Bob', 128, 700, 10, 0, 20], ['', 0, 0, 0, 1, 0],
      ['net', 72, 680, 10, 0, 15], ['work', 87, 680, 10, 0, 20],
      ['next', 72, 668, 10, 0, 20],
      ['   ', 72, 650, 10, 1, 5],
    ],
  });
  assert.deepEqual(texts(lines), ['Ada Example1, Bob', 'network', 'next']);
  assert.deepEqual(lines[0],
    { text: 'Ada Example1, Bob', cells: ['Ada Example1, Bob'], x: 72, y: 700, size: 10, page: 1 });
});

test('pictures of pages are told from text, despite a cover sheet or stamps', () => {
  assert.equal(isScan(['', '', '']), true);
  assert.equal(isScan(['Cover sheet. '.repeat(20), ...Array(10).fill('Downloaded by guest')]), true);
  assert.equal(isScan(['word '.repeat(300), '', '']), false);
});

test('a scan gets its structure from the roles of its lines', () => {
  const scan = (...rows) => rows.map(row => ({ role: row[0], text: row.slice(2) }));
  const { pages, ...found } = docFromScan([
    scan('P Letters 1', 'T A Study of', 'T Digits', 'A Ada Example', 'A Bob Sample1, Zoë O’Hara', '- Example Labs',
      'H Abstract', '- We study digits.', 'H 1 Introduction', '- Digits matter [KEY+17].'),
    scan('P A Study of Digits', 'H 2.1 Data. We collected many digits from', '- letters.', 'H References',
      'R [KEY+17] Key, K. 2017. A first entry that goes', 'P 2'),
    scan('P Letters 1', '- on after the page break.', 'R [DGM06] Dee, G. 2006. A second entry.',
      'H Appendix', '- Not a reference.'),
  ]);
  assert.deepEqual(found, {
    title: 'A Study of Digits',
    authors: ['Ada Example', 'Bob Sample', 'Zoë O’Hara'],
    abstract: 'We study digits.',
    sections: [['Abstract', 1, 1], ['1 Introduction', 1, 1], ['2.1 Data', 2, 2], ['References', 2, 1], ['Appendix', 3, 1]]
      .map(([title, page, level]) => ({ title, page, level })),
    references: [
      { n: 1, label: '[KEY+17]', raw: 'Key, K. 2017. A first entry that goes on after the page break.', year: '2017' },
      { n: 2, label: '[DGM06]', raw: 'Dee, G. 2006. A second entry.', year: '2006' },
    ],
  });
  assert.equal(pages[1].split('\n')[0], '2.1 Data. We collected many digits from',
    'running heads are not part of the text, run-in headings are');
  assert.deepEqual(docFromScan([[]]),
    { title: '', authors: [], abstract: '', pages: [''], sections: [], references: [] });
});

test('names set side by side are told apart by the gap', () => {
  const lines = toLines({
    page: 1,
    items: [
      ['Kaiming He', 136, 631, 12, 0, 59], [' ', 195, 631, 12, 0, 27], ['Xiangyu Zhang', 222, 631, 12, 0, 75],
      ['Jian', 330, 631, 12, 0, 20], [' ', 350, 631, 12, 0, 3], ['Sun', 353, 631, 12, 1, 20],
    ],
  });
  assert.equal(lines[0].text, 'Kaiming He Xiangyu Zhang Jian Sun');
  assert.deepEqual(findAuthors(lines, 0, {}), ['Kaiming He', 'Xiangyu Zhang', 'Jian Sun']);
});

test('words hyphenated at a line end are joined', () => {
  assert.equal(pageText(page(1, [['We use backpropa-'], ['gation with Levenberg-'], ['Marquardt steps.']])),
    'We use backpropagation with Levenberg-\nMarquardt steps.');
});

test('a two-section page yields title, authors, abstract and sections', () => {
  const lines = page(1, [
    ['Tiny Networks for', 20], ['Zip Code Digits', 20],
    ['Ada Example1, Bob Sample2 and Zoë O’Hara*', 12], ['ada@example.org', 9], ['Department of Digits, Example City'],
    ['Abstract', 12], ['We train a small constrained network'], ['to read zip codes.'],
    ['1 Introduction', 12], ['Learning scales to real images.'],
    ['2.1 Kernel sharing', 12], ['Each hidden unit applies a shared kernel.'],
  ]);
  assert.equal(bodySize(lines), BODY);
  const { title, end } = findTitle(lines, PAGE.height, {}, 'x.pdf');
  assert.equal(title, 'Tiny Networks for Zip Code Digits');
  assert.deepEqual(findAuthors(lines, end, {}), ['Ada Example', 'Bob Sample', 'Zoë O’Hara', 'Example City']);
  assert.equal(findAbstract(lines), 'We train a small constrained network to read zip codes.');
  assert.deepEqual(findSections(lines, [], BODY), [
    { title: 'Abstract', page: 1, level: 1 },
    { title: '1 Introduction', page: 1, level: 1 },
    { title: '2.1 Kernel sharing', page: 1, level: 2 },
  ]);
  const outline = [1, 2, 3].map(n => ({ title: `S${n}`, page: n, level: 1 }));
  assert.equal(findSections(lines, outline, BODY), outline);
});

test('names separated only by footnote marks are told apart', () => {
  const lines = page(1, [['Title of the paper', 18], ['Ashish Vaswani∗ Noam Shazeer∗ Niki Parmar†', 10]]);
  assert.deepEqual(findAuthors(lines, 1, {}), ['Ashish Vaswani', 'Noam Shazeer', 'Niki Parmar']);
});

test('the title falls back to metadata and then the file name', () => {
  const flat = page(1, Array.from({ length: 12 }, (_, i) => [`plain line number ${i}`]));
  assert.equal(findTitle(flat, PAGE.height, { Title: 'A Proper Title' }, 'x.pdf').title, 'A Proper Title');
  assert.equal(findTitle(flat, PAGE.height, { Title: 'short' }, 'My Paper.PDF').title, 'My Paper');
  assert.deepEqual(findAuthors(flat, 0, { Author: 'Ada Example; Bob Sample' }), ['Ada Example', 'Bob Sample']);
  const stamped = page(1, [['arXiv:1706.03762v7 [cs.CL] 2 Aug 2023', 20], ['Attention Is All You Need', 17], ['text']]);
  assert.equal(findTitle(stamped, PAGE.height, {}, 'x').title, 'Attention Is All You Need');
});

const LECUN = 'Y. LeCun, B. Boser, J. Denker. Backpropagation applied to zip codes. 1989.';

test('bracketed references: wrapped lines, short lists, appendix after the list', () => {
  const lines = page(3, [
    ['See the references [1].'], ['References', 13],
    ['[1] Y. LeCun, B. Boser, J. Denker. Backpropa-'], ['gation applied to zip codes. 1989.'],
    ['[12] D. Rumelhart. Learning representations. arXiv:2005.14165, 1986a.'],
    ['Appendix A', 13], ['[3] This line is not a reference any more.'],
  ]);
  assert.deepEqual(findReferences(lines, BODY, PAGE.width), [
    { n: 1, label: '[1]', raw: LECUN, year: '1989' },
    { n: 12, label: '[12]', raw: 'D. Rumelhart. Learning representations. arXiv:2005.14165, 1986a.', year: '1986a' },
  ]);
  assert.deepEqual(findReferences(page(1, [['No list here.']]), BODY, PAGE.width), []);
});

test('references with keys, page numbers between them and a new section after them', () => {
  const lines = page(3, [
    ['References', 13],
    ['[VSP+17] Ashish Vaswani et al. Attention is all'], ['12'], ['you need. 2017.'],
    ['[DGM06] Ido Dagan. The entailment challenge. 2006.'],
    ['Attention Visualizations', 13], ['It is in this spirit that laws have passed since 2009.'],
  ]);
  const references = findReferences(lines, BODY, PAGE.width);
  assert.deepEqual(references, [
    { n: 1, label: '[VSP+17]', raw: 'Ashish Vaswani et al. Attention is all you need. 2017.', year: '2017' },
    { n: 2, label: '[DGM06]', raw: 'Ido Dagan. The entailment challenge. 2006.', year: '2006' },
  ]);
  const kind = text => classifySelection(text, { authors: [], references, page: 1 });
  assert.deepEqual(kind('[DGM06, VSP+17]'), { kind: 'reference', ns: [2, 1] });
  assert.deepEqual(kind('VSP+17'), { kind: 'reference', ns: [1] });
  assert.deepEqual(kind('[DGM06, other]'), { kind: 'explain' });
});

test('a running head larger than the entries does not end or enter the list', () => {
  const head = ['Published as a conference paper at ICLR 2015', 10];
  const lines = [
    page(1, [head, ['Some text.']]), page(2, [head, ['More text.']]),
    page(3, [head, ['REFERENCES', 12],
      ['Amari, S. Natural gradient works efficiently. 1998.', 8], ['Duchi, J. Adaptive subgradient methods for', 8]]),
    page(4, [head, ['online learning,', 8], ['2011', 8], ['volume 12.', 8], ['Zeiler, M. Adadelta: a learning rate method. 2012.', 8],
      ['PROOFS', 12], ['Theorem 1 holds since 2010.', 10]]),
  ].flat();
  assert.deepEqual(findReferences(lines, BODY, PAGE.width).map(r => [r.raw, r.year]), [
    ['Amari, S. Natural gradient works efficiently. 1998.', '1998'],
    ['Duchi, J. Adaptive subgradient methods for online learning, 2011 volume 12.', '2011'],
    ['Zeiler, M. Adadelta: a learning rate method. 2012.', '2012'],
  ]);
});

test('author blocks end at the abstract; institutions, footnotes and stamps are left out', () => {
  const lines = page(1, [
    ['Attention Is All You Need', 17],
    ...['Ashish Vaswani∗', 'Noam Shazeer∗', 'Niki Parmar∗', 'Illia Polosukhin'].flatMap((name, i) =>
      [[name], [i % 2 ? 'Google Research' : 'Google Brain'], [`${i}@google.com`, 9]]),
    ['Abstract', 12], ['The dominant models are recurrent.'], ['∗Equal contribution.', 8],
    ['arXiv:1706.03762v7 [cs.CL] 2 Aug 2023', 20],
  ]);
  assert.deepEqual(findAuthors(lines, 1, {}),
    ['Ashish Vaswani', 'Noam Shazeer', 'Niki Parmar', 'Illia Polosukhin']);
  assert.equal(findAbstract(lines), 'The dominant models are recurrent.');
});

test('dotted references must count upwards, and are not sections', () => {
  const lines = page(3, [
    ['Bibliography', 13],
    ['1. Smith, J. A first paper about digits. 2001.'],
    ['2. Jones, K. A second paper, volume'], ['99. Springer, 2002.'],
    ['3. Brown, L. A third paper about digits.'],
  ]);
  const references = findReferences(lines, BODY, PAGE.width);
  assert.deepEqual(references.map(r => [r.n, r.label, r.year]), [[1, '1.', '2001'], [2, '2.', '2002'], [3, '3.', null]]);
  assert.match(references[1].raw, /volume 99\. Springer/);
  assert.deepEqual(texts(findSections(lines, [], BODY).map(s => ({ text: s.title }))), ['Bibliography']);
});

test('unnumbered references split at hanging indents, per column', () => {
  const [left, right, indent] = [72, 320, 10];
  const lines = page(3, [
    ['References', 13],
    ['Ada Example. 2020. A long title that', BODY, left], ['continues on this line.', BODY, left + indent],
    ['Bob Sample. 2021. A short entry.', BODY, left],
    ['Cara Third. 2022. Another title that', BODY, right], ['continues here as well.', BODY, right + indent],
  ]);
  assert.deepEqual(findReferences(lines, BODY, PAGE.width).map(r => [r.n, r.label, r.raw.slice(0, 11), r.year]), [
    [1, null, 'Ada Example', '2020'], [2, null, 'Bob Sample.', '2021'], [3, null, 'Cara Third.', '2022'],
  ]);
});

test('unnumbered references without indents split where a sentence ended', () => {
  const lines = page(3, [
    ['References', 13],
    ['Ada Example. A long title that'], ['Continues on this line, 2020.'], ['Bob Sample. A short entry, 2021.'],
  ]);
  assert.deepEqual(findReferences(lines, BODY, PAGE.width).map(r => r.year), ['2020', '2021']);
});

test('selections are classified', () => {
  const paper = {
    authors: ['Ada Example', 'Bob Li'],
    references: [
      { n: 1, raw: LECUN }, { n: 2, raw: 'Rumelhart, D. and Hinton, G. 1986. Learning.' },
      { n: 3, raw: 'Third.' }, { n: 4, raw: 'Fourth.' },
    ],
  };
  const kind = (text, page = 2) => classifySelection(text, { ...paper, page });
  assert.deepEqual(kind('[1]'), { kind: 'reference', ns: [1] });
  assert.deepEqual(kind('[1, 2]'), { kind: 'reference', ns: [1, 2] });
  assert.deepEqual(kind('[2–4]'), { kind: 'reference', ns: [2, 3, 4] });
  assert.deepEqual(kind('[1, 2, 3, 4]').ns, [1, 2, 3], 'at most three');
  assert.deepEqual(kind('[99]'), { kind: 'explain' });
  assert.deepEqual(kind('ada example'), { kind: 'author', name: 'Ada Example' });
  assert.deepEqual(kind('Example', 1), { kind: 'author', name: 'Ada Example' });
  assert.deepEqual(kind('Example', 3), { kind: 'explain' });
  assert.deepEqual(kind('Li', 1), { kind: 'explain' }, 'too short to be sure');
  assert.deepEqual(kind('LeCun et al., 1989'), { kind: 'reference', ns: [1] });
  assert.deepEqual(kind('Rumelhart and Hinton (1986)'), { kind: 'reference', ns: [2] });
  assert.deepEqual(kind('backpropagation'), { kind: 'explain' });
});
