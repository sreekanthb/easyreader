// The line under the tabs: which paper the panel belongs to, and what is going on with it.
import { $ } from '../dom.js';
import { missingSetup } from '../providers.js';
import { state, subscribe } from '../state.js';
import { scrollTabsToTop } from '../ui.js';

/** What a tab shows while another paper is being opened. */
export const openingText = ({ name }) => (name ? `Opening “${name}”…` : 'Opening paper…');

const tabs = (plan, authors, references) => ({ plan, authors, references });
const ALL = tabs(true, true, true);
const NONE = tabs(false, false, false);

const SETUP_TEXT = { provider: 'No AI provider connected', models: 'No AI models chosen' };

/** The status of a scan, whose pages are pictures until a model has read them. */
function scanStatus({ total, missing, running, error }, setup) {
  if (running) {
    return { text: `Reading scan: ${total - missing.length} of ${total} pages`, busy: true, tabs: ALL };
  }
  const waiting = `Scan with ${missing.length} unread ${missing.length === 1 ? 'page' : 'pages'}`;
  return {
    text: error ? 'Reading the scan failed' : SETUP_TEXT[setup] ?? waiting, busy: false, tabs: NONE,
  };
}

/** The status of a paper whose text is known. */
function agentStatus({ digest, authors, providers }, setup) {
  const plan = Boolean(digest && !digest.done);
  const lookup = authors.some(author => author.status === 'pending');
  if (plan || lookup) {
    const text = !lookup ? 'Preparing the reading plan…'
      : !plan ? 'Looking up the authors…' : 'Preparing plan and authors…';
    return { text, busy: true, tabs: tabs(plan, lookup, false) };
  }
  const planFailed = Boolean(digest?.error);
  const lookupFailed = authors.some(author => author.error);
  let text = 'Ready';
  if (planFailed && lookupFailed) text = 'Plan and author lookup failed';
  else if (planFailed) text = 'The reading plan failed';
  else if (lookupFailed) text = 'The author lookup failed';
  // The providers are loaded after the page, so until then nothing is known to be missing.
  else if (providers && setup) text = SETUP_TEXT[setup];
  else if (!digest) text = 'No reading plan yet';
  return { text, busy: false, tabs: NONE };
}

/**
 * Derives from the app state what the panel is about: `{name, text, busy, tabs}`, or null when no
 * paper is open. `tabs` tells for `plan`, `authors` and `references` whether content is on its way.
 */
export function panelStatus({ opening, paper, notice, scan, ...agent }) {
  if (opening) {
    const { name } = opening;
    return { name, text: name ? 'Opening…' : openingText(opening), busy: true, tabs: ALL };
  }
  if (!paper) return null;
  const name = paper.title || paper.name;
  const setup = missingSetup(agent.providers);
  if (notice === 'no_text') return { name, ...scanStatus(scan, setup) };
  if (!paper.hasDoc) return { name, text: 'Reading the text…', busy: true, tabs: ALL };
  return { name, ...agentStatus(agent, setup) };
}

/** Changes only what differs, so that screen readers announce each status once. */
function setText(node, text) {
  if (node.textContent !== text) node.textContent = text;
}

export function initStatus() {
  const line = $('panel-status');
  const spinner = line.querySelector('.spinner');
  const paperName = line.querySelector('.paper-name');
  const activity = line.querySelector('.activity');

  function render() {
    const status = panelStatus(state);
    line.hidden = !status;
    for (const tab of ['plan', 'authors', 'references']) {
      document.querySelector(`#tabs [data-tab="${tab}"] .spinner`).hidden = !status?.tabs[tab];
    }
    if (!status) return;
    spinner.hidden = !status.busy;
    setText(paperName, status.name);
    paperName.title = status.name;
    setText(activity, status.text);
  }

  subscribe(patch => {
    render();
    if (patch.opening) scrollTabsToTop();
  });
  render();
}
