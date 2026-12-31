// The Plan tab: summary, reading steps, key concepts and key references.
import { api } from '../api.js';
import { $, button, el } from '../dom.js';
import { missingSetup } from '../providers.js';
import { state, subscribe } from '../state.js';
import { attempt } from '../ui.js';
import { errorBox } from './card.js';

/** What to connect before the agent can work, as panel content; null when nothing is missing. */
export function setupPrompt(app, purpose) {
  const missing = missingSetup(state.providers);
  if (!missing) return null;
  return el('div', { className: 'empty' },
    el('p', {}, missing === 'provider'
      ? `Connect an AI provider to get ${purpose}.`
      : `Choose the AI models to get ${purpose}.`),
    button('Open Settings', app.openSettings, { className: 'primary' }));
}

/** What the panel shows while the pages of a scan are pictures without text. */
export function scanNotice(app) {
  const { total, missing, running, error } = state.scan;
  if (error) return errorBox(error, { retry: app.readScan, openSettings: app.openSettings });
  const intro = el('p', {}, 'This PDF is a scan: its pages are pictures, not text.');
  if (running) {
    return el('div', { className: 'empty' }, intro,
      el('p', { role: 'status' }, `Reading them with AI: ${total - missing.length} of ${total} pages done.`),
      el('p', {}, 'You can select text on a page as soon as it is done.'));
  }
  return setupPrompt(app, 'its text') ?? el('div', { className: 'empty' }, intro,
    button(`Read ${missing.length} pages with AI`, app.readScan, { className: 'primary' }));
}

export function initPlan(app) {
  const tab = $('tab-plan');

  function setStepDone(index, done) {
    const doneSteps = new Set(state.paper.progress.doneSteps);
    if (done) doneSteps.add(index);
    else doneSteps.delete(index);
    // Only the checkbox shows this, and it is already up to date.
    state.paper.progress = { doneSteps: [...doneSteps] };
    attempt(() => api('PATCH', `/api/papers/${state.paper.id}`, { progress: state.paper.progress }));
  }

  const pageButton = (label, page) => page &&
    button(label ? `${label} · p.${page}` : `p.${page}`, () => app.goToPage(page), { className: 'link' });

  const stepItem = (step, index) => el('li', {},
    el('label', {},
      el('input', {
        type: 'checkbox',
        checked: state.paper.progress.doneSteps.includes(index),
        onchange: event => setStepDone(index, event.target.checked),
      }),
      el('strong', {}, step.title),
      step.minutes && el('span', { className: 'muted' }, ` ${step.minutes} min`)),
    el('p', {}, step.why),
    pageButton(step.section, step.page));

  const conceptItem = ({ term, gloss, prereq, page }) => el('li', {},
    button(term, () => {
      if (page) app.goToPage(page);
      app.explore.start('card.open', { paperId: state.paper.id, kind: 'explain', subject: term, page });
    }, { className: 'link term' }),
    prereq && el('span', { className: 'tag' }, 'know first'),
    el('p', {}, gloss));

  function keyReferenceItem({ n, why }) {
    const reference = state.paper.references.find(r => r.n === n);
    return el('li', {},
      button(`${reference.label ?? n} ${reference.raw}`, () => app.explore.start('card.open',
        { paperId: state.paper.id, kind: 'reference', n }), { className: 'link reference' }),
      el('p', {}, why));
  }

  const prepare = () => attempt(() => app.agent.call('digest', { paperId: state.paper.id }));

  function content() {
    const { paper, digest, notice } = state;
    if (!paper) return [el('p', { className: 'empty' }, 'Open a paper to get a reading plan.')];
    if (notice === 'no_text') return [scanNotice(app)];
    if (!digest) {
      if (!paper.hasDoc) return [el('p', { className: 'empty' }, 'Reading the text of the paper…')];
      return [setupPrompt(app, 'a reading plan') ??
        el('div', { className: 'empty' }, button('Prepare reading plan', prepare, { className: 'primary' }))];
    }
    const { tldr, steps, concepts, keyrefs, done, error } = digest;
    return [
      tldr && el('p', { className: 'tldr' }, tldr),
      steps.length > 0 && [el('h3', {}, 'Reading order'), el('ol', { className: 'steps' }, steps.map(stepItem))],
      concepts.length > 0 && [el('h3', {}, 'Key concepts'), el('ul', { className: 'plain' }, concepts.map(conceptItem))],
      keyrefs.length > 0 && [el('h3', {}, 'Key references'), el('ul', { className: 'plain' }, keyrefs.map(keyReferenceItem))],
      !done && el('p', { className: 'status' }, 'Preparing your reading plan…'),
      error && errorBox(error, { retry: prepare, openSettings: app.openSettings }),
    ].flat().filter(Boolean);
  }

  const render = () => tab.replaceChildren(...content());
  subscribe(patch => {
    if (['paper', 'digest', 'notice', 'scan', 'providers'].some(key => key in patch)) render();
  });
  render();
}
