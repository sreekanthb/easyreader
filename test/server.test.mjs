import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { doc, fixture, startApp } from './helpers/app.mjs';

/** fetch() refuses to set Host and normalises paths, so these go through http. */
function raw(ctx, { method = 'GET', path = '/', headers = {} }) {
  return new Promise((resolve, reject) => {
    http.request({ host: '127.0.0.1', port: ctx.port, method, path, headers }, res => {
      res.resume();
      res.on('end', () => resolve(res));
    }).on('error', reject).end();
  });
}

test('only the loopback host name is served', async t => {
  const { ctx, origin } = await startApp(t);
  assert.equal((await raw(ctx, { headers: { Host: 'evil.test' } })).statusCode, 421);

  const Host = `localhost:${ctx.port}`;
  const moved = await raw(ctx, { path: '/?paper=1', headers: { Host } });
  assert.equal(moved.statusCode, 308);
  assert.equal(moved.headers.location, `${origin}/?paper=1`);
  assert.equal((await raw(ctx, { method: 'POST', headers: { Host } })).statusCode, 421);
});

test('the API needs same-origin evidence and never sends CORS headers', async t => {
  const { ctx, origin, asPage: { Cookie } } = await startApp(t);
  const get = headers => raw(ctx, { path: '/api/health', headers: { Cookie, ...headers } });
  assert.equal((await get({})).statusCode, 403);
  assert.equal((await get({ Origin: 'http://evil.test' })).statusCode, 403);
  assert.equal((await get({ 'Sec-Fetch-Site': 'cross-site' })).statusCode, 403);
  assert.equal((await get({ 'Sec-Fetch-Site': 'same-origin' })).statusCode, 200);
  const ok = await get({ Origin: origin });
  assert.equal(ok.statusCode, 200);
  assert.equal(ok.headers['access-control-allow-origin'], undefined);
});

test('only a browser that opened the printed link can use the API or start a sign-in', async t => {
  const { ctx, home, asPage: { Origin, Cookie } } = await startApp(t);
  const status = async (path, headers = {}) => (await raw(ctx, { path, headers: { Origin, ...headers } })).statusCode;
  for (const path of ['/api/papers', '/auth/chatgpt/start', '/auth/openrouter/start']) {
    assert.equal(await status(path), 401, path);
    assert.equal(await status(path, { Cookie: `access-${ctx.port}=wrong` }), 401, path);
  }
  assert.equal(await status('/api/papers', { Cookie: `other=1; ${Cookie}` }), 200);

  assert.equal((await raw(ctx, { path: '/?key=wrong' })).headers['set-cookie'], undefined);
  const { statusCode, headers } = await raw(ctx, { path: `/?key=${ctx.accessKey}` });
  assert.deepEqual([statusCode, headers.location], [302, '/']);
  assert.match(headers['set-cookie'][0], /^access-\d+=[\w-]{43}; Path=\/; HttpOnly; SameSite=Strict; /);

  for (const file of ['access-key', 'library.db', 'library.db-wal']) {
    assert.equal(fs.statSync(path.join(home, file)).mode & 0o777, 0o600, file);
  }
});

test('static files stay inside web/ and carry the security headers', async t => {
  const { ctx } = await startApp(t);
  for (const path of ['/../package.json', '/%2e%2e/package.json', '/..%2fpackage.json', '/src']) {
    assert.equal((await raw(ctx, { path })).statusCode, 404, path);
  }
  const page = await raw(ctx, {});
  assert.equal(page.statusCode, 200);
  assert.match(page.headers['content-security-policy'], /default-src 'self'/);
  assert.equal(page.headers['cache-control'], 'no-cache');
  assert.equal(page.headers['x-dns-prefetch-control'], 'off');
  assert.equal(page.headers['cross-origin-resource-policy'], 'same-origin');
  const worker = await raw(ctx, { path: '/src/agent/worker.js' });
  assert.match(worker.headers['content-security-policy'], /connect-src 'self'/, 'workers need their own policy');
  const again = await raw(ctx, { headers: { 'If-None-Match': page.headers.etag } });
  assert.equal(again.statusCode, 304);
});

test('uploading is idempotent and keyed by content', async t => {
  const { upload, call, origin, asPage } = await startApp(t);
  const first = await upload('sample-paper.pdf');
  const id = crypto.createHash('sha256').update(fixture('sample-paper.pdf')).digest('hex');
  assert.equal(first.body.id, id);
  assert.equal(first.body.known, false);
  assert.equal(first.body.paper.name, 'sample-paper.pdf');
  assert.equal((await upload('sample-paper.pdf')).body.known, true);

  const file = await call('GET', `/api/papers/${id}/file`);
  assert.deepEqual(Buffer.from(await file.arrayBuffer()), fixture('sample-paper.pdf'));

  const bad = await fetch(`${origin}/api/papers`, {
    method: 'POST', headers: { ...asPage, 'Content-Type': 'application/pdf' }, body: 'hello',
  });
  assert.equal(bad.status, 415);
  assert.equal((await bad.json()).error.code, 'not_pdf');
});

test('documents round-trip and references link to stored papers', async t => {
  const { json, upload } = await startApp(t);
  const one = (await upload('sample-paper.pdf')).body.id;
  const two = (await upload('sample-paper-2.pdf')).body.id;

  const saved = await json('PUT', `/api/papers/${one}/doc`, doc({
    numPages: 2, title: 'Tiny Networks for Zip Code Digits', authors: ['Ada Example'],
    pages: ['first page', 'second page'],
  }));
  assert.equal(saved.body.paper.hasDoc, true);
  assert.deepEqual((await json('GET', `/api/papers/${one}/text`)).body.pages,
    ['first page', 'second page']);

  const { body } = await json('PUT', `/api/papers/${two}/doc`, doc({
    title: 'Weight Sharing Revisited',
    references: [{
      n: 1, label: '[1]', year: '2026',
      raw: 'A. Example, B. Sample. Tiny Networks for Zip Code Digits. 2026.',
    }],
  }));
  assert.deepEqual(body.inLibrary,
    { 1: { paperId: one, title: 'Tiny Networks for Zip Code Digits' } });

  const patched = await json('PATCH', `/api/papers/${one}`, { progress: { doneSteps: [0, 2] } });
  assert.deepEqual(patched.body.paper.progress, { doneSteps: [0, 2] });
  assert.equal(patched.body.paper.title, 'Tiny Networks for Zip Code Digits');

  assert.equal((await json('PUT', `/api/papers/${one}/doc`, { title: 'x' })).status, 400);
  assert.equal((await json('GET', `/api/papers/${'0'.repeat(64)}`)).status, 404);
  assert.equal((await json('DELETE', `/api/papers/${one}`)).status, 200);
  assert.equal((await json('GET', `/api/papers/${one}`)).status, 404);
});
