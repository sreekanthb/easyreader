// Sign in with ChatGPT, open-source flow: https://developers.openai.com/siwc/token-sharing-open-source
import crypto from 'node:crypto';
import { APP_NAME } from '../../web/src/config.js';
import { redirect } from '../http.mjs';
import {
  AuthError, markConnected, markDisconnected, readSecrets, updateSecrets,
} from './secrets.mjs';

const RESOURCE = 'https://api.openai.com/v1';
/** Shared id used once, to register this installation; the callback returns its own id. */
const REGISTRATION_CLIENT = 'dynamic_agent_client';
const SHARING_SCOPE = 'chatgpt.tokens.use.direct';
const SCOPE = `openid profile email offline_access resource.invoke ${SHARING_SCOPE}`;

const PENDING_MS = 10 * 60_000;
const JWKS_MS = 10 * 60_000;
const REFRESH_MARGIN_MS = 120_000;
const CLOCK_SKEW_S = 5;
const TIMEOUT_MS = 20_000;

/** Refresh failures after which only a new sign-in helps. */
const SIGNED_OUT = new Set(['invalid_grant', 'invalid_refresh_token', 'token_expired',
  'refresh_token_expired', 'refresh_token_invalidated', 'refresh_token_reused']);

const caches = new WeakMap();
function cacheOf(ctx) {
  let cache = caches.get(ctx);
  if (!cache) caches.set(ctx, cache = { discovery: null, jwks: null, jwksAt: 0, refresh: null });
  return cache;
}

const randomToken = () => crypto.randomBytes(32).toString('base64url');
const sha256 = text => crypto.createHash('sha256').update(text).digest();
const sameSecret = (a, b) => crypto.timingSafeEqual(sha256(a), sha256(b));

async function getJson(url) {
  const response = await fetch(url, {
    headers: { Accept: 'application/json' }, signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  if (!response.ok) throw new Error(`${url} answered ${response.status}`);
  return response.json();
}

function postForm(url, fields) {
  return fetch(url, {
    method: 'POST',
    headers: { Accept: 'application/json' },
    body: new URLSearchParams(fields),
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
}

async function oauthErrorCode(response) {
  const body = await response.json().catch(() => null);
  const error = body?.error;
  return typeof error === 'string' ? error : error?.code ?? error?.type ?? `http_${response.status}`;
}

export async function discovery(ctx) {
  const cache = cacheOf(ctx);
  if (cache.discovery) return cache.discovery;
  const issuer = ctx.upstream.openaiAuth;
  const config = await getJson(`${issuer}/.well-known/openid-configuration`);
  if (config.issuer !== issuer) throw new Error('Unexpected OpenAI issuer');
  const { origin } = new URL(issuer);
  for (const name of ['authorization_endpoint', 'token_endpoint', 'jwks_uri', 'revocation_endpoint']) {
    if (URL.parse(config[name])?.origin !== origin) throw new Error(`Unexpected OpenAI ${name}`);
  }
  cache.discovery = config;
  return config;
}

async function signingKey(ctx, kid) {
  const cache = cacheOf(ctx);
  const find = () => cache.jwks?.find(key => key.kid === kid);
  if (Date.now() - cache.jwksAt > JWKS_MS || !find()) {
    cache.jwks = (await getJson((await discovery(ctx)).jwks_uri)).keys;
    cache.jwksAt = Date.now();
  }
  return find();
}

async function verifyIdToken(ctx, idToken, { clientId, nonce }) {
  const reject = reason => { throw new Error(`ID token rejected: ${reason}`); };
  const [head, body, signature, ...rest] = String(idToken).split('.');
  if (!signature || rest.length > 0) reject('format');
  const decode = part => JSON.parse(Buffer.from(part, 'base64url').toString('utf8'));
  const header = decode(head);
  if (header.alg !== 'RS256') reject('algorithm');
  const jwk = await signingKey(ctx, header.kid);
  if (!jwk) reject('unknown key');
  const valid = crypto.verify('RSA-SHA256', Buffer.from(`${head}.${body}`),
    crypto.createPublicKey({ key: jwk, format: 'jwk' }), Buffer.from(signature, 'base64url'));
  if (!valid) reject('signature');

  const claims = decode(body);
  if (claims.iss !== (await discovery(ctx)).issuer) reject('issuer');
  if (claims.aud !== clientId && !(Array.isArray(claims.aud) && claims.aud.length === 1 &&
    claims.aud[0] === clientId)) reject('audience');
  if (!(claims.exp + CLOCK_SKEW_S > Date.now() / 1000)) reject('expired');
  if (claims.nonce !== nonce) reject('nonce');
  if (typeof claims.sub !== 'string' || claims.sub === '') reject('subject');
  return claims;
}

/** GET /auth/chatgpt/start */
export async function start(ctx, req, res, params, url) {
  let config;
  try {
    config = await discovery(ctx);
  } catch (error) {
    console.error(`ChatGPT sign-in: ${error.message}`);
    redirect(res, '/#auth=chatgpt_error:unreachable');
    return;
  }
  const { hostId, chatgpt } = readSecrets(ctx.home);
  const pending = {
    state: randomToken(), nonce: randomToken(), verifier: randomToken(), createdAt: Date.now(),
  };
  ctx.pending.chatgpt = pending;

  const target = new URL(config.authorization_endpoint);
  const query = {
    client_id: chatgpt?.clientId ?? REGISTRATION_CLIENT,
    response_type: 'code',
    redirect_uri: `${ctx.origin}/auth/callback`,
    scope: SCOPE,
    resource: RESOURCE,
    state: pending.state,
    nonce: pending.nonce,
    code_challenge_method: 'S256',
    code_challenge: sha256(pending.verifier).toString('base64url'),
    ext_agent_host_id: hostId,
    ...(!chatgpt?.clientId && { agent_name_hint: APP_NAME }),
    ...(chatgpt?.email && { login_hint: chatgpt.email }),
    ...(url.searchParams.get('reconsent') === '1' && { prompt: 'consent' }),
  };
  for (const [name, value] of Object.entries(query)) target.searchParams.set(name, value);
  redirect(res, target.href);
}

async function finishSignIn(ctx, query) {
  const pending = ctx.pending.chatgpt;
  const state = query.get('state') ?? '';
  if (!pending || Date.now() - pending.createdAt > PENDING_MS || !sameSecret(state, pending.state)) {
    throw new AuthError('state_mismatch');
  }
  ctx.pending.chatgpt = null;
  if (query.has('error')) throw new AuthError(query.get('error').slice(0, 100) || 'unknown_error');

  const saved = readSecrets(ctx.home).chatgpt;
  const clientId = query.get('client_id') ?? saved?.clientId;
  if (!clientId || !/^[a-zA-Z0-9_-]{1,200}$/.test(clientId) || clientId === REGISTRATION_CLIENT ||
    (saved?.clientId && saved.clientId !== clientId)) {
    throw new AuthError('registration_incomplete');
  }
  // Saved before the exchange: a failed exchange must not register this installation twice.
  updateSecrets(ctx.home, secrets => { secrets.chatgpt = { ...secrets.chatgpt, clientId }; });

  let tokens;
  try {
    const response = await postForm((await discovery(ctx)).token_endpoint, {
      grant_type: 'authorization_code',
      client_id: clientId,
      code: query.get('code') ?? '',
      code_verifier: pending.verifier,
      redirect_uri: `${ctx.origin}/auth/callback`,
      resource: RESOURCE,
    });
    if (!response.ok) throw new Error(await oauthErrorCode(response));
    tokens = await response.json();
    if (!tokens.access_token || !tokens.refresh_token) throw new Error('tokens missing');
  } catch (error) {
    console.error(`ChatGPT sign-in: token exchange failed (${error.message})`);
    throw new AuthError('token_exchange_failed');
  }

  let claims;
  try {
    claims = await verifyIdToken(ctx, tokens.id_token, { clientId, nonce: pending.nonce });
  } catch (error) {
    console.error(`ChatGPT sign-in: ${error.message}`);
    throw new AuthError('invalid_id_token');
  }
  if (saved?.subject && saved.subject !== claims.sub) throw new AuthError('account_mismatch');

  updateSecrets(ctx.home, secrets => {
    secrets.chatgpt = {
      clientId,
      subject: claims.sub,
      email: claims.email ?? '',
      name: claims.name ?? '',
      idToken: tokens.id_token,
      accessToken: tokens.access_token,
      refreshToken: tokens.refresh_token,
      expiresAt: Date.now() + tokens.expires_in * 1000,
      scopes: (tokens.scope ?? '').split(' ').filter(Boolean),
      savedAt: Date.now(),
    };
  });
  markConnected(ctx, 'chatgpt');
}

/** GET /auth/callback */
export async function callback(ctx, req, res, params, url) {
  let outcome = 'chatgpt_ok';
  try {
    await finishSignIn(ctx, url.searchParams);
  } catch (error) {
    if (!(error instanceof AuthError)) console.error(error);
    const reason = error instanceof AuthError ? error.code : 'internal_error';
    outcome = `chatgpt_error:${encodeURIComponent(reason)}`;
  }
  redirect(res, `/#auth=${outcome}`);
}

/** Forgets the tokens but keeps the registration and the account it belongs to. */
function clearTokens(ctx) {
  updateSecrets(ctx.home, secrets => {
    if (!secrets.chatgpt) return;
    for (const token of ['idToken', 'accessToken', 'refreshToken']) delete secrets.chatgpt[token];
  });
  markDisconnected(ctx, 'chatgpt');
}

const signInRequired = () => new AuthError('sign_in_required', 'Sign in to ChatGPT again.');

async function refresh(ctx) {
  const { clientId, refreshToken } = readSecrets(ctx.home).chatgpt;
  let response;
  try {
    response = await postForm((await discovery(ctx)).token_endpoint, {
      grant_type: 'refresh_token', client_id: clientId, refresh_token: refreshToken, resource: RESOURCE,
    });
  } catch (error) {
    console.error(`ChatGPT token refresh: ${error.message}`);
    throw new AuthError('refresh_failed', 'Could not reach OpenAI to renew the ChatGPT sign-in.');
  }
  if (!response.ok) {
    const code = await oauthErrorCode(response);
    if (SIGNED_OUT.has(code)) {
      clearTokens(ctx);
      throw signInRequired();
    }
    throw new AuthError('refresh_failed', `The ChatGPT sign-in could not be renewed (${code}).`);
  }
  const tokens = await response.json();
  updateSecrets(ctx.home, ({ chatgpt }) => {
    // Signed out, or signed in again, while the request was running.
    if (chatgpt.refreshToken !== refreshToken) return;
    chatgpt.accessToken = tokens.access_token;
    chatgpt.refreshToken = tokens.refresh_token ?? refreshToken;
    chatgpt.expiresAt = Date.now() + tokens.expires_in * 1000;
    if (tokens.id_token) chatgpt.idToken = tokens.id_token;
    if (tokens.scope) chatgpt.scopes = tokens.scope.split(' ');
    chatgpt.savedAt = Date.now();
  });
  return tokens.access_token;
}

/** A usable access token. Refresh tokens are single-use, so callers share one refresh. */
export async function accessToken(ctx, { force = false } = {}) {
  const { chatgpt } = readSecrets(ctx.home);
  if (!chatgpt?.refreshToken) throw signInRequired();
  if (!force && chatgpt.expiresAt - Date.now() > REFRESH_MARGIN_MS) return chatgpt.accessToken;
  const cache = cacheOf(ctx);
  cache.refresh ??= refresh(ctx).finally(() => { cache.refresh = null; });
  return cache.refresh;
}

export async function signOut(ctx) {
  const { chatgpt } = readSecrets(ctx.home);
  let revoked = false;
  if (chatgpt?.refreshToken) {
    for (let attempt = 0; attempt < 2 && !revoked; attempt++) {
      try {
        const response = await postForm((await discovery(ctx)).revocation_endpoint, {
          token: chatgpt.refreshToken,
          token_type_hint: 'refresh_token',
          client_id: chatgpt.clientId,
        });
        revoked = response.ok;
        if (response.status < 500) break;
      } catch (error) {
        console.error(`ChatGPT sign-out: ${error.message}`);
      }
    }
  }
  clearTokens(ctx);
  return { revoked };
}

export function status(ctx) {
  const { chatgpt } = readSecrets(ctx.home);
  return {
    connected: Boolean(chatgpt?.refreshToken),
    email: chatgpt?.email ?? '',
    name: chatgpt?.name ?? '',
    sharing: chatgpt?.scopes?.includes(SHARING_SCOPE) ?? false,
  };
}
