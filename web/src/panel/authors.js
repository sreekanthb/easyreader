// The Authors tab: who wrote the paper and what else they did.
import { $, button, el } from '../dom.js';
import { missingSetup } from '../providers.js';
import { state, subscribe } from '../state.js';
import { loading } from '../ui.js';
import {
  AUTHOR_SOURCES, authorDetails, errorBox, libraryChips, sourceList, unverifiedBadge,
} from './card.js';
import { scanNotice, setupPrompt } from './plan.js';
import { openingText } from './status.js';

export function initAuthors(app) {
  const tab = $('tab-authors');

  const openAuthor = name => app.explore.start('card.open',
    { paperId: state.paper.id, kind: 'author', subject: name });

  function details({ name, key, status, card, error }) {
    if (status === 'pending') return [loading('Looking up…')];
    if (status === 'error' && !error) {
      return [el('p', {}, 'No information found.'), button('Retry', () => openAuthor(name))];
    }
    if (status !== 'ready') return [];
    return [
      ...authorDetails(card.data, name),
      sourceList(card.sources, AUTHOR_SOURCES),
      unverifiedBadge(card.verified),
      card.key && button('More', () => app.explore.start('action',
        { paperId: state.paper.id, cardKey: key, action: 'author_detail' })),
    ];
  }

  function row(author) {
    return el('article', { className: 'card' },
      el('h3', {}, author.name),
      details(author),
      libraryChips('Also in your library', author.alsoIn, app.openStored));
  }

  function content() {
    const { opening, paper, authors, notice } = state;
    if (opening) return [loading(openingText(opening))];
    if (!paper) return [el('p', { className: 'empty' }, 'Open a paper to see its authors.')];
    if (notice === 'no_text') return [scanNotice(app)];
    // Until the agent reports, show the names found in the PDF.
    const known = authors.length > 0
      ? authors
      : paper.authors.map(name => ({ name, status: 'idle', alsoIn: [] }));
    if (known.length === 0) {
      return [paper.hasDoc
        ? el('p', { className: 'empty' }, 'No author names were found in this PDF.')
        : loading('Reading the text of the paper…')];
    }
    // One request looks up all authors, so its failure is shown once.
    const failed = known.find(author => author.error);
    return [
      missingSetup(state.providers) && setupPrompt(app, 'information about the authors'),
      failed && errorBox(failed.error,
        { retry: () => app.agent.notify('prepare'), openSettings: app.openSettings }),
      ...known.map(row),
    ].filter(Boolean);
  }

  const render = () => tab.replaceChildren(...content());
  subscribe(patch => {
    if (['opening', 'paper', 'authors', 'notice', 'scan', 'providers'].some(key => key in patch)) render();
  });
  render();
}
