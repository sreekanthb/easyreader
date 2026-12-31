// The dialog that adds a paper from its web address.
import { api } from '../api.js';
import { $, el } from '../dom.js';
import { fillDialog, loading, openDialog } from '../ui.js';
import { nameOf } from './library.js';

/** Returns `open()`, which shows the dialog. The open paper stays until the new one has arrived. */
export function initImport(app) {
  const dialog = $('dlg-import');
  let download = null;

  const input = el('input', {
    type: 'text', inputMode: 'url', autocomplete: 'off', spellcheck: false, required: true,
    placeholder: 'https://arxiv.org/abs/2512.10942',
  });
  const submit = el('button', { type: 'submit', className: 'primary' }, 'Import');
  const status = el('div', { role: 'status' });

  async function start() {
    const address = input.value.trim();
    if (!address) return;
    const current = download = new AbortController();
    submit.disabled = true;
    status.replaceChildren(loading('Downloading the PDF…'));
    try {
      const { id, known, paper } = await api('POST', '/api/papers/import', { url: address }, current.signal);
      if (current.signal.aborted) return;
      download = null;
      dialog.close();
      app.openStored(id, nameOf(paper), known);
    } catch (error) {
      if (current.signal.aborted) return;
      status.replaceChildren(el('p', { className: 'error' }, error.message));
      submit.disabled = false;
      input.select();
    }
  }

  const form = el('form', {
    onsubmit: event => {
      event.preventDefault();
      start();
    },
  },
  el('label', {}, 'Link to the PDF, or to the page of the paper', input),
  el('p', { className: 'muted' }, 'Works with arXiv and most journals and conferences that offer the PDF freely.'),
  status, submit);

  dialog.addEventListener('close', () => download?.abort());

  function open() {
    download = null;
    input.value = '';
    submit.disabled = false;
    status.replaceChildren();
    fillDialog('dlg-import', 'Import from URL', form);
    openDialog('dlg-import');
    input.focus();
  }
  $('btn-import').addEventListener('click', open);
  return open;
}
