import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import http from 'node:http';
import { readSecrets } from '../server/auth/secrets.mjs';
import { startApp } from './helpers/app.mjs';

test('OpenRouter sign-in proves possession of the verifier and stores the key', async t => {
  let status = 403;
  const exchanges = [];
  const openrouter = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    exchanges.push({ url: req.url, body: JSON.parse(Buffer.concat(chunks).toString('utf8')) });
    res.writeHead(status).end(JSON.stringify({ key: 'sk-or-1' }));
  });
  await new Promise(resolve => { openrouter.listen(0, '127.0.0.1', resolve); });
  t.after(() => {
    openrouter.closeAllConnections();
    openrouter.close();
  });
  const app = await startApp(t, {
    upstream: { openrouter: `http://127.0.0.1:${openrouter.address().port}` },
  });
  const locationOf = async url => (await app.call('GET', url)).headers.get('location');
  const finish = (state = app.ctx.pending.openrouter?.state ?? 'x'.repeat(43)) =>
    locationOf(`/auth/openrouter/callback/${state}?code=c1`);

  assert.equal(await finish(), '/#auth=openrouter_error:expired');

  const target = new URL(await locationOf('/auth/openrouter/start'));
  const { state, verifier } = app.ctx.pending.openrouter;
  assert.deepEqual(Object.fromEntries(target.searchParams), {
    callback_url: `${app.origin}/auth/openrouter/callback/${state}`,
    code_challenge: crypto.createHash('sha256').update(verifier).digest('base64url'),
    code_challenge_method: 'S256',
  });
  assert.equal(await finish('y'.repeat(43)), '/#auth=openrouter_error:expired');
  assert.equal(exchanges.length, 0, 'a callback nobody asked for changes nothing');
  assert.equal(await finish(), '/#auth=openrouter_error:exchange_failed');
  assert.equal(readSecrets(app.home).openrouter, undefined);

  status = 200;
  await locationOf('/auth/openrouter/start');
  const second = app.ctx.pending.openrouter.verifier;
  assert.equal(await finish(), '/#auth=openrouter_ok');
  assert.deepEqual(exchanges.at(-1), {
    url: '/api/v1/auth/keys',
    body: { code: 'c1', code_verifier: second, code_challenge_method: 'S256' },
  });
  assert.equal(readSecrets(app.home).openrouter.key, 'sk-or-1');
  assert.equal((await app.json('GET', '/api/providers')).body.active, 'openrouter');
});
