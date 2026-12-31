import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { accessToken, signOut } from '../server/auth/chatgpt.mjs';
import { readSecrets, updateSecrets } from '../server/auth/secrets.mjs';
import { startApp } from './helpers/app.mjs';

const { privateKey, publicKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
const stranger = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey;
const encode = value => Buffer.from(JSON.stringify(value)).toString('base64url');

function sign(claims, key = privateKey) {
  const head = `${encode({ alg: 'RS256', kid: 'k1' })}.${encode(claims)}`;
  return `${head}.${crypto.sign('RSA-SHA256', Buffer.from(head), key).toString('base64url')}`;
}

/** An OpenID issuer; `issue` can change what the token endpoint returns. */
async function startIssuer(t) {
  const issuer = { url: '', forms: { token: [], revoke: [] }, issue: null, revokeStatus: [200] };
  const server = http.createServer(async (req, res) => {
    const json = (status, body) =>
      res.writeHead(status, { 'Content-Type': 'application/json' }).end(JSON.stringify(body));
    if (req.url === '/.well-known/openid-configuration') {
      json(200, {
        issuer: issuer.url,
        authorization_endpoint: `${issuer.url}/authorize`,
        token_endpoint: `${issuer.url}/token`,
        revocation_endpoint: `${issuer.url}/revoke`,
        jwks_uri: `${issuer.url}/jwks`,
      });
      return;
    }
    if (req.url === '/jwks') {
      json(200, { keys: [{ ...publicKey.export({ format: 'jwk' }), kid: 'k1' }] });
      return;
    }
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const form = Object.fromEntries(new URLSearchParams(Buffer.concat(chunks).toString('utf8')));
    if (req.url === '/revoke') {
      issuer.forms.revoke.push(form);
      json(issuer.revokeStatus.length > 1 ? issuer.revokeStatus.shift() : issuer.revokeStatus[0], {});
      return;
    }
    issuer.forms.token.push(form);
    const [status, body] = issuer.issue(form);
    setTimeout(() => json(status, body), 20);
  });
  await new Promise(resolve => { server.listen(0, '127.0.0.1', resolve); });
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  issuer.url = `http://127.0.0.1:${server.address().port}`;
  return issuer;
}

async function setup(t) {
  const issuer = await startIssuer(t);
  const app = await startApp(t, { upstream: { openaiAuth: issuer.url } });
  const begin = async (query = '') => {
    const response = await app.call('GET', `/auth/chatgpt/start${query}`);
    assert.equal(response.status, 302);
    const target = new URL(response.headers.get('location'));
    return { target, query: Object.fromEntries(target.searchParams) };
  };
  const finish = async params => {
    const response = await app.call('GET', `/auth/callback?${new URLSearchParams(params)}`);
    assert.equal(response.status, 302);
    assert.equal(response.headers.get('cache-control'), 'no-store');
    return response.headers.get('location');
  };
  const tokens = (nonce, claims = {}, key) => ({
    id_token: sign({
      iss: issuer.url, aud: 'oaiapp_1', sub: 'user-1', nonce, email: 'ada@example.org',
      name: 'Ada', exp: Date.now() / 1000 + 3600, ...claims,
    }, key),
    access_token: 'access-1',
    refresh_token: 'refresh-1',
    expires_in: 3600,
    scope: 'openid profile email offline_access resource.invoke chatgpt.tokens.use.direct',
  });
  const signIn = async () => {
    const { query } = await begin();
    issuer.issue = () => [200, tokens(query.nonce)];
    return finish({ state: query.state, code: 'c', client_id: 'oaiapp_1' });
  };
  return { issuer, app, begin, finish, tokens, signIn };
}

test('the authorize URL carries exactly the documented parameters', async t => {
  const { app, begin, signIn } = await setup(t);
  const { target, query } = await begin();
  assert.equal(target.pathname, '/authorize');
  const { state, nonce, code_challenge: challenge, ext_agent_host_id: host, ...fixed } = query;
  assert.deepEqual(fixed, {
    client_id: 'dynamic_agent_client',
    response_type: 'code',
    redirect_uri: `${app.origin}/auth/callback`,
    scope: 'openid profile email offline_access resource.invoke chatgpt.tokens.use.direct',
    resource: 'https://api.openai.com/v1',
    code_challenge_method: 'S256',
    agent_name_hint: 'Read Papers with AI',
  });
  assert.equal(state, app.ctx.pending.chatgpt.state);
  assert.equal(nonce, app.ctx.pending.chatgpt.nonce);
  assert.equal(challenge, crypto.createHash('sha256')
    .update(app.ctx.pending.chatgpt.verifier).digest('base64url'));
  assert.match(host, /^urn:uuid:/);

  assert.equal(await signIn(), '/#auth=chatgpt_ok');
  const { query: again } = await begin('?reconsent=1');
  assert.equal(again.client_id, 'oaiapp_1');
  assert.equal(again.agent_name_hint, undefined);
  assert.equal(again.login_hint, 'ada@example.org');
  assert.equal(again.prompt, 'consent');
  assert.equal(again.ext_agent_host_id, host);
});

test('a successful sign-in stores tokens privately and activates the provider', async t => {
  const { issuer, app, signIn } = await setup(t);
  assert.equal(await signIn(), '/#auth=chatgpt_ok');

  const [form] = issuer.forms.token;
  assert.deepEqual(
    [form.grant_type, form.client_id, form.code, form.redirect_uri, form.resource],
    ['authorization_code', 'oaiapp_1', 'c', `${app.origin}/auth/callback`, 'https://api.openai.com/v1']);

  const file = path.join(app.home, 'credentials.json');
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  const { chatgpt } = readSecrets(app.home);
  assert.deepEqual([chatgpt.clientId, chatgpt.subject, chatgpt.refreshToken],
    ['oaiapp_1', 'user-1', 'refresh-1']);

  const { body } = await app.json('GET', '/api/providers');
  assert.equal(body.active, 'chatgpt');
  assert.deepEqual(body.chatgpt,
    { connected: true, email: 'ada@example.org', name: 'Ada', sharing: true, welcomed: false });
  assert.ok(!JSON.stringify(body).includes('access-1'));
});

test('sign-ins that cannot be trusted store no tokens', async t => {
  const { issuer, app, begin, finish, tokens } = await setup(t);
  const attempt = async ({ params, claims, key } = {}) => {
    const { query } = await begin();
    issuer.issue = () => [200, tokens(query.nonce, claims, key)];
    const location = await finish({ state: query.state, code: 'c', client_id: 'oaiapp_1', ...params });
    assert.equal(readSecrets(app.home).chatgpt?.refreshToken, undefined);
    return location;
  };
  const error = reason => `/#auth=chatgpt_error:${reason}`;
  assert.equal(await finish({ state: 'x', code: 'c' }), error('state_mismatch'), 'nothing pending');
  assert.equal(await attempt({ params: { state: 'wrong' } }), error('state_mismatch'));
  assert.equal(await attempt({ params: { error: 'access_denied' } }), error('access_denied'));
  assert.equal(await attempt({ params: { client_id: 'dynamic_agent_client' } }),
    error('registration_incomplete'));
  assert.equal(issuer.forms.token.length, 0, 'no code was exchanged so far');
  assert.equal(await attempt({ claims: { nonce: 'other' } }), error('invalid_id_token'));
  assert.equal(await attempt({ key: stranger }), error('invalid_id_token'));
  assert.equal(await attempt({ claims: { aud: 'someone-else' } }), error('invalid_id_token'));
  assert.equal(await attempt({ claims: { exp: Date.now() / 1000 - 60 } }), error('invalid_id_token'));
  assert.equal(await attempt({ params: { client_id: 'oaiapp_2' } }), error('registration_incomplete'));

  const { query } = await begin();
  issuer.issue = () => [400, { error: 'invalid_grant' }];
  assert.equal(await finish({ state: query.state, code: 'c' }), error('token_exchange_failed'));
  assert.equal(await finish({ state: query.state, code: 'c' }), error('state_mismatch'), 'one use');
});

test('concurrent requests share one refresh and keep the rotated token', async t => {
  const { issuer, app, signIn } = await setup(t);
  await signIn();
  issuer.issue = () => [200, { access_token: 'access-2', refresh_token: 'refresh-2', expires_in: 3600 }];
  assert.equal(await accessToken(app.ctx), 'access-1', 'still fresh');

  updateSecrets(app.home, ({ chatgpt }) => { chatgpt.expiresAt = Date.now() + 60_000; });
  assert.deepEqual(await Promise.all([accessToken(app.ctx), accessToken(app.ctx)]),
    ['access-2', 'access-2']);
  assert.equal(issuer.forms.token.length, 2, 'one exchange and one refresh');
  assert.equal(issuer.forms.token[1].refresh_token, 'refresh-1');
  const { chatgpt } = readSecrets(app.home);
  assert.equal(chatgpt.refreshToken, 'refresh-2');
  assert.ok(chatgpt.scopes.includes('chatgpt.tokens.use.direct'), 'scopes survive a refresh');
});

test('a dead refresh token signs out; a server problem does not', async t => {
  const { issuer, app, signIn } = await setup(t);
  await signIn();
  issuer.issue = () => [503, {}];
  await assert.rejects(accessToken(app.ctx, { force: true }), { code: 'refresh_failed' });
  assert.equal(readSecrets(app.home).chatgpt.refreshToken, 'refresh-1');

  issuer.issue = () => [400, { error: { code: 'refresh_token_reused' } }];
  await assert.rejects(accessToken(app.ctx, { force: true }), { code: 'sign_in_required' });
  const { chatgpt } = readSecrets(app.home);
  assert.deepEqual([chatgpt.refreshToken, chatgpt.accessToken, chatgpt.clientId],
    [undefined, undefined, 'oaiapp_1']);
  assert.equal((await app.json('GET', '/api/providers')).body.active, null);
});

test('signing out revokes, retries once and keeps the registration', async t => {
  const { issuer, app, signIn } = await setup(t);
  await signIn();
  issuer.revokeStatus = [503, 200];
  assert.deepEqual(await signOut(app.ctx), { revoked: true });
  assert.equal(issuer.forms.revoke.length, 2);
  assert.deepEqual(issuer.forms.revoke[0],
    { token: 'refresh-1', token_type_hint: 'refresh_token', client_id: 'oaiapp_1' });
  const { chatgpt } = readSecrets(app.home);
  assert.deepEqual([chatgpt.refreshToken, chatgpt.clientId, chatgpt.email],
    [undefined, 'oaiapp_1', 'ada@example.org']);
});
