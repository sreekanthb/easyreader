// The graph view of the Plan tab: the reading steps as a path, with the concepts and references on it.
import { button, el } from '../dom.js';

/**
 * Finds the step in which the reader meets something on `page`: the one that starts closest before
 * it. What lies before all steps goes to the step that starts closest after it. Of several steps on
 * the same page the first counts. Returns -1 when a page is missing.
 */
function stepAt(page, steps) {
  if (!page) return -1;
  const pages = steps.map(step => step.page).filter(Boolean);
  const reached = pages.filter(start => start <= page);
  const start = reached.length > 0 ? Math.max(...reached) : Math.min(...pages);
  return steps.findIndex(step => step.page === start);
}

/**
 * Turns a digest, complete or not, into `{nodes, edges}`. A node is `{id, kind, item}` with an entry
 * of the digest as `item` and one of these kinds:
 * - `prereq`: a concept to know first; leads to the first step
 * - `step`: leads to the next step
 * - `concept`: comes from the step in which the reader meets it, or has no edge when that is unknown
 * - `reference`: comes from the last step
 * An edge is `{from, to}` with the ids of two nodes.
 */
export function planGraph({ steps, concepts, keyrefs }) {
  const stepId = index => `step-${index}`;
  const nodes = steps.map((item, index) => ({ id: stepId(index), kind: 'step', item }));
  const edges = steps.slice(1).map((_, index) => ({ from: stepId(index), to: stepId(index + 1) }));

  concepts.forEach((item, index) => {
    const id = `concept-${index}`;
    nodes.push({ id, kind: item.prereq ? 'prereq' : 'concept', item });
    if (item.prereq) {
      if (steps.length > 0) edges.push({ from: id, to: stepId(0) });
      return;
    }
    const step = stepAt(item.page, steps);
    if (step >= 0) edges.push({ from: stepId(step), to: id });
  });
  keyrefs.forEach((item, index) => {
    const id = `reference-${index}`;
    nodes.push({ id, kind: 'reference', item });
    if (steps.length > 0) edges.push({ from: stepId(steps.length - 1), to: id });
  });
  return { nodes, edges };
}

/** Shows the note of the box under the pointer, or else of the one with the keyboard focus. */
function showNotes(graph) {
  let open = null;
  function show(box) {
    const note = box?.nextElementSibling ?? null;
    if (note === open) return;
    if (open) open.hidden = true;
    open = note;
    if (!note) return;
    note.hidden = false;
    note.classList.remove('above');
    const { bottom } = graph.closest('.tab').getBoundingClientRect();
    note.classList.toggle('above', note.getBoundingClientRect().bottom > bottom);
  }
  function showFocused() {
    const focused = graph.querySelector(':focus-visible');
    show(focused?.closest('.box'));
  }
  // Mouse events, because a tap sends them too and leaves the note open.
  graph.addEventListener('mouseover', event => {
    const box = event.target.closest('.box');
    if (box) show(box);
    else showFocused();
  });
  graph.addEventListener('mouseleave', showFocused);
  graph.addEventListener('focusin', showFocused);
  graph.addEventListener('focusout', () => show(null));
  graph.addEventListener('keydown', event => {
    if (event.key === 'Escape') show(null);
  });
}

/**
 * Draws the plan. The lines are CSS borders of the list items, so they fit every width and theme
 * without measuring. `app` provides what the boxes do and show: `isDone(index)`,
 * `setStepDone(index, done)`, `goToPage(page)`, `openConcept(concept)`, `openReference(n)` and
 * `referenceText(n)`.
 */
export function drawPlanGraph(digest, app) {
  const { nodes, edges } = planGraph(digest);
  const ofKind = kind => nodes.filter(node => node.kind === kind);
  const steps = ofKind('step');
  const linked = new Set(edges.map(({ to }) => to));
  const unlinked = ofKind('concept').filter(({ id }) => !linked.has(id));

  const elementId = ({ id }) => `plan-${id}`;
  const noteId = (node, text) => (text ? `${elementId(node)}-note` : null);
  const withNote = (node, box, text) => el('div', { className: 'node' }, box,
    text && el('p', { className: 'node-note', id: noteId(node, text), role: 'tooltip', hidden: true }, text));

  const conceptBox = node => withNote(node,
    button(node.item.term, () => app.openConcept(node.item), {
      id: elementId(node),
      className: node.kind === 'prereq' ? 'box prereq' : 'box',
      'aria-describedby': noteId(node, node.item.gloss),
    }), node.item.gloss);
  const conceptItem = node => el('li', {}, conceptBox(node));

  function referenceItem(node) {
    const { n, why } = node.item;
    return el('li', {}, withNote(node,
      el('button', {
        type: 'button',
        id: elementId(node),
        className: 'box',
        onclick: () => app.openReference(n),
        'aria-describedby': noteId(node, why),
      }, el('span', { className: 'clamped' }, app.referenceText(n))), why));
  }

  function stepItem(node, index) {
    const { title, why, page, minutes } = node.item;
    const describedBy = noteId(node, why);
    const id = elementId(node);
    const box = el('div', { className: 'box step' },
      el('input', {
        type: 'checkbox',
        id: `${id}-done`,
        checked: app.isDone(index),
        ariaLabel: `Done: ${title}`,
        onchange: event => app.setStepDone(index, event.target.checked),
        'aria-describedby': !page && describedBy,
      }),
      page
        ? button(title, () => app.goToPage(page), { id, className: 'step-title', 'aria-describedby': describedBy })
        : el('span', { className: 'step-title' }, title),
      el('span', { className: 'muted' },
        [minutes && `${minutes} min`, page && `p.${page}`].filter(Boolean).join(' · ')));
    const met = ofKind('concept').filter(({ id: to }) =>
      edges.some(edge => edge.from === node.id && edge.to === to));
    return el('li', {},
      el('span', { className: 'number' }, String(index + 1)),
      withNote(node, box, why),
      met.length > 0 && el('ul', { className: 'branch' }, met.map(conceptItem)));
  }

  const section = (heading, tag, className, items) =>
    (items.length > 0 ? [el('h3', {}, heading), el(tag, { className }, items)] : []);
  const graph = el('div', { className: 'graph' },
    // Without a step there is nothing to connect yet.
    el('div', { className: steps.length > 0 && 'path' },
      ...section('Know first', 'ul', 'before', ofKind('prereq').map(conceptItem)),
      ...section('Reading order', 'ol', 'stops', steps.map(stepItem)),
      ...section('Key references', 'ul', 'after', ofKind('reference').map(referenceItem))),
    ...section(steps.length > 0 ? 'Other concepts' : 'Key concepts', 'ul', 'unlinked', unlinked.map(conceptItem)));
  showNotes(graph);
  return graph;
}
