import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { PDFJS_DIR } from '../web/src/config.js';

const repo = new URL('../', import.meta.url);

test('the PDF.js build named in config.js is vendored', () => {
  for (const file of ['build/pdf.min.mjs', 'web/pdf_viewer.mjs']) {
    assert.ok(fs.existsSync(new URL(`web/vendor/${PDFJS_DIR}/${file}`, repo)), file);
  }
});

test('fixtures are PDF files', () => {
  for (const file of ['sample-paper.pdf', 'sample-paper-2.pdf']) {
    const bytes = fs.readFileSync(new URL(`test/fixtures/${file}`, repo));
    assert.equal(bytes.subarray(0, 5).toString('latin1'), '%PDF-');
  }
});
