// The References tab: the paper's reference list, linked to papers in the library.
import { $, button, el } from '../dom.js';
import { state, subscribe } from '../state.js';
import { loading } from '../ui.js';
import { scanNotice } from './plan.js';
import { openingText } from './status.js';

export function initReferences(app) {
  const tab = $('tab-references');

  function item({ n, label, raw }) {
    const stored = state.inLibrary[n];
    return el('li', {},
      button(`${label ?? `${n}.`} ${raw}`, () => app.explore.start('card.open',
        { paperId: state.paper.id, kind: 'reference', n }), { className: 'link reference' }),
      stored && el('p', { className: 'chips' },
        el('span', { className: 'tag' }, 'In your library'),
        button('Open', () => app.openStored(stored.paperId), { className: 'chip', title: stored.title })));
  }

  function content() {
    const { opening, paper, notice } = state;
    if (opening) return loading(openingText(opening));
    if (!paper) return el('p', { className: 'empty' }, 'Open a paper to see its references.');
    if (notice === 'no_text') return scanNotice(app);
    if (!paper.hasDoc) return loading('Reading the text of the paper…');
    if (paper.references.length === 0) {
      return el('p', { className: 'empty' }, 'No reference list was found in this PDF.');
    }
    return el('ul', { className: 'plain references' }, paper.references.map(item));
  }

  const render = () => tab.replaceChildren(content());
  subscribe(patch => {
    if (['opening', 'paper', 'inLibrary', 'notice', 'scan', 'providers'].some(key => key in patch)) render();
  });
  render();
}
