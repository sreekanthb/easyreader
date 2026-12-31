// OpenRouter PKCE sign-in: https://openrouter.ai/docs/use-cases/oauth-pkce
import crypto from 'node:crypto';
import { redirect } from '../http.mjs';
import { randomToken, sameSecret } from './access.mjs';
import { markConnected, updateSecrets } from './secrets.mjs';

const PENDING_MS = 10 * 60_000;

/** GET /auth/openrouter/start */
export function start(ctx, req, res) {
  const verifier = randomToken();
  // OpenRouter has no state parameter, so it is part of the address it returns to.
  const state = randomToken();
  ctx.pending.openrouter = { state, verifier, createdAt: Date.now() };
  const target = new URL(`${ctx.upstream.openrouter}/auth`);
  target.searchParams.set('callback_url', `${ctx.origin}/auth/openrouter/callback/${state}`);
  target.searchParams.set('code_challenge',
    crypto.createHash('sha256').update(verifier).digest('base64url'));
  target.searchParams.set('code_challenge_method', 'S256');
  redirect(res, target.href);
}

async function exchange(ctx, code, verifier) {
  try {
    const response = await fetch(`${ctx.upstream.openrouter}/api/v1/auth/keys`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ code, code_verifier: verifier, code_challenge_method: 'S256' }),
      redirect: 'error',
      signal: AbortSignal.timeout(20_000),
    });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    return (await response.json()).key;
  } catch (error) {
    console.error(`OpenRouter sign-in: key exchange failed (${error.message})`);
    return null;
  }
}

/** GET /auth/openrouter/callback/:state */
export async function callback(ctx, req, res, [state], url) {
  const pending = ctx.pending.openrouter;
  if (!pending || Date.now() - pending.createdAt > PENDING_MS || !sameSecret(state, pending.state)) {
    redirect(res, '/#auth=openrouter_error:expired');
    return;
  }
  ctx.pending.openrouter = null;
  const code = url.searchParams.get('code');
  const key = code ? await exchange(ctx, code, pending.verifier) : null;
  if (!key) {
    redirect(res, '/#auth=openrouter_error:exchange_failed');
    return;
  }
  updateSecrets(ctx.home, secrets => { secrets.openrouter = { key }; });
  markConnected(ctx, 'openrouter');
  redirect(res, '/#auth=openrouter_ok');
}
