// The Explore tab: the thread of answers, newest last.
import { $, el } from '../dom.js';
import { state, subscribe } from '../state.js';
import { loading, showTab, toast } from '../ui.js';
import { CardView } from './card.js';
import { scanNotice } from './plan.js';
import { openingText } from './status.js';

const EMPTY = 'Select text in the paper to get an explanation, or ask a question below.';

/**
 * Returns `{start(type, payload), ask(question)}`; `app` provides agent, goToPage, openStored,
 * openSettings.
 */
export function initExplore(app) {
  const thread = $('tab-explore');
  const views = new Map();
  /** Changes with the paper, so that late events of the previous paper are dropped. */
  let epoch = 0;

  const empty = el('div');
  function emptyContent() {
    if (state.opening) return loading(openingText(state.opening));
    if (state.notice === 'no_text') return scanNotice(app);
    return el('p', { className: 'empty' }, EMPTY);
  }
  function showEmpty() {
    empty.replaceChildren(emptyContent());
    empty.hidden = views.size > 0;
  }

  function addView(info) {
    const act = (action, question) =>
      start('action', { paperId: state.paper.id, cardKey: info.key, action, question });
    const view = new CardView(info, {
      goToPage: app.goToPage,
      openStored: app.openStored,
      openSettings: app.openSettings,
      stop() {
        view.run.cancel();
        view.stopped();
      },
      retry: () => start(view.origin.type, view.origin.payload),
      regenerate: () => act('regenerate'),
      act,
      ask,
      alsoIn: () => state.authors.find(author => author.key === info.key)?.alsoIn ?? [],
    });
    views.set(info.key, view);
    thread.append(view.root);
    showEmpty();
    return view;
  }

  function reveal({ root }) {
    root.scrollIntoView({ block: 'start', behavior: 'smooth' });
    root.classList.remove('flash');
    void root.offsetWidth; // restarts the highlight animation
    root.classList.add('flash');
  }

  /** Starts an agent run and shows its answer as a card. */
  function start(type, payload) {
    const startedIn = epoch;
    let view = null;
    let attached = false;
    showTab('explore');

    const run = app.agent.run(type, payload, event => {
      if (startedIn !== epoch) return;
      if (event.type === 'card') {
        view = views.get(event.card.key) ?? addView(event.card);
        // A card that is being written belongs to the run that started it.
        attached = view.state !== 'streaming';
        if (attached) {
          view.run = run;
          view.origin = { type, payload };
          if (view.state !== 'finished') view.begin();
        }
        reveal(view);
      } else if (!view) {
        toast(event.message);
      } else if (attached) {
        // A finished card stays as it is until something new arrives for it.
        if (view.state === 'finished' && event.type !== 'cached') view.begin();
        view.apply(event);
      }
    });
    run.done.catch(error => toast(error.message));
  }

  /** Asks about the whole paper. */
  function ask(question) {
    start('chat', { paperId: state.paper.id, question, turn: crypto.randomUUID() });
  }

  subscribe(patch => {
    if ('cards' in patch) {
      epoch++;
      for (const view of views.values()) {
        if (view.state === 'streaming') view.run.cancel();
      }
      views.clear();
      thread.replaceChildren(empty);
      for (const card of state.cards) addView(card).finish(card);
    }
    if (['opening', 'cards', 'notice', 'scan', 'providers'].some(key => key in patch)) showEmpty();
  });

  showEmpty();
  thread.append(empty);
  return { start, ask };
}
