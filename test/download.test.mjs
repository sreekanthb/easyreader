import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { downloadPdf, isPrivateAddress } from '../server/download.mjs';
import { fixture, startApp } from './helpers/app.mjs';

const PDF = fixture('sample-paper.pdf');

/** A website on this computer; `reached` holds the paths that were asked for. */
async function startSite(t, routes) {
  const reached = [];
  const server = http.createServer((req, res) => {
    reached.push(req.url);
    const [status, headers, body] = routes[req.url] ?? [404, {}, ''];
    res.writeHead(status, headers).end(body);
  });
  await new Promise(resolve => { server.listen(0, '127.0.0.1', resolve); });
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  const { port } = server.address();
  return { reached, port, origin: `http://127.0.0.1:${port}`, byName: `http://localhost:${port}` };
}

const pdf = [200, { 'Content-Type': 'application/pdf' }, PDF];
const page = html => [200, { 'Content-Type': 'text/html; charset=utf-8' }, html];
const signal = new AbortController().signal;
const anywhere = { signal, isPrivate: () => false };

test('a PDF is found directly, behind redirects and through the page of a paper', async t => {
  const { origin, reached } = await startSite(t, {
    '/files/My%20Paper.pdf': pdf,
    '/2512.10942': pdf,
    '/moved': [302, { Location: '/files/My%20Paper.pdf' }, ''],
    '/abs': page('<meta name="citation_title" content="x"><meta content="/dl?a=1&amp;b=2" name="citation_pdf_url"/>'),
    '/dl?a=1&b=2': [303, { Location: '/2512.10942' }, ''],
    '/plain': page('<p>No PDF here</p>'),
    '/loop': [302, { Location: '/loop' }, ''],
    '/self': page('<meta name="citation_pdf_url" content="/self">'),
    '/closed': [403, {}, ''],
  });
  const get = path => downloadPdf(origin + path, anywhere);
  const direct = await get('/files/My%20Paper.pdf');
  assert.deepEqual([direct.bytes.equals(PDF), direct.name], [true, 'My%20Paper.pdf']);
  assert.ok((await get('/moved')).bytes.equals(PDF));
  assert.equal((await get('/abs')).name, '2512.10942.pdf');

  await assert.rejects(get('/plain'), { code: 'not_pdf' });
  await assert.rejects(get('/self'), { code: 'not_pdf' });
  await assert.rejects(get('/closed'), { code: 'download_failed', message: /Download the PDF yourself/ });
  await assert.rejects(get('/missing'), /HTTP 404/);
  reached.length = 0;
  await assert.rejects(get('/loop'), /redirects too often/);
  assert.equal(reached.length, 8);
});

test('private networks are out of reach by number, by name and by redirect', async t => {
  for (const address of ['127.0.0.1', '10.1.2.3', '172.31.0.1', '192.168.1.1', '169.254.169.254', '100.64.0.1',
    '0.0.0.0', '224.0.0.1', '::1', '::', 'fe80::1', 'fd00::1', '::ffff:127.0.0.1', '::ffff:8.8.8.8',
    '64:ff9b::7f00:1', '2002:7f00:1::', '2001:db8::1']) assert.equal(isPrivateAddress(address), true, address);
  for (const address of ['8.8.8.8', '151.101.3.42', '172.32.0.1', '2606:4700::1111', '2a04:4e42::1']) {
    assert.equal(isPrivateAddress(address), false, address);
  }

  const inside = await startSite(t, { '/secret.pdf': pdf });
  const { port } = inside;
  for (const host of ['127.0.0.1', 'localhost', '2130706433', '0x7f.1', '[::1]', '[::ffff:127.0.0.1]']) {
    await assert.rejects(downloadPdf(`http://${host}:${port}/secret.pdf`, { signal }), { code: 'private_address' }, host);
  }
  // A public site, played by 127.0.0.1, that sends the server to a private one.
  const outside = await startSite(t, {
    '/redirect': [302, { Location: `${inside.byName}/secret.pdf` }, ''],
    '/page': page(`<meta name="citation_pdf_url" content="${inside.byName}/secret.pdf">`),
  });
  let checks = 0;
  const isPrivate = () => ++checks > 1;
  for (const path of ['/redirect', '/page']) {
    checks = 0;
    await assert.rejects(downloadPdf(outside.origin + path, { signal, isPrivate }), { code: 'private_address' }, path);
  }
  assert.deepEqual(inside.reached, []);

  for (const address of ['file:///etc/passwd', 'ftp://example.org/x.pdf', 'https://user:pass@example.org/x.pdf', 'http://', '']) {
    await assert.rejects(downloadPdf(address, { signal }), { code: 'bad_address' }, address);
  }
});

test('an imported paper is stored like an uploaded one', async t => {
  const site = await startSite(t, { '/My%20Paper.pdf': pdf });
  const app = await startApp(t);
  const add = url => app.json('POST', '/api/papers/import', { url });
  assert.deepEqual([(await add(`${site.origin}/My%20Paper.pdf`)).status, (await add(7)).status], [400, 400]);

  app.ctx.isPrivate = () => false;
  const { status, body } = await add(`${site.origin}/My%20Paper.pdf`);
  assert.deepEqual([status, body.known, body.paper.name], [200, false, 'My Paper.pdf']);
  assert.deepEqual((await app.upload('sample-paper.pdf')).body.id, body.id);
  assert.equal((await add(`${site.origin}/My%20Paper.pdf`)).body.known, true);
});
