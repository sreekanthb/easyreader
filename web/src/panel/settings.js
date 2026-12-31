// Provider connections and models, the provider badge, and the ChatGPT plan notice.
import { api } from '../api.js';
import { APP_NAME, INSTRUCTIONS_LIMIT } from '../config.js';
import { $, button, el } from '../dom.js';
import { state, subscribe, update } from '../state.js';
import { attempt, fillDialog, openDialog } from '../ui.js';

const USAGE_URL = 'https://chatgpt.com/settings/usage';
const NAMES = {
  chatgpt: 'ChatGPT plan', openrouter: 'OpenRouter', anthropic: 'Anthropic', compat: 'OpenAI-compatible API',
};
/** These offer hundreds of models, or unknown ones: type to search instead of a long menu. */
const FREE_CHOICE = new Set(['openrouter', 'compat']);

export function initSettings(app) {
  const setProviders = providers => update({ providers });

  /** Applies a change whose response is the new provider status. */
  const change = (method, path, body) => attempt(async () => {
    setProviders(await api(method, path, body));
    app.agent.notify('prepare');
    return true;
  });
  const disconnect = id => () => change('DELETE', `/api/providers/${id}`);

  function signIn(path) {
    // The sign-in leaves this page; the paper is opened again on return.
    if (state.paper) sessionStorage.setItem('easyreader.returnPaper', state.paper.id);
    location.assign(path);
  }

  const section = (title, ...content) => el('section', {}, el('h3', {}, title), ...content);

  function chatgptSection({ connected, email, sharing }) {
    if (!connected) {
      return section('Use your ChatGPT plan', button('Continue with ChatGPT',
        () => signIn('/auth/chatgpt/start'), { className: 'siwc', 'data-oai-siwc-button': '' }));
    }
    return section('ChatGPT',
      el('p', {}, `Connected as ${email}`),
      !sharing && el('p', {}, "ChatGPT plan use isn't enabled. ",
        button('Enable', () => signIn('/auth/chatgpt/start?reconsent=1'))),
      button('Sign out', disconnect('chatgpt')));
  }

  function openrouterSection({ connected }) {
    return section('OpenRouter', connected
      ? el('p', {}, 'Connected. ', button('Disconnect', disconnect('openrouter')))
      : button('Sign in with OpenRouter', () => signIn('/auth/openrouter/start')));
  }

  const keyInput = placeholder => el('input', {
    type: 'password', name: 'key', autocomplete: 'off', placeholder,
  });

  function form(onsubmit, ...fields) {
    return el('form', {
      onsubmit: event => {
        event.preventDefault();
        onsubmit(Object.fromEntries(new FormData(event.target)));
      },
    }, ...fields, el('button', { type: 'submit' }, 'Save'));
  }

  function anthropicSection({ connected, hint }) {
    return section('Anthropic',
      connected
        ? el('p', {}, `Key ending ${hint} `, button('Remove', disconnect('anthropic')))
        : form(({ key }) => change('PUT', '/api/providers/anthropic', { key }),
          el('label', {}, 'API key', keyInput('sk-ant-…'))),
      el('p', { className: 'muted' },
        'Claude subscriptions cannot be used by third-party apps; use an API key.'));
  }

  function compatSection({ connected, baseUrl, apiStyle, hint }) {
    const option = (value, label) => el('option', { value, selected: value === apiStyle }, label);
    return section('OpenAI-compatible API',
      form(({ key, ...fields }) => change('PUT', '/api/providers/compat',
        // An empty field keeps the saved key.
        { ...fields, ...((key || !connected) && { key }) }),
      el('label', {}, 'Base URL', el('input', { type: 'url', name: 'baseUrl', value: baseUrl, required: true })),
      el('label', {}, 'API style', el('select', { name: 'apiStyle' },
        option('responses', 'Responses'), option('chat', 'Chat Completions'))),
      el('label', {}, 'API key', keyInput(hint ? `Key ending ${hint}` : 'Not needed for local servers'))),
      connected && button('Remove', disconnect('compat')),
      el('p', { className: 'muted' },
        'Choose Chat Completions for local or third-party servers; web search then is unavailable.'));
  }

  function activeSection(providers) {
    const connected = Object.keys(NAMES).filter(id => providers[id].connected);
    if (connected.length === 0) return null;
    return section('Active provider', connected.map(id => el('label', { className: 'choice' },
      el('input', {
        type: 'radio', name: 'provider', value: id, checked: id === providers.active,
        onchange: () => change('PUT', '/api/settings', { provider: id }),
      }), NAMES[id])));
  }

  /** Set while a field saves itself: drawing the dialog again would take the focus from it. */
  let isSavingInPlace = false;

  async function saveInPlace(settings, status) {
    status.textContent = 'Saving…';
    isSavingInPlace = true;
    const saved = await change('PUT', '/api/settings', settings);
    isSavingInPlace = false;
    status.textContent = saved ? 'Saved.' : 'Not saved.';
  }

  /** A choice is saved at once, but only complete: with half of it the agent could not start. */
  async function saveModels(active, picked, status) {
    if (!picked.quick || !picked.deep) {
      status.textContent = 'Choose a model for both to start.';
      return;
    }
    await saveInPlace({ models: { [active]: picked } }, status);
  }

  function instructionsSection({ active, instructions }) {
    if (!active) return null;
    const status = el('p', { className: 'muted', role: 'status' });
    const field = el('textarea', {
      rows: 3, maxLength: INSTRUCTIONS_LIMIT, value: instructions,
      placeholder: 'For example: explain as to a beginner, with everyday examples. Answer in Hindi.',
    });
    return section('Your instructions', el('form', {
      onsubmit: event => event.preventDefault(),
      onchange: () => saveInPlace({ instructions: field.value }, status),
    },
    el('label', {}, 'How should the agent answer you?', field),
    el('p', { className: 'muted' },
      'Added to its instructions for new answers and reading plans. For a saved answer, choose Regenerate.'),
    status));
  }

  function modelPicker(name, label, models, chosen, free) {
    if (free) {
      const list = `models-${name}`;
      return el('label', {}, label,
        el('input', { name, list, value: chosen ?? '', autocomplete: 'off' }),
        el('datalist', { id: list }, models.map(m => el('option', { value: m.id }, m.name))));
    }
    // Without the first entry the menu would show a model that nobody has chosen.
    const isListed = models.some(m => m.id === chosen);
    return el('label', {}, label, el('select', { name },
      !isListed && el('option', { value: chosen ?? '', selected: true, disabled: true, hidden: true },
        chosen ? `${chosen} (no longer offered)` : 'Choose a model…'),
      models.map(m => el('option', { value: m.id, selected: m.id === chosen }, m.name))));
  }

  function modelsSection({ active, models }) {
    if (!active) return null;
    const box = section('Models', el('p', { className: 'status' }, 'Loading models…'));
    api('GET', `/api/providers/${active}/models`).then(({ models: available }) => {
      const free = FREE_CHOICE.has(active);
      const chosen = models[active];
      const pickers = {
        quick: modelPicker('quick', 'Quick answers', available, chosen?.quick, free),
        deep: modelPicker('deep', 'Deep work', available, chosen?.deep, free),
      };
      const status = el('p', { className: 'muted', role: 'status' });
      const valueOf = picker => picker.querySelector('select, input').value.trim();
      const save = () =>
        saveModels(active, { quick: valueOf(pickers.quick), deep: valueOf(pickers.deep) }, status);
      box.lastChild.replaceWith(el('form', {
        onsubmit: event => event.preventDefault(),
        onchange: save,
        // Picking a suggestion only counts as a change once the field is left.
        oninput: event => event.inputType === 'insertReplacementText' && save(),
      },
        pickers.quick, pickers.deep, status,
        el('p', { className: 'muted' },
          'Quick answers explains selections and references, answers your questions, and reads scanned pages. Deep work plans the reading, finds authors and draws diagrams.')));
    }, error => box.lastChild.replaceWith(el('p', { className: 'error' }, error.message)));
    return box;
  }

  function render() {
    const { providers } = state;
    fillDialog('dlg-settings', 'Settings', [
      activeSection(providers),
      modelsSection(providers),
      instructionsSection(providers),
      chatgptSection(providers.chatgpt),
      openrouterSection(providers.openrouter),
      anthropicSection(providers.anthropic),
      compatSection(providers.compat),
    ].filter(Boolean));
  }

  function renderBadge({ active, compat }) {
    const badge = $('provider-badge');
    const content = {
      chatgpt: () => ['Using ChatGPT plan ',
        el('a', { href: USAGE_URL, target: '_blank', rel: 'noopener noreferrer' }, 'Manage usage')],
      openrouter: () => ['OpenRouter'],
      anthropic: () => ['Anthropic API key'],
      compat: () => [new URL(compat.baseUrl).host],
    }[active]?.() ?? [];
    badge.replaceChildren(...content);
    badge.hidden = content.length === 0;
  }

  function showWelcome() {
    fillDialog('dlg-welcome', "You're using your ChatGPT plan",
      el('p', {}, `Eligible AI requests in ${APP_NAME} use your ChatGPT plan. When you open a paper, the agent prepares a reading plan and an author overview automatically; the pages of a scan are read first, with one request each. You can review and limit usage in ChatGPT settings.`),
      button('Got it', async () => {
        $('dlg-welcome').close();
        await attempt(async () =>
          setProviders(await api('PUT', '/api/settings', { ui: { chatgptWelcomed: true } })));
      }, { className: 'primary' }));
    openDialog('dlg-welcome');
  }

  function open() {
    if (!state.providers) throw new Error('The background server is not running.');
    render();
    openDialog('dlg-settings');
  }

  subscribe(patch => {
    if (!patch.providers) return;
    renderBadge(patch.providers);
    if ($('dlg-settings').open && !isSavingInPlace) render();
    const { connected, sharing, welcomed } = patch.providers.chatgpt;
    // Deferred so that it ends up above Settings, which a sign-in opens right after this.
    if (connected && sharing && !welcomed) queueMicrotask(showWelcome);
  });
  $('btn-settings').addEventListener('click', () => attempt(open));
  return { open };
}
