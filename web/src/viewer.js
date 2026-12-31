// The PDF.js viewer: rendering, text for the agent, and text selection.
import { PDFJS_DIR } from './config.js';
import { $ } from './dom.js';

const BASE = `/vendor/${PDFJS_DIR}/`;
const SELECTION_DELAY_MS = 250;
const CONTEXT_SPANS = 20;
const CONTEXT_CHARS = 800;
/** About what models look at in one picture; more pixels would only be scaled down again. */
const IMAGE_PIXELS = 2_400_000;
/** The share of a line's height above the baseline. */
const ASCENT = 0.8;

let pdfjsLib;
let pdfjsViewer;
let viewer;
let linkService;
let loadingTask = null;
/** The selection already reported, as `page text`, so that one selection is one request. */
let reported = '';

function loadStylesheet(href) {
  return new Promise((resolve, reject) => {
    const link = document.createElement('link');
    link.rel = 'stylesheet';
    link.href = href;
    link.onload = resolve;
    link.onerror = () => reject(new Error(`Could not load ${href}`));
    document.head.append(link);
  });
}

export async function initViewer() {
  const styles = loadStylesheet(`${BASE}web/pdf_viewer.css`);
  // The viewer reads the library from a global while it loads, so the order matters.
  pdfjsLib = await import(`${BASE}build/pdf.min.mjs`);
  pdfjsViewer = await import(`${BASE}web/pdf_viewer.mjs`);
  await styles;
  pdfjsLib.GlobalWorkerOptions.workerSrc = `${BASE}build/pdf.worker.min.mjs`;
  pdfjsLib.GlobalWorkerOptions.rendererSrc = `${BASE}build/pdf.renderer.min.mjs`;

  const eventBus = new pdfjsViewer.EventBus();
  linkService = new pdfjsViewer.PDFLinkService({
    eventBus,
    externalLinkTarget: pdfjsViewer.LinkTarget.BLANK,
    externalLinkRel: 'noopener noreferrer nofollow',
  });
  viewer = new pdfjsViewer.PDFViewer({
    container: $('viewerContainer'),
    viewer: $('viewer'),
    eventBus,
    linkService,
    imageResourcesPath: `${BASE}web/images/`,
    // Links work, but form fields are only drawn: a PDF cannot ask for a password.
    annotationMode: pdfjsLib.AnnotationMode.ENABLE,
  });
  linkService.setViewer(viewer);

  const showPage = () => {
    $('page-number').value = viewer.currentPageNumber;
    $('page-count').textContent = `/ ${viewer.pagesCount}`;
  };
  eventBus.on('pagesinit', () => {
    viewer.currentScaleValue = 'page-width';
    $('page-nav').hidden = false;
    showPage();
  });
  eventBus.on('pagechanging', showPage);
  $('page-prev').addEventListener('click', () => viewer.previousPage());
  $('page-next').addEventListener('click', () => viewer.nextPage());
  const number = $('page-number');
  // A number typed here and confirmed with Enter, or left in the field, opens that page.
  number.addEventListener('change', () => {
    const page = Number.parseInt(number.value, 10);
    if (page >= 1) goToPage(Math.min(page, viewer.pagesCount));
    showPage(); // puts back the current page after anything else
  });
  number.addEventListener('click', () => number.select());
  $('zoom-out').addEventListener('click', () => viewer.decreaseScale());
  $('zoom-in').addEventListener('click', () => viewer.increaseScale());
  $('zoom-fit').addEventListener('click', () => { viewer.currentScaleValue = 'page-width'; });

  let timer = 0;
  new ResizeObserver(() => {
    clearTimeout(timer);
    timer = setTimeout(refit, 120);
  }).observe($('reader-stage'));
}

/** Fits the pages to the current width again, unless the reader chose another zoom. */
function refit() {
  if (!viewer.pdfDocument) return;
  if (viewer.currentScaleValue === 'page-width') viewer.currentScaleValue = 'page-width';
  viewer.update();
}

export function goToPage(page) {
  linkService.goToPage(page);
}

export const currentPage = () => viewer.currentPageNumber;

export function closeDocument() {
  if (!loadingTask) return;
  viewer.setDocument(null);
  linkService.setDocument(null);
  loadingTask.destroy();
  loadingTask = null;
  reported = '';
  $('page-nav').hidden = true;
}

/**
 * Shows a PDF and calls `onDrawn` once its first page is on screen. Resolves with the outline and
 * metadata, which may be before or after that.
 */
export async function openDocument(arrayBuffer, onDrawn) {
  closeDocument();
  const task = pdfjsLib.getDocument({
    data: new Uint8Array(arrayBuffer),
    cMapUrl: `${BASE}cmaps/`,
    cMapPacked: true,
    standardFontDataUrl: `${BASE}standard_fonts/`,
    wasmUrl: `${BASE}wasm/`,
    iccUrl: `${BASE}iccs/`,
  });
  loadingTask = task;
  let doc;
  try {
    doc = await task.promise;
  } catch (error) {
    throw new Error(error.name === 'PasswordException'
      ? 'This PDF is password-protected.'
      : `Could not open this PDF: ${error.message}`);
  }
  if (task !== loadingTask) throw new Error('This PDF was closed before it was ready.');
  viewer.setDocument(doc);
  // Settled by the first `pagerendered` event of this document only, never by one of another.
  viewer.onePageRendered.then(onDrawn);
  linkService.setDocument(doc, null);
  const [outline, info] = await Promise.all([readOutline(doc), readInfo(doc)]);
  return { doc, numPages: doc.numPages, outline, info };
}

async function readInfo(doc) {
  const { info } = await doc.getMetadata();
  const text = value => (typeof value === 'string' ? value : '');
  return { Title: text(info.Title), Author: text(info.Author) };
}

async function readOutline(doc) {
  const entries = [];
  const visit = async (nodes, level) => {
    for (const node of nodes) {
      try {
        const dest = typeof node.dest === 'string' ? await doc.getDestination(node.dest) : node.dest;
        const page = typeof dest[0] === 'number' ? dest[0] + 1 : await doc.getPageIndex(dest[0]) + 1;
        entries.push({ title: node.title.trim(), page, level });
      } catch {
        // An entry without a usable target is no help for navigation.
      }
      if (level < 2) await visit(node.items, level + 1);
    }
  };
  await visit(await doc.getOutline() ?? [], 1);
  return entries;
}

/** Yields the text items of each page as `[text, x, y, size, endsLine, width]`. */
export async function* pageItems(doc) {
  const round = value => Math.round(value * 10) / 10;
  for (let number = 1; number <= doc.numPages; number++) {
    const page = await doc.getPage(number);
    const { items } = await page.getTextContent();
    const [left, bottom, right, top] = page.view;
    yield {
      page: number,
      width: right - left,
      height: top - bottom,
      items: items.filter(item => typeof item.str === 'string').map(item => {
        const [, , c, d, x, y] = item.transform;
        return [item.str, round(x), round(y), round(Math.hypot(c, d)), item.hasEOL ? 1 : 0,
          round(item.width)];
      }),
    };
    // Leave the main thread to scrolling and rendering between pages.
    await new Promise(resolve => { setTimeout(resolve); });
  }
}

// ---- Scans ----

/** A picture of a page for a model, as a JPEG data URL. */
export async function pageImage(doc, number) {
  const page = await doc.getPage(number);
  const { width, height } = page.getViewport({ scale: 1 });
  const viewport = page.getViewport({ scale: Math.sqrt(IMAGE_PIXELS / (width * height)) });
  const canvas = document.createElement('canvas');
  canvas.width = Math.round(viewport.width);
  canvas.height = Math.round(viewport.height);
  await page.render({ canvas, viewport }).promise;
  return canvas.toDataURL('image/jpeg', 0.8);
}

/** What PDF.js would report had the lines, with boxes in thousandths of the page, been text. */
function toTextContent(page, lines) {
  const { width, height, transform } = page.getViewport({ scale: 1 / page.userUnit });
  const toPdf = pdfjsLib.Util.inverseTransform(transform);
  const items = lines.map(({ box, text }) => {
    const [left, right] = [box[0], box[2]].map(x => x / 1000 * width);
    const [top, bottom] = [box[1], box[3]].map(y => y / 1000 * height);
    const size = bottom - top;
    return {
      str: text,
      dir: 'ltr',
      width: right - left,
      height: size,
      transform: pdfjsLib.Util.transform(toPdf, [size, 0, 0, -size, left, top + ASCENT * size]),
      fontName: 'scan',
      hasEOL: true,
    };
  });
  const scan = { fontFamily: 'serif', ascent: ASCENT, descent: ASCENT - 1, vertical: false };
  return { items, styles: { scan }, lang: null };
}

/** Gives a scanned page the lines read off it as its text, so that they can be selected. */
export async function setPageText(doc, number, lines) {
  const page = await doc.getPage(number);
  const content = toTextContent(page, lines);
  page.streamTextContent = () => new ReadableStream({
    start(controller) {
      controller.enqueue(content);
      controller.close();
    },
  });
  // Pages drawn from now on ask for their text by themselves; one on screen has to ask again.
  const view = viewer.pdfDocument === doc && viewer.getPageView(number - 1);
  if (!view?.textLayer) return;
  view.textLayer.cancel();
  if (view.renderingState !== pdfjsViewer.RenderingStates.FINISHED) return;
  try {
    await view.textLayer.render({ viewport: view.viewport });
  } catch (error) {
    if (error.name !== 'AbortException') throw error;
  }
}

// ---- Selection ----

const elementOf = node => (node.nodeType === Node.ELEMENT_NODE ? node : node.parentElement);

/** The text around one end of the selection: the rest of its span and up to 20 more spans. */
function textBeside(node, offset, direction) {
  const layer = elementOf(node).closest('.textLayer');
  if (!layer) return '';
  const spans = [...layer.querySelectorAll('span')].filter(span => !span.firstElementChild);
  const index = spans.findIndex(span => span.contains(node));
  if (index < 0) return '';
  const own = node.nodeType === Node.TEXT_NODE ? node.data : '';
  const parts = direction < 0
    ? [...spans.slice(Math.max(0, index - CONTEXT_SPANS), index).map(s => s.textContent),
      own.slice(0, offset)]
    : [own.slice(offset), ...spans.slice(index + 1, index + 1 + CONTEXT_SPANS).map(s => s.textContent)];
  const text = parts.join(' ').replace(/\s+/g, ' ').trim();
  return direction < 0 ? text.slice(-CONTEXT_CHARS) : text.slice(0, CONTEXT_CHARS);
}

/** Calls `callback({text, page, before, after})` when the reader selects text in the paper. */
export function onSelection(callback) {
  const report = () => {
    const selection = getSelection();
    if (selection.rangeCount === 0 || selection.isCollapsed) {
      reported = '';
      return;
    }
    const range = selection.getRangeAt(0);
    const page = Number(elementOf(range.startContainer).closest('#viewer .page')?.dataset.pageNumber);
    const text = selection.toString()
      .replace(/(\p{Ll})-\s*\n\s*(?=\p{Ll})/gu, '$1') // words split at a line end
      .replace(/\s+/g, ' ').trim();
    const id = `${page} ${text}`;
    if (!page || text.length < 2 || text.length > 2000 || id === reported) return;
    reported = id;
    callback({
      text,
      page,
      before: textBeside(range.startContainer, range.startOffset, -1),
      after: textBeside(range.endContainer, range.endOffset, 1),
    });
  };
  let timer = 0;
  const schedule = () => {
    clearTimeout(timer);
    timer = setTimeout(report, SELECTION_DELAY_MS);
  };
  $('viewer').addEventListener('pointerdown', event => {
    // A new selection starts, even if it ends up covering the same text.
    if (event.button === 0) reported = '';
  });
  document.addEventListener('pointerup', schedule);
  document.addEventListener('keyup', schedule);
}
