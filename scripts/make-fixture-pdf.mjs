// Writes the deterministic PDFs used by the tests and the manual walkthrough.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const fixtures = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)), '..', 'test', 'fixtures');

const WIDTH = 612;
const HEIGHT = 792;
const MARGIN = 72;
const MAX_LINE = 85;

const title = text => ({ text, font: 'F2', size: 20 });
const authors = text => ({ text, font: 'F1', size: 12 });
const abstractHeading = { text: 'Abstract', font: 'F2', size: 12 };
const heading = text => ({ text, font: 'F2', size: 13 });
const body = text => ({ text, font: 'F1', size: 11 });

function wrap(text) {
  const lines = [];
  let rest = text;
  while (rest.length > MAX_LINE) {
    const cut = rest.lastIndexOf(' ', MAX_LINE);
    lines.push(rest.slice(0, cut));
    rest = rest.slice(cut + 1);
  }
  lines.push(rest);
  return lines;
}

function pageContent(blocks) {
  const out = [];
  let y = HEIGHT - MARGIN;
  for (const { text, font, size } of blocks) {
    if (font === 'F2') y -= 10;
    for (const line of wrap(text)) {
      const escaped = line.replace(/[\\()]/g, '\\$&');
      out.push(`BT /${font} ${size} Tf 1 0 0 1 ${MARGIN} ${y} Tm (${escaped}) Tj ET`);
      y -= Math.round(size * 1.5);
    }
  }
  return out.join('\n');
}

function writePdf(name, pages) {
  // Objects 1–4 are the catalog, the page tree and the fonts; each page adds two.
  const pageId = index => 5 + index * 2;
  const font = base =>
    `<< /Type /Font /Subtype /Type1 /BaseFont /${base} /Encoding /WinAnsiEncoding >>`;
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    `<< /Type /Pages /Count ${pages.length} /Kids [${
      pages.map((_, i) => `${pageId(i)} 0 R`).join(' ')}] >>`,
    font('Helvetica'),
    font('Helvetica-Bold'),
  ];
  pages.forEach((blocks, i) => {
    const content = pageContent(blocks);
    objects.push(
      `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${WIDTH} ${HEIGHT}] ` +
        `/Resources << /Font << /F1 3 0 R /F2 4 0 R >> >> /Contents ${pageId(i) + 1} 0 R >>`,
      `<< /Length ${content.length} >>\nstream\n${content}\nendstream`);
  });

  let pdf = '%PDF-1.4\n';
  const offsets = objects.map((object, i) => {
    const offset = pdf.length;
    pdf += `${i + 1} 0 obj\n${object}\nendobj\n`;
    return offset;
  });
  const xref = pdf.length;
  pdf += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (const offset of offsets) pdf += `${String(offset).padStart(10, '0')} 00000 n \n`;
  pdf += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;

  fs.writeFileSync(path.join(fixtures, name), pdf, 'latin1');
  console.log(`Wrote test/fixtures/${name}`);
}

fs.mkdirSync(fixtures, { recursive: true });

writePdf('sample-paper.pdf', [
  [
    title('Tiny Networks for Zip Code Digits'),
    authors('Ada Example and Bob Sample'),
    abstractHeading,
    body('We train a small constrained network with backpropagation to read handwritten zip code digits.'),
    body('Weight sharing reduces the number of free parameters. The network generalizes well [1].'),
    heading('1 Introduction'),
    body('Learning with backpropagation [2] scales to real images.'),
  ],
  [
    heading('2 Method'),
    body('Each hidden unit applies a shared 5 by 5 kernel.'),
    body('Gradient descent minimizes mean squared error.'),
    heading('3 Results'),
    body('The test error rate is 5 percent.'),
  ],
  [
    heading('References'),
    body('[1] Y. LeCun, B. Boser, J. Denker. Backpropagation applied to handwritten zip code recognition. Neural Computation, 1989.'),
    body('[2] D. Rumelhart, G. Hinton, R. Williams. Learning representations by back-propagating errors. Nature, 1986.'),
  ],
]);

writePdf('sample-paper-2.pdf', [
  [
    title('Weight Sharing Revisited'),
    authors('Cara Third and Ada Example'),
    abstractHeading,
    body('We revisit weight sharing in convolutional networks trained with backpropagation.'),
    heading('1 Introduction'),
    body('Earlier work used tiny networks for zip code digits [1].'),
  ],
  [
    heading('References'),
    body('[1] A. Example, B. Sample. Tiny Networks for Zip Code Digits. 2026.'),
  ],
]);
