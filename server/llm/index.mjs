import { AuthError } from '../auth/secrets.mjs';
import { adapterFor, readFailure } from './providers.mjs';
import { INTERRUPTED } from './sse.mjs';

function actionFor(provider, status, code) {
  if (provider === 'chatgpt') {
    if (code === 'subscription_sharing_usage_limit_exceeded') return 'manage_usage';
    const signedOut = status === 401 || code === 'sign_in_required' ||
      code === 'subscription_sharing_invalid_user';
    return signedOut ? 'sign_in' : null;
  }
  return status === 401 || status === 402 || status === 403 ? 'settings' : null;
}

/** Codes and messages may be the endpoint's own words, and codes are written to the terminal. */
const failure = (provider, { code, message, status = null, requestId = null, action }) => ({
  type: 'error',
  code: /^[\w.-]{1,100}$/.test(code) ? code : 'failed',
  message: String(message).slice(0, 500),
  status,
  requestId,
  action: action ?? actionFor(provider, status, code),
});

/** fetch() reports network trouble, before or during a response, as a TypeError with a cause. */
const isNetworkError = error => error instanceof TypeError && error.cause !== undefined;

async function* run(ctx, provider, model, request, signal) {
  const adapter = adapterFor(ctx, provider);
  const desc = { model, searchTool: adapter.searchTool(model) };
  let useSearch = request.webSearch && desc.searchTool !== null;
  let started = false;

  const send = async (force = false) => fetch(adapter.url, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Accept: 'text/event-stream',
      ...await adapter.headers(force),
    },
    body: JSON.stringify(adapter.wire.buildBody(desc, request, useSearch)),
    redirect: 'error', // a redirect would carry the key and the paper along
    signal,
  });

  try {
    let response = await send();
    if (response.status === 401 && provider === 'chatgpt') {
      await response.body?.cancel();
      response = await send(true);
    }
    if ((response.status === 400 || response.status === 403) && useSearch) {
      // The account or model may not allow the search tool: answer without it.
      await response.body?.cancel();
      useSearch = false;
      response = await send();
    }
    if (!response.ok) {
      yield failure(provider, await readFailure(response));
      return;
    }
    started = true;
    yield { type: 'start', provider, model, webSearch: useSearch };
    for await (const event of adapter.wire.parse(response)) {
      yield event.type === 'error' ? failure(provider, event) : event;
    }
  } catch (error) {
    if (signal.aborted) return;
    if (error instanceof AuthError) yield failure(provider, error);
    else if (!isNetworkError(error)) throw error;
    else if (started) yield failure(provider, INTERRUPTED);
    else {
      yield failure(provider, {
        code: 'network', message: `Could not reach ${new URL(adapter.url).host}.`,
      });
    }
  }
}

/** Runs one request on the active provider and yields normalised `LLMEvent`s. */
export async function* streamLLM(ctx, request, signal) {
  const provider = ctx.store.getSetting('provider', null);
  if (provider === null) {
    yield failure(null, {
      code: 'no_provider', message: 'Connect an AI provider in Settings.', action: 'settings',
    });
    return;
  }
  const model = ctx.store.getSetting('models', {})[provider]?.[request.tier];
  if (!model) {
    yield failure(provider, {
      code: 'no_model', message: 'Choose a model in Settings.', action: 'settings',
    });
    return;
  }

  const startedAt = Date.now();
  let webSearch = false;
  let outcome = 'aborted';
  try {
    for await (const event of run(ctx, provider, model, request, signal)) {
      if (event.type === 'start') webSearch = event.webSearch;
      else if (event.type === 'done') outcome = 'done';
      else if (event.type === 'error') outcome = `error ${event.code}`;
      yield event;
    }
  } finally {
    ctx.log(`llm ${provider} ${model} tier=${request.tier} webSearch=${webSearch} ` +
      `${Date.now() - startedAt}ms ${outcome}`);
  }
}
