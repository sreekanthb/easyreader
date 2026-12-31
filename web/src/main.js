import { createAgent } from './agent/rpc.js';
import { api, downloadPdf, uploadPdf } from './api.js';
import { APP_NAME } from './config.js';
import { $ } from './dom.js';
import { initAuthors } from './panel/authors.js';
import { initExplore } from './panel/explore.js';
import { initLibrary, showStart } from './panel/library.js';
import { initPlan } from './panel/plan.js';
import { initReferences } from './panel/references.js';
import { initSettings } from './panel/settings.js';
import { initStatus, openingText } from './panel/status.js';
import { missingSetup } from './providers.js';
import { readScan } from './scan.js';
import { state, subscribe, update } from './state.js';
import { attempt, initSplitter, initTabs, toast } from './ui.js';
import {
  closeDocument, goToPage, initViewer, onSelection, openDocument, pageItems, setPageText,
} from './viewer.js';

const RETRY_MS = 3000;
/** Every page of a scan costs a request, so longer ones wait for the reader to ask. */
const AUTO_SCAN_PAGES = 40;

const NO_PAPER = {
  paper: null, digest: null, authors: [], cards: [], inLibrary: {}, notice: null, scan: null,
};

/** Increases with every paper that is opened, so that a slower earlier one can tell it lost. */
let opening = 0;

/** Resolves once the background server answers; until then the banner says how to start it. */
async function waitForServer() {
  for (;;) {
    try {
      await api('GET', '/api/health');
      $('offline-banner').hidden = true;
      return;
    } catch {
      $('offline-banner').hidden = false;
      await new Promise(resolve => { setTimeout(resolve, RETRY_MS); });
    }
  }
}

// ---- Opening papers ----

/** Sends the text of every page to the agent, which extracts the structure from it. */
async function feedText(run, paperId, doc) {
  for await (const page of pageItems(doc)) {
    if (run !== opening) return;
    app.agent.notify('paper.page', { paperId, ...page });
  }
  app.agent.notify('paper.pagesDone', { paperId });
}

/** `bytes` and `registered` are promises: the PDF, and its `{id, known}` in the library. */
async function openPaper(bytes, registered) {
  const run = ++opening;
  update(NO_PAPER);
  $('dropzone').hidden = true;
  $('paper-title').textContent = 'Opening…';

  const details = registered.then(({ id }) => api('GET', `/api/papers/${id}`));
  const opened = bytes.then(openDocument);
  const [document_, stored] = await Promise.allSettled([opened, details]);
  if (run !== opening) return;

  if (document_.status === 'rejected' || stored.status === 'rejected') {
    toast((document_.reason ?? stored.reason).message);
    const upload = await registered.catch(() => null);
    if (document_.status === 'rejected' && upload?.known === false) {
      await attempt(() => api('DELETE', `/api/papers/${upload.id}`));
    }
    await closePaper();
    return;
  }

  const { doc, numPages, outline, info } = document_.value;
  const { paper, digest, cards, inLibrary, scan } = stored.value;
  const read = new Set(scan.map(({ page }) => page));
  const missing = Array.from({ length: numPages }, (_, i) => i + 1).filter(page => !read.has(page));
  app.readScan = () => readScan({
    agent: app.agent, paperId: paper.id, doc, isOpen: () => run === opening,
  });
  update({
    paper, digest: digest && { ...digest.data, done: true }, cards, inLibrary,
    scan: { total: numPages, missing, running: false, error: null },
  });
  history.replaceState(null, '', `/?paper=${paper.id}`);
  await app.agent.call('paper.open',
    { paperId: paper.id, numPages, outline, info, paper, digest, scan });
  if (scan.length > 0) await Promise.all(scan.map(({ page, lines }) => setPageText(doc, page, lines)));
  else if (!paper.hasDoc) await feedText(run, paper.id, doc);
}

function openFile(file) {
  return attempt(() => openPaper(file.arrayBuffer(), uploadPdf(file)));
}

function openStored(id) {
  return attempt(() => openPaper(downloadPdf(id), Promise.resolve({ id, known: true })));
}

async function closePaper() {
  opening++;
  closeDocument();
  update(NO_PAPER);
  history.replaceState(null, '', '/');
  await attempt(() => showStart(app));
}

// ---- Wiring ----

const app = {
  agent: createAgent(new Worker('/src/agent/worker.js', { type: 'module' })),
  goToPage,
  openStored,
  closePaper,
  /** Reads the open scan; set for each paper. */
  readScan: null,
};

app.agent.on('paper.update', ({ paperId, part, ...fields }) => {
  if (paperId !== state.paper?.id) return;
  switch (part) {
    case 'doc':
      // The progress may have changed here since the agent asked for the paper.
      update({ ...fields, paper: { ...fields.paper, progress: state.paper.progress } });
      break;
    case 'digest':
      update({ digest: { ...fields.digest, done: fields.done, error: fields.error } });
      break;
    case 'authors':
      update({ authors: fields.authors });
      break;
    case 'notice':
      update({ notice: fields.code });
      break;
  }
});
app.agent.on('cards.more', ({ items }) => {
  for (const item of items) app.explore.start('card.open', item);
});

subscribe(patch => {
  if (!('paper' in patch)) return;
  const title = patch.paper ? patch.paper.title || patch.paper.name : APP_NAME;
  $('paper-title').textContent = title;
  document.title = patch.paper ? `${title} — ${APP_NAME}` : APP_NAME;
});

// A scan is read as soon as there is a model to read it.
subscribe(patch => {
  if (state.notice !== 'no_text' || !('notice' in patch || 'providers' in patch)) return;
  if (missingSetup(state.providers) || state.scan.missing.length > AUTO_SCAN_PAGES) return;
  app.readScan();
});

function initOpening() {
  const input = $('file-input');
  const stage = $('reader-stage');
  $('btn-open').addEventListener('click', () => input.click());
  input.addEventListener('change', () => {
    if (input.files[0]) openFile(input.files[0]);
    input.value = '';
  });
  stage.addEventListener('dragover', event => {
    event.preventDefault();
    stage.classList.add('dropping');
  });
  stage.addEventListener('dragleave', () => stage.classList.remove('dropping'));
  stage.addEventListener('drop', event => {
    event.preventDefault();
    stage.classList.remove('dropping');
    if (event.dataTransfer.files[0]) openFile(event.dataTransfer.files[0]);
  });
}

/** Reports the result of a sign-in that just returned here; true when it succeeded. */
function takeSignInResult() {
  const result = /^#auth=\w+?_(ok|error)(?::(.*))?$/.exec(location.hash);
  if (!result) return false;
  history.replaceState(null, '', location.pathname + location.search);
  const [, outcome, reason] = result;
  toast(outcome === 'ok' ? 'Connected.' : `Sign-in failed: ${decodeURIComponent(reason)}`);
  return outcome === 'ok';
}

async function boot() {
  navigator.serviceWorker?.register('/sw.js').catch(console.warn);
  initTabs();
  initSplitter();
  app.explore = initExplore(app);
  initPlan(app);
  initAuthors(app);
  initReferences(app);
  initStatus();
  initLibrary(app);
  const settings = initSettings(app);
  app.openSettings = settings.open;

  await waitForServer();
  await initViewer();
  initOpening();
  onSelection(selection => {
    if (state.paper) app.explore.start('select', { paperId: state.paper.id, ...selection });
  });

  const signedIn = takeSignInResult();
  update({ providers: await api('GET', '/api/providers') });
  if (signedIn || !state.providers.active) settings.open();

  const returnTo = sessionStorage.getItem('rpwa.returnPaper');
  sessionStorage.removeItem('rpwa.returnPaper');
  const id = new URLSearchParams(location.search).get('paper') ?? returnTo;
  if (id) await openStored(id);
  else await showStart(app);
}

await boot();
