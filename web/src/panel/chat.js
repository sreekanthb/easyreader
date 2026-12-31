// The box under the Explore thread for questions about the whole paper.
import { $, button, el } from '../dom.js';
import { state, subscribe } from '../state.js';

const MAX_CHARS = 4000;

export function initChat(app) {
  const form = $('chat');
  /** Suggestions are for a reader who has not asked anything about this paper yet. */
  let hasAsked = false;

  function ask(question) {
    hasAsked = true;
    showSuggestions();
    app.explore.ask(question);
  }

  function send() {
    const question = input.value.trim();
    if (!question) return;
    input.value = '';
    ask(question);
  }

  const input = el('textarea', {
    rows: 1,
    maxLength: MAX_CHARS,
    ariaLabel: 'Ask about this paper',
    onkeydown(event) {
      // Enter may also end the input of a character, as in Japanese.
      if (event.key !== 'Enter' || event.shiftKey || event.isComposing) return;
      event.preventDefault();
      send();
    },
  });
  const submit = el('button', { type: 'submit', className: 'primary' }, 'Ask');
  const suggestions = el('div', { className: 'chips' });
  form.addEventListener('submit', event => {
    event.preventDefault();
    send();
  });
  form.append(suggestions, el('div', { className: 'chat-line' }, input, submit));

  function showSuggestions() {
    const { paper, digest } = state;
    const questions = hasAsked || !paper?.hasDoc ? [] : [
      digest?.done && digest.concepts.some(concept => concept.prereq) && 'Explain all the “know first” concepts',
      'What are the main results?',
      'Show the key method as code',
    ].filter(Boolean);
    suggestions.replaceChildren(...questions.map(question =>
      button(question, () => ask(question), { className: 'chip question' })));
    suggestions.hidden = questions.length === 0;
  }

  subscribe(patch => {
    if (patch.opening) input.value = '';
    if ('cards' in patch) hasAsked = state.cards.some(card => card.kind === 'chat');
    if (!['paper', 'cards', 'digest'].some(key => key in patch)) return;
    const { paper } = state;
    form.hidden = !paper;
    input.disabled = !paper?.hasDoc;
    submit.disabled = input.disabled;
    input.placeholder = paper?.hasDoc ? 'Ask about this paper…' : 'You can ask once the text has been read.';
    showSuggestions();
  });
}
