// The Plan tab: summary, reading steps, key concepts and key references.
import { api } from '../api.js';
import { $, button, el } from '../dom.js';
import { missingSetup } from '../providers.js';
import { state, subscribe } from '../state.js';
import { attempt, loading } from '../ui.js';
import { errorBox } from './card.js';
import { drawPlanGraph } from './plan-graph.js';
import { openingText } from './status.js';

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

/** The switch between the two views of the plan; calls `onchange(view)`. */
function viewSwitch(view, onchange) {
  const option = (value, label) => el('label', {},
    el('input', { type: 'radio', name: 'plan-view', checked: value === view, onchange: () => onchange(value) }),
    label);
  return el('div', { className: 'view-switch', role: 'radiogroup', ariaLabel: 'View of the plan' },
    option('graph', 'Graph'), option('list', 'List'));
}

/** Like `replaceChildren`, but leaves nodes that stay in place, so they keep focus and animation. */
function updateChildren(parent, nodes) {
  for (const child of [...parent.childNodes]) if (!nodes.includes(child)) child.remove();
  nodes.forEach((node, i) => {
    if (parent.childNodes[i] !== node) parent.insertBefore(node, parent.childNodes[i] ?? null);
  });
}

export function initPlan(app) {
  const tab = $('tab-plan');
  let view = localStorage.getItem('easyreader.planView') === 'list' ? 'list' : 'graph';
  const switcher = viewSwitch(view, chosen => {
    view = chosen;
    localStorage.setItem('easyreader.planView', view);
    render();
  });
  const progress = loading('Preparing your reading plan…');

  const isDone = index => state.paper.progress.doneSteps.includes(index);

  function setStepDone(index, done) {
    const doneSteps = new Set(state.paper.progress.doneSteps);
    if (done) doneSteps.add(index);
    else doneSteps.delete(index);
    // Only the checkbox shows this, and it is already up to date.
    state.paper.progress = { doneSteps: [...doneSteps] };
    attempt(() => api('PATCH', `/api/papers/${state.paper.id}`, { progress: state.paper.progress }));
  }

  function openConcept({ term, page }) {
    if (page) app.goToPage(page);
    app.explore.start('card.open', { paperId: state.paper.id, kind: 'explain', subject: term, page });
  }

  const openReference = n =>
    app.explore.start('card.open', { paperId: state.paper.id, kind: 'reference', n });

  function referenceText(n) {
    const { label, raw } = state.paper.references.find(r => r.n === n);
    return `${label ?? n} ${raw}`;
  }

  // The ids are the same in both views; `render` finds the focused element by them.
  const pageButton = (label, page, id) => page &&
    button(label ? `${label} · p.${page}` : `p.${page}`, () => app.goToPage(page), { id, className: 'link' });

  const stepItem = (step, index) => el('li', {},
    el('label', {},
      el('input', {
        type: 'checkbox',
        id: `plan-step-${index}-done`,
        checked: isDone(index),
        onchange: event => setStepDone(index, event.target.checked),
      }),
      el('strong', {}, step.title),
      step.minutes && el('span', { className: 'muted' }, ` ${step.minutes} min`)),
    el('p', {}, step.why),
    pageButton(step.section, step.page, `plan-step-${index}`));

  const conceptItem = (concept, index) => el('li', {},
    button(concept.term, () => openConcept(concept), { id: `plan-concept-${index}`, className: 'link term' }),
    concept.prereq && el('span', { className: 'tag' }, 'know first'),
    el('p', {}, concept.gloss));

  const keyReferenceItem = ({ n, why }, index) => el('li', {},
    button(referenceText(n), () => openReference(n), { id: `plan-reference-${index}`, className: 'link reference' }),
    el('p', {}, why));

  const planList = ({ steps, concepts, keyrefs }) => [
    steps.length > 0 && [el('h3', {}, 'Reading order'), el('ol', { className: 'steps' }, steps.map(stepItem))],
    concepts.length > 0 && [el('h3', {}, 'Key concepts'), el('ul', { className: 'plain' }, concepts.map(conceptItem))],
    keyrefs.length > 0 && [el('h3', {}, 'Key references'),
      el('ul', { className: 'plain' }, keyrefs.map(keyReferenceItem))],
  ].flat();

  const planView = digest => (view === 'list' ? planList(digest) : drawPlanGraph(digest,
    { isDone, setStepDone, goToPage: app.goToPage, openConcept, openReference, referenceText }));

  const prepare = () => attempt(() => app.agent.call('digest', { paperId: state.paper.id }));

  function content() {
    const { opening, paper, digest, notice } = state;
    if (opening) return [loading(openingText(opening))];
    if (!paper) return [el('p', { className: 'empty' }, 'Open a paper to get a reading plan.')];
    if (notice === 'no_text') return [scanNotice(app)];
    if (!digest) {
      if (!paper.hasDoc) return [loading('Reading the text of the paper…')];
      return [setupPrompt(app, 'a reading plan') ??
        el('div', { className: 'empty' }, button('Prepare reading plan', prepare, { className: 'primary' }))];
    }
    const { tldr, steps, concepts, keyrefs, done, error } = digest;
    const hasItems = steps.length + concepts.length + keyrefs.length > 0;
    return [
      (tldr || hasItems) && switcher,
      tldr && el('p', { className: 'tldr' }, tldr),
      hasItems && planView(digest),
      !done && progress,
      error && errorBox(error, { retry: prepare, openSettings: app.openSettings }),
    ].flat().filter(Boolean);
  }

  function render() {
    // A plan is drawn again for every part of it that arrives; the keyboard focus must survive that.
    const { id } = tab.contains(document.activeElement) ? document.activeElement : {};
    updateChildren(tab, content());
    if (id) $(id)?.focus({ preventScroll: true });
  }
  subscribe(patch => {
    if (['opening', 'paper', 'digest', 'notice', 'scan', 'providers'].some(key => key in patch)) render();
  });
  render();
}
