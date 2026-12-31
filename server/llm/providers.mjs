// The four ways to reach a model: endpoints, authentication, search tool, models, connection state.
import * as chatgpt from '../auth/chatgpt.mjs';
import {
  AuthError, markConnected, markDisconnected, readSecrets, updateSecrets,
} from '../auth/secrets.mjs';
import { HttpError, readText } from '../http.mjs';
import * as anthropicWire from './anthropic.mjs';
import * as chatWire from './chat.mjs';
import * as responsesWire from './responses.mjs';

export const PROVIDERS = ['chatgpt', 'openrouter', 'anthropic', 'compat'];

const COMPAT_DEFAULTS = {
  baseUrl: 'https://api.openai.com/v1', apiStyle: 'responses', configured: false,
};
const compatSettings = ctx => ctx.store.getSetting('compat', COMPAT_DEFAULTS);
const bearer = key => (key ? { Authorization: `Bearer ${key}` } : {});

/**
 * Each adapter gives `{wire, url, modelsUrl, headers(force), searchTool(model), toModels(body)}`.
 * `searchTool` is null when the provider or model cannot search the web.
 */
const ADAPTERS = {
  chatgpt: ctx => ({
    wire: responsesWire,
    url: `${ctx.upstream.openaiApi}/responses`,
    modelsUrl: `${ctx.upstream.openaiApi}/models`,
    headers: async force => bearer(await chatgpt.accessToken(ctx, { force })),
    searchTool: () => ({ type: 'web_search' }),
    toModels: body => body.models
      .filter(m => m.visibility === 'list')
      .map(m => ({ id: m.slug, name: m.display_name })),
  }),

  openrouter: ctx => ({
    wire: responsesWire,
    url: `${ctx.upstream.openrouter}/api/v1/responses`,
    modelsUrl: `${ctx.upstream.openrouter}/api/v1/models`,
    headers: () => bearer(readSecrets(ctx.home).openrouter?.key),
    searchTool: () => ({ type: 'openrouter:web_search', parameters: { max_uses: 3 } }),
    toModels: body => body.data.map(m => ({ id: m.id, name: m.name })),
  }),

  anthropic: ctx => ({
    wire: anthropicWire,
    url: `${ctx.upstream.anthropic}/v1/messages`,
    modelsUrl: `${ctx.upstream.anthropic}/v1/models?limit=1000`,
    headers: () => ({
      'x-api-key': readSecrets(ctx.home).anthropic?.key ?? '',
      'anthropic-version': '2026-10-21',
    }),
    searchTool: model => (ctx.store.getSetting('modelCaps', {}).anthropic?.[model]?.webSearch
      ? { type: 'web_search_20250305', name: 'web_search', max_uses: 3 }
      : null),
    toModels: body => {
      const caps = Object.fromEntries(body.data.map(m =>
        [m.id, { webSearch: m.capabilities?.server_tools?.web_search?.supported === true }]));
      ctx.store.setSetting('modelCaps', { anthropic: caps });
      return body.data.map(m => ({ id: m.id, name: m.display_name }));
    },
  }),

  compat: ctx => {
    const { baseUrl, apiStyle } = compatSettings(ctx);
    const chat = apiStyle === 'chat';
    return {
      wire: chat ? chatWire : responsesWire,
      url: `${baseUrl}/${chat ? 'chat/completions' : 'responses'}`,
      modelsUrl: `${baseUrl}/models`,
      headers: () => bearer(readSecrets(ctx.home).compat?.key),
      searchTool: () => (chat ? null : { type: 'web_search' }),
      toModels: body => (body.data ?? body.models ?? []).map(m => {
        const id = m.id ?? m.slug;
        return { id, name: id };
      }),
    };
  },
};

export const adapterFor = (ctx, provider) => ADAPTERS[provider](ctx);

/** Reads a failed provider response into `{code, message, status, requestId}`. */
export async function readFailure(response) {
  const text = await readText(response, 64_000);
  let body = null;
  try {
    body = JSON.parse(text);
  } catch { /* not JSON: the text itself is the message */ }
  const error = body?.error;
  return {
    code: String(error?.code ?? error?.type ?? `http_${response.status}`),
    message: error?.message ?? (typeof error === 'string' ? error : null) ??
      body?.detail ?? body?.message ??
      (text.trim().slice(0, 300) || `The provider answered with HTTP ${response.status}.`),
    status: response.status,
    requestId: response.headers.get('x-request-id') ?? response.headers.get('request-id'),
  };
}

export function isConnected(ctx, provider) {
  switch (provider) {
    case 'chatgpt': return chatgpt.status(ctx).connected;
    case 'openrouter':
    case 'anthropic': return Boolean(readSecrets(ctx.home)[provider]?.key);
    case 'compat': return compatSettings(ctx).configured;
    default: return false;
  }
}

export function status(ctx) {
  const secrets = readSecrets(ctx.home);
  const { baseUrl, apiStyle, configured } = compatSettings(ctx);
  const hint = provider => secrets[provider]?.key?.slice(-4) ?? '';
  return {
    active: ctx.store.getSetting('provider', null),
    chatgpt: {
      ...chatgpt.status(ctx),
      welcomed: ctx.store.getSetting('ui', { chatgptWelcomed: false }).chatgptWelcomed,
    },
    openrouter: { connected: Boolean(secrets.openrouter?.key) },
    anthropic: { connected: Boolean(secrets.anthropic?.key), hint: hint('anthropic') },
    compat: { connected: configured, baseUrl, apiStyle, hint: hint('compat') },
    models: ctx.store.getSetting('models', {}),
    instructions: ctx.store.getSetting('instructions', ''),
  };
}

export async function listModels(ctx, provider) {
  if (!isConnected(ctx, provider)) {
    throw new HttpError(400, 'bad_request', 'This provider is not connected.');
  }
  const adapter = adapterFor(ctx, provider);
  let response;
  let body;
  try {
    response = await fetch(adapter.modelsUrl, {
      headers: { Accept: 'application/json', ...await adapter.headers(false) },
      redirect: 'error',
      signal: AbortSignal.timeout(20_000),
    });
    if (response.ok) body = JSON.parse(await readText(response, 10_000_000));
  } catch (error) {
    throw new HttpError(502, 'upstream_error', error instanceof AuthError
      ? error.message
      : `Could not load the models from ${new URL(adapter.modelsUrl).host}.`);
  }
  if (!response.ok) {
    throw new HttpError(502, 'upstream_error', (await readFailure(response)).message);
  }
  return adapter.toModels(body);
}

export function connectAnthropic(ctx, key) {
  updateSecrets(ctx.home, secrets => { secrets.anthropic = { key }; });
  markConnected(ctx, 'anthropic');
}

/** Without a `key` the saved one is kept, but never carried over to another base URL. */
export function connectCompat(ctx, { baseUrl, apiStyle, key }) {
  const sameServer = compatSettings(ctx).baseUrl === baseUrl;
  const used = key ?? (sameServer ? readSecrets(ctx.home).compat?.key : undefined) ?? '';
  const { protocol, hostname } = new URL(baseUrl);
  if (used && protocol === 'http:' && !['localhost', '127.0.0.1', '[::1]'].includes(hostname)) {
    throw new HttpError(400, 'bad_request',
      'Use https: over http, anyone on the network could read the API key.');
  }
  updateSecrets(ctx.home, secrets => { secrets.compat = { key: used }; });
  ctx.store.setSetting('compat', { baseUrl, apiStyle, configured: true });
  markConnected(ctx, 'compat');
}

export async function disconnect(ctx, provider) {
  if (provider === 'chatgpt') {
    await chatgpt.signOut(ctx);
    return;
  }
  updateSecrets(ctx.home, secrets => { delete secrets[provider]; });
  if (provider === 'compat') {
    ctx.store.setSetting('compat', { ...compatSettings(ctx), configured: false });
  }
  markDisconnected(ctx, provider);
}
