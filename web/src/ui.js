import { $, button, el } from './dom.js';

const PANEL_MIN = 320;
const PANEL_MAX = 720;
const PANEL_DEFAULT = 420;

// ---- Tabs ----

const tabButtons = () => [...document.querySelectorAll('#tabs [data-tab]')];

export function showTab(name) {
  for (const tab of tabButtons()) {
    const selected = tab.dataset.tab === name;
    tab.setAttribute('aria-selected', String(selected));
    tab.tabIndex = selected ? 0 : -1;
    $(`tab-${tab.dataset.tab}`).hidden = !selected;
  }
  localStorage.setItem('easyreader.tab', name);
}

export function initTabs() {
  const tabs = tabButtons();
  for (const tab of tabs) tab.addEventListener('click', () => showTab(tab.dataset.tab));
  $('tabs').addEventListener('keydown', event => {
    const step = { ArrowLeft: -1, ArrowRight: 1 }[event.key];
    const index = tabs.indexOf(event.target);
    if (!step || index < 0) return;
    const next = tabs[(index + step + tabs.length) % tabs.length];
    showTab(next.dataset.tab);
    next.focus();
  });
  const saved = localStorage.getItem('easyreader.tab');
  showTab(tabs.some(tab => tab.dataset.tab === saved) ? saved : 'explore');
}

/** For new content: no tab stays where the reader had scrolled to in the old one. */
export function scrollTabsToTop() {
  for (const tab of tabButtons()) {
    const content = $(`tab-${tab.dataset.tab}`);
    const { hidden } = content;
    // A hidden element ignores this and gets its old position back when it is shown.
    content.hidden = false;
    content.scrollTop = 0;
    content.hidden = hidden;
  }
}

// ---- Splitter ----

export function initSplitter() {
  const splitter = $('splitter');
  let width = PANEL_DEFAULT;
  const resize = wanted => {
    width = Math.min(PANEL_MAX, Math.max(PANEL_MIN, Math.round(wanted) || PANEL_DEFAULT));
    $('split').style.setProperty('--panel-w', `${width}px`);
    splitter.setAttribute('aria-valuenow', String(width));
  };
  const save = () => localStorage.setItem('easyreader.panelW', String(width));

  resize(Number(localStorage.getItem('easyreader.panelW')));
  splitter.addEventListener('pointerdown', event => {
    event.preventDefault();
    splitter.setPointerCapture(event.pointerId);
  });
  splitter.addEventListener('pointermove', event => {
    if (!splitter.hasPointerCapture(event.pointerId)) return;
    resize($('split').getBoundingClientRect().right - event.clientX);
  });
  splitter.addEventListener('lostpointercapture', save);
  splitter.addEventListener('keydown', event => {
    const step = { ArrowLeft: 24, ArrowRight: -24 }[event.key];
    if (!step) return;
    event.preventDefault();
    resize(width + step);
    save();
  });
}

// ---- Messages and dialogs ----

/** A spinner with a line of text, for content that is on its way. */
export const loading = text => el('p', { className: 'loading', role: 'status' },
  el('span', { className: 'spinner', ariaHidden: 'true' }), text);

let toastTimer = 0;
export function toast(message) {
  const box = $('toast');
  box.textContent = message;
  // Shown again so that it lies above a dialog opened since.
  box.hidePopover();
  box.showPopover();
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => box.hidePopover(), 6000);
}

/** Replaces the content of a dialog, under a title and a close button. */
export function fillDialog(id, title, ...content) {
  const dialog = $(id);
  dialog.replaceChildren(
    el('header', {}, el('h2', {}, title), button('Close', () => dialog.close())),
    ...content.flat());
}

export function openDialog(id) {
  if (!$(id).open) $(id).showModal();
}

/** Runs an action started by a click; failures are shown, not lost. */
export async function attempt(action) {
  try {
    return await action();
  } catch (error) {
    toast(error.message);
    return undefined;
  }
}
