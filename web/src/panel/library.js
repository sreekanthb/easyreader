// The library dialog, and the start screen with recent papers.
import { api } from '../api.js';
import { $, button, el } from '../dom.js';
import { state } from '../state.js';
import { attempt, fillDialog, openDialog } from '../ui.js';

const RECENT = 5;
export const nameOf = paper => paper.title || paper.name;
const listPapers = async () => (await api('GET', '/api/papers')).papers;

export function initLibrary(app) {
  const dialog = $('dlg-library');

  const open = paper => {
    dialog.close();
    app.openStored(paper.id, nameOf(paper));
  };

  async function remove(paper) {
    if (!confirm(`Delete “${nameOf(paper)}” with its notes from your library?`)) return;
    await api('DELETE', `/api/papers/${paper.id}`);
    if (state.paper?.id === paper.id) app.closePaper();
    await render();
  }

  async function render() {
    const papers = await listPapers();
    fillDialog('dlg-library', 'Library', papers.length === 0
      ? el('p', { className: 'empty' }, 'Papers you open are kept here.')
      : el('ul', { className: 'plain papers' }, papers.map(paper => el('li', {},
        el('div', {},
          el('strong', {}, nameOf(paper)),
          el('p', { className: 'muted' }, [paper.authors.slice(0, 4).join(', '),
            `opened ${new Date(paper.openedAt).toLocaleString()}`].filter(Boolean).join(' · '))),
        button('Open', () => open(paper), { className: 'primary' }),
        button('Delete', () => attempt(() => remove(paper)))))));
  }

  $('btn-library').addEventListener('click', () => attempt(async () => {
    await render();
    openDialog('dlg-library');
  }));
}

/** Shows the start screen in place of a paper. */
export async function showStart(app) {
  const zone = $('dropzone');
  // Without the list there is still a start screen.
  const recent = (await attempt(listPapers) ?? []).slice(0, RECENT);
  if (state.opening || state.paper) return; // opened while the list was loading
  zone.replaceChildren(
    el('h2', {}, 'Drop a PDF here'),
    el('p', {}, 'or'),
    el('div', { className: 'actions' },
      button('Open PDF', () => $('file-input').click(), { className: 'primary' }),
      button('Import from URL', app.openImport)),
    ...(recent.length > 0 ? [
      el('h3', {}, 'Recent papers'),
      el('ul', { className: 'plain' }, recent.map(paper => el('li', {},
        button(nameOf(paper), () => app.openStored(paper.id, nameOf(paper)), { className: 'link' })))),
    ] : []));
  zone.hidden = false;
}
