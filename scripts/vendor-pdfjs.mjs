import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const source = path.join(root, 'node_modules', 'pdfjs-dist');
const vendor = path.join(root, 'web', 'vendor');

const FILES = [
  'LICENSE',
  'build/pdf.min.mjs',
  'build/pdf.worker.min.mjs',
  'build/pdf.renderer.min.mjs',
  'web/pdf_viewer.mjs',
  'web/pdf_viewer.css',
  'web/images',
  'cmaps',
  'standard_fonts',
  'wasm',
  'iccs',
];

if (!fs.existsSync(source)) {
  console.error('Run npm install first.');
  process.exit(1);
}

const { version } = JSON.parse(fs.readFileSync(path.join(source, 'package.json'), 'utf8'));
fs.mkdirSync(vendor, { recursive: true });
for (const entry of fs.readdirSync(vendor)) {
  if (entry.startsWith('pdfjs-')) fs.rmSync(path.join(vendor, entry), { recursive: true });
}

const target = path.join(vendor, `pdfjs-${version}`);
for (const file of FILES) {
  fs.cpSync(path.join(source, file), path.join(target, file), { recursive: true });
}
console.log(`Vendored pdfjs-dist ${version} into ${path.relative(root, target)}`);
