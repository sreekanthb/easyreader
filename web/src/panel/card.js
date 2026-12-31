// One answer in the Explore thread: created empty, filled by run events or by a stored card.
import { button, el, externalLink } from '../dom.js';
import { renderMarkdown } from '../md.js';

const KIND_LABELS = {
  explain: 'Explanation',
  followup: 'Follow-up',
  diagram: 'Diagram',
  reference: 'Reference',
  author: 'Author',
  author_detail: 'Author profile',
  chat: 'Your question',
};
const VARIANT_LABELS = { simpler: 'Simpler', deeper: 'Deeper' };
/** Kinds that state facts about the world, which only web sources can back. */
const WEB_KINDS = new Set(['author', 'author_detail', 'reference']);
const USAGE_URL = 'https://chatgpt.com/settings/usage';
const MAX_SVG_CHARS = 100_000;
const BAD_DIAGRAM = 'The diagram could not be rendered.';

const shorten = (text, max) => (text.length > max ? `${text.slice(0, max - 1)}…` : text);

/** The sources of an author are named by the model; elsewhere the provider's search reports them. */
export const AUTHOR_SOURCES = 'Sources named by the AI';

export const sourceList = (sources, heading = 'Sources') => sources.length > 0 && el('div', { className: 'sources' },
  el('h4', {}, heading),
  el('ul', {}, sources.map(({ url, title }) => el('li', {}, externalLink(url, title || url)))));

export const unverifiedBadge = verified => verified === false &&
  el('p', { className: 'badge' }, 'Unverified — answered from model memory');

const workList = (heading, works) => works.length > 0 && [
  el('h4', {}, heading),
  el('ul', {}, works.map(({ title, year }) => el('li', {}, year ? `${title} (${year})` : title))),
];

/** `shownName` is the name above the details; the full name is added when it says more. */
export const authorDetails = (
  { fullName, affiliation, bio, notable, recent, homepage }, shownName,
) => [
  fullName && fullName !== shownName &&
    el('p', { className: 'affiliation' }, `Full name: ${fullName}`),
  affiliation && el('p', { className: 'affiliation' }, affiliation),
  bio && el('p', {}, bio),
  workList('Notable work', notable),
  workList('Recent work', recent),
  homepage && el('p', {}, externalLink(homepage, 'Homepage')),
].flat();

/** An agent error with the button that resolves it; `Retry` is always there too. */
export function errorBox({ message, action }, { retry, openSettings }) {
  const primary = {
    manage_usage: () => button('Manage usage',
      () => window.open(USAGE_URL, '_blank', 'noopener'), { className: 'primary' }),
    sign_in: () => button('Open Settings', openSettings, { className: 'primary' }),
    settings: () => button('Open Settings', openSettings, { className: 'primary' }),
  }[action]?.();
  return el('div', { className: 'error' },
    action === 'manage_usage' && el('h4', {}, 'Usage limit reached'),
    el('p', {}, message), primary, button('Retry', retry));
}

/** Chips that open other papers of the library. `papers` is `[{paperId, title, where}]`. */
export const libraryChips = (heading, papers, openStored) => papers.length > 0 &&
  el('div', { className: 'chips' }, el('span', { className: 'chips-label' }, heading),
    papers.map(({ paperId, title, where }) => button(where ? `${title} · ${where}` : title,
      () => openStored(paperId), { className: 'chip' })));

/** Elements that a few characters can make endlessly expensive to draw; the prompt allows none of them. */
const COSTLY_SVG = 'use, pattern, filter, mask, image, foreignObject';

/** An image of the SVG, or null when it is not a usable diagram. As an image it cannot run code. */
function diagramImage(svg, subject) {
  if (svg.length > MAX_SVG_CHARS) return null;
  const parsed = new DOMParser().parseFromString(svg, 'image/svg+xml');
  if (parsed.documentElement.localName !== 'svg' || parsed.querySelector('parsererror')) return null;
  if (parsed.querySelector(COSTLY_SVG)) return null;
  const src = URL.createObjectURL(new Blob([svg], { type: 'image/svg+xml' }));
  const release = () => URL.revokeObjectURL(src);
  return el('img', {
    src, alt: `Diagram: ${subject}`, className: 'diagram', onload: release, onerror: release,
  });
}

/**
 * `actions` connects the card to the app:
 *   goToPage(page), openStored(paperId), openSettings(), stop(), retry(), regenerate(),
 *   act(action, question), ask(question), alsoIn() → [{paperId, title}] for the card of an author
 */
export class CardView {
  constructor(info, actions) {
    this.info = info;
    this.actions = actions;
    /** new → streaming → finished, failed or stopped */
    this.state = 'new';
    this.text = '';
    this.frame = 0;

    this.controls = el('span', { className: 'controls' });
    this.gloss = el('p', { className: 'gloss', hidden: true });
    this.body = el('div', { className: 'body' });
    this.status = el('p', { className: 'status', hidden: true });
    this.note = el('p', { className: 'note', hidden: true });
    this.sources = el('div');
    this.library = el('div');
    this.footer = el('div', { className: 'actions' });
    const label = [KIND_LABELS[info.kind], VARIANT_LABELS[info.variant]].filter(Boolean).join(' · ');
    this.root = el('article', { className: 'card', 'data-kind': info.kind, 'data-key': info.key },
      el('header', {},
        el('div', { className: 'card-line' },
          el('span', { className: 'kind' }, label),
          info.page && button(`p.${info.page}`, () => actions.goToPage(info.page),
            { className: 'link', title: 'Show in the paper' }),
          this.controls),
        el('h3', { title: info.subject }, info.kind === 'chat' ? info.subject : shorten(info.subject, 80))),
      this.gloss, this.body, this.status, this.note, this.sources, this.library, this.footer);
  }

  /** Clears the card for a new answer. */
  begin() {
    this.state = 'streaming';
    this.text = '';
    this.setLine(this.gloss, '');
    this.setLine(this.note, '');
    this.setLine(this.status, this.info.kind === 'diagram' ? 'Drawing…' : 'Thinking…');
    for (const part of [this.body, this.sources, this.library, this.footer]) part.replaceChildren();
    this.controls.replaceChildren(button('Stop', () => this.actions.stop(), { className: 'link' }));
  }

  apply(event) {
    switch (event.type) {
      case 'gloss': this.setLine(this.gloss, event.text); break;
      case 'library': this.showLibrary(event.items); break;
      case 'status': this.setLine(this.status, 'Searching the web…'); break;
      case 'note': this.setLine(this.note, event.text); break;
      case 'sources': this.sources.replaceChildren(...[sourceList(event.sources)].filter(Boolean)); break;
      case 'delta':
        this.text += event.text;
        this.setLine(this.status, '');
        this.paintSoon();
        break;
      case 'cached':
      case 'done': this.finish(event.card); break;
      case 'error': this.fail(event); break;
    }
  }

  setLine(line, text) {
    line.textContent = text;
    line.hidden = !text;
  }

  showLibrary(items) {
    const chips = libraryChips('From your library', items, this.actions.openStored);
    this.library.replaceChildren(...[chips].filter(Boolean));
  }

  paintSoon() {
    this.frame ||= requestAnimationFrame(() => {
      this.frame = 0;
      this.body.replaceChildren(renderMarkdown(this.text));
    });
  }

  settle(state) {
    this.state = state;
    cancelAnimationFrame(this.frame);
    this.frame = 0;
    this.setLine(this.status, '');
  }

  finish(card) {
    this.settle('finished');
    const { kind, text, data, sources, library, verified } = card;
    if (data.gloss) this.setLine(this.gloss, data.gloss);
    if (kind === 'diagram') {
      this.body.replaceChildren(diagramImage(data.svg, card.subject) ?? el('p', {}, BAD_DIAGRAM));
    } else if (kind === 'author') {
      this.body.replaceChildren(...authorDetails(data, this.info.subject).filter(Boolean));
    } else {
      this.body.replaceChildren(renderMarkdown(text));
    }
    const badge = WEB_KINDS.has(kind) && unverifiedBadge(verified);
    const list = sourceList(sources, kind === 'author' ? AUTHOR_SOURCES : undefined);
    this.sources.replaceChildren(...[list, badge].filter(Boolean));
    if (kind === 'author') {
      const chips = libraryChips('Also in your library', this.actions.alsoIn(),
        this.actions.openStored);
      this.library.replaceChildren(...[chips].filter(Boolean));
    } else {
      this.showLibrary(library);
    }
    this.controls.replaceChildren(
      button('Regenerate', () => this.actions.regenerate(), { className: 'link' }));
    this.footer.replaceChildren(...this.followingSteps(card).filter(Boolean));
  }

  followingSteps({ kind, variant, data }) {
    const { act, ask } = this.actions;
    if (kind === 'author') return [button('More', () => act('author_detail'))];
    if (kind === 'chat') {
      return data.followups.map(question =>
        button(question, () => ask(question), { className: 'chip question' }));
    }
    if (kind !== 'explain' && kind !== 'followup') return [];
    return [
      variant !== 'simpler' && button('Simpler', () => act('simpler')),
      variant !== 'deeper' && button('Deeper', () => act('deeper')),
      button('Diagram', () => act('diagram')),
      ...(data.followups ?? []).map(question =>
        button(question, () => act('followup', question), { className: 'chip question' })),
    ];
  }

  fail(error) {
    this.settle('failed');
    this.controls.replaceChildren();
    this.footer.replaceChildren(errorBox(error, this.actions));
  }

  stopped() {
    this.settle('stopped');
    this.controls.replaceChildren(button('Retry', () => this.actions.retry(), { className: 'link' }));
    this.setLine(this.status, 'Stopped.');
  }
}
