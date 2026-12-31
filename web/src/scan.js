// Scans: pages that are pictures. A model reads them, so that their text can be selected.
import { state, update } from './state.js';
import { currentPage, pageImage, setPageText } from './viewer.js';

/** Browsers open six connections to a server; the rest are for what the reader does meanwhile. */
const PARALLEL = 4;

/**
 * Has the agent read the pages that have no text yet, always the one nearest to the view next.
 * `isOpen` tells whether `doc` is still the open document.
 */
export async function readScan({ agent, paperId, doc, isOpen }) {
  if (state.scan.running) return;
  const change = patch => {
    if (isOpen()) update({ scan: { ...state.scan, ...patch } });
  };
  const waiting = new Set(state.scan.missing);
  const takeNearest = () => {
    const distance = page => Math.abs(page - currentPage());
    const page = [...waiting].reduce((a, b) => (distance(b) < distance(a) ? b : a));
    waiting.delete(page);
    return page;
  };
  let error = null;
  const fail = reason => {
    error ??= reason;
    waiting.clear(); // the others stop after the page they are on
  };

  async function work() {
    while (waiting.size > 0 && isOpen()) {
      const page = takeNearest();
      const image = await pageImage(doc, page);
      const lines = await agent.call('scan.page', { paperId, page, image });
      if (!isOpen()) return;
      await setPageText(doc, page, lines);
      change({ missing: state.scan.missing.filter(n => n !== page) });
    }
  }

  change({ running: true, error: null });
  await Promise.all(Array.from({ length: PARALLEL }, () => work().catch(fail)));
  if (!error && isOpen()) await agent.call('scan.done', { paperId }).catch(fail);
  change({ running: false, error });
}
