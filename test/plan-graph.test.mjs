import test from 'node:test';
import assert from 'node:assert/strict';
import { planGraph } from '../web/src/panel/plan-graph.js';

const step = page => ({ title: 'Step', why: '', section: '', page, minutes: null });
const concept = (page, prereq = false) => ({ term: 'term', gloss: '', prereq, page });
const plan = (stepPages, concepts = [], references = 0) => ({
  steps: stepPages.map(step),
  concepts,
  keyrefs: Array.from({ length: references }, (_, i) => ({ n: i + 1, why: '' })),
});
const edgesOf = digest => planGraph(digest).edges.map(({ from, to }) => `${from} > ${to}`).sort();
/** The number of the step each concept hangs on, or null. */
const stepsMet = digest => {
  const { edges } = planGraph(digest);
  return digest.concepts.map((_, i) => edges.find(({ to }) => to === `concept-${i}`)?.from ?? null);
};

test('a plan becomes a path with concepts on its steps and references at its end', () => {
  const digest = plan([1, 3, 6], [concept(1), concept(2), concept(3), concept(9)], 2);
  const { nodes } = planGraph(digest);
  assert.deepEqual(nodes.map(node => node.kind), [
    'step', 'step', 'step', 'concept', 'concept', 'concept', 'concept', 'reference', 'reference',
  ]);
  assert.equal(new Set(nodes.map(node => node.id)).size, nodes.length);
  assert.equal(nodes[4].item, digest.concepts[1]);
  assert.deepEqual(edgesOf(digest), [
    'step-0 > concept-0', 'step-0 > concept-1', 'step-0 > step-1',
    'step-1 > concept-2', 'step-1 > step-2',
    'step-2 > concept-3', 'step-2 > reference-0', 'step-2 > reference-1',
  ]);
});

test('prerequisites lead to the first step, whatever their page', () => {
  const digest = plan([1, 3], [concept(3, true), concept(null, true)]);
  assert.deepEqual(planGraph(digest).nodes.slice(2).map(node => node.kind), ['prereq', 'prereq']);
  assert.deepEqual(edgesOf(digest), ['concept-0 > step-0', 'concept-1 > step-0', 'step-0 > step-1']);
});

test('a concept before all steps belongs to the step that starts closest to it', () => {
  assert.deepEqual(stepsMet(plan([3, 5], [concept(1)])), ['step-0']);
  assert.deepEqual(stepsMet(plan([5, 3], [concept(1)])), ['step-1']);
});

test('steps out of page order keep their order, and concepts go by the page', () => {
  const digest = plan([1, 8, 4, 8], [concept(5), concept(9), concept(2)]);
  assert.deepEqual(stepsMet(digest), ['step-2', 'step-1', 'step-0']);
  assert.deepEqual(edgesOf(digest).filter(edge => !edge.includes('concept')),
    ['step-0 > step-1', 'step-1 > step-2', 'step-2 > step-3']);
});

test('without a page a concept stays unconnected and a step meets none', () => {
  assert.deepEqual(stepsMet(plan([1, null, 3], [concept(null), concept(2)])), [null, 'step-0']);
  assert.deepEqual(stepsMet(plan([null, null], [concept(2)])), [null]);
});

test('a plan without steps has nodes but no connections', () => {
  const { nodes, edges } = planGraph(plan([], [concept(1), concept(1, true)], 1));
  assert.deepEqual(nodes.map(node => node.kind), ['concept', 'prereq', 'reference']);
  assert.deepEqual(edges, []);
});

test('an empty plan is an empty graph', () => {
  assert.deepEqual(planGraph(plan([])), { nodes: [], edges: [] });
});
