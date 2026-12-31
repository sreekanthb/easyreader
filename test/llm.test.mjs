import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { updateSecrets } from '../server/auth/secrets.mjs';
import { SYSTEM } from '../web/src/agent/prompts.js';
import { startApp } from './helpers/app.mjs';
import { startMockLLM } from './helpers/mock-llm.mjs';

/** An upstream that records requests and answers with `reply(request, res, index)`. */
async function startUpstream(t, reply) {
  const requests = [];
  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const text = Buffer.concat(chunks).toString('utf8');
    const request = { method: req.method, url: req.url, headers: req.headers, body: text && JSON.parse(text) };
    requests.push(request);
    reply(request, res, requests.length - 1);
  });
  await new Promise(resolve => { server.listen(0, '127.0.0.1', resolve); });
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  return { url: `http://127.0.0.1:${server.address().port}`, requests };
}

const sendEvents = (res, events) => {
  res.writeHead(200, { 'Content-Type': 'text/event-stream' });
  res.end(events.map(e => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`).join(''));
};
const sendError = (res, status, error, headers = {}) =>
  res.writeHead(status, { 'Content-Type': 'application/json', ...headers }).end(JSON.stringify({ error }));

const llmRequest = (fields = {}) => ({
  tier: 'quick', system: SYSTEM.reference, messages: [{ role: 'user', content: 'Hi' }],
  webSearch: false, maxTokens: 700, ...fields,
});

async function ask(call, fields) {
  const response = await call('POST', '/api/llm/stream', llmRequest(fields));
  assert.equal(response.status, 200);
  const text = await response.text();
  return text.split('\n\n').filter(Boolean).map(frame => JSON.parse(frame.replace(/^data: /, '')));
}

const textOf = events => events.filter(e => e.type === 'delta').map(e => e.text).join('');
const kinds = events => events.map(e => e.type).filter((type, i, all) => type !== all[i - 1]);

async function connectCompat(app, baseUrl, apiStyle = 'responses', key = 'sk-secret') {
  await app.json('PUT', '/api/providers/compat', { baseUrl: `${baseUrl}/v1/`, apiStyle, key });
  return app.json('PUT', '/api/settings', { models: { compat: { quick: 'mock', deep: 'mock' } } });
}

test('without a provider or a model the stream says what to do', async t => {
  const app = await startApp(t);
  const [none] = await ask(app.call);
  assert.deepEqual([none.type, none.code, none.action], ['error', 'no_provider', 'settings']);
  await app.json('PUT', '/api/providers/anthropic', { key: 'k' });
  const [model] = await ask(app.call);
  assert.deepEqual([model.type, model.code, model.action], ['error', 'no_model', 'settings']);
});

test('Responses wire: search, text, sources, and only accepted fields', async t => {
  const mock = await startMockLLM();
  t.after(mock.close);
  const app = await startApp(t);
  await connectCompat(app, mock.url);

  const events = await ask(app.call, { webSearch: true });
  assert.deepEqual(kinds(events), ['start', 'status', 'delta', 'sources', 'done']);
  assert.deepEqual(events[0], { type: 'start', provider: 'compat', model: 'mock', webSearch: true });
  assert.equal(textOf(events), '**Mock Work**. Mock summary.');
  assert.deepEqual(events.at(-2).sources,
    [{ url: 'https://example.org/source', title: 'Example source' }]);

  const [{ body, headers }] = mock.requests;
  assert.equal(headers.authorization, 'Bearer sk-secret');
  assert.deepEqual(body, {
    model: 'mock', instructions: SYSTEM.reference, input: [{ role: 'user', content: 'Hi' }],
    store: false, stream: true, tools: [{ type: 'web_search' }],
  });
});

test('the reader\'s instructions join every request but the reading of scans', async t => {
  const mock = await startMockLLM();
  t.after(mock.close);
  const app = await startApp(t);
  await connectCompat(app, mock.url);
  const save = instructions => app.json('PUT', '/api/settings', { instructions });
  assert.equal((await save('x'.repeat(2001))).status, 400);
  assert.equal((await save('  Answer in Hindi.  ')).body.instructions, 'Answer in Hindi.');

  await ask(app.call, { personal: true });
  await ask(app.call, { personal: false });
  const [personal, verbatim] = mock.requests.map(r => r.body.instructions);
  assert.ok(personal.startsWith(SYSTEM.reference) && personal.endsWith('\nAnswer in Hindi.'));
  assert.equal(verbatim, SYSTEM.reference);

  await save('');
  await ask(app.call, { personal: true });
  assert.equal(mock.requests.at(-1).body.instructions, SYSTEM.reference);
});

test('Chat Completions wire: no search tool, no header without a key', async t => {
  const mock = await startMockLLM();
  t.after(mock.close);
  const app = await startApp(t);
  await connectCompat(app, mock.url, 'chat', '');

  const events = await ask(app.call, { webSearch: true });
  assert.deepEqual(kinds(events), ['start', 'delta', 'done']);
  assert.equal(events[0].webSearch, false);
  assert.equal(textOf(events), '**Mock Work**. Mock summary.');
  const [{ body, headers }] = mock.requests;
  assert.equal(headers.authorization, undefined);
  assert.deepEqual(body.messages[0], { role: 'system', content: SYSTEM.reference });
  assert.equal(body.tools, undefined);
});

test('Anthropic wire: capability-gated search, citations and paused turns', async t => {
  const upstream = await startUpstream(t, (request, res, index) => {
    if (request.url.startsWith('/v1/models')) {
      const model = (id, supported) =>
        ({ id, display_name: id.toUpperCase(), capabilities: { server_tools: { web_search: { supported } } } });
      res.end(JSON.stringify({ data: [model('searcher', true), model('plain', false)] }));
      return;
    }
    const results = [1, 2].map(n =>
      ({ type: 'web_search_result', url: `https://r${n}.test`, title: `Result ${n}` }));
    sendEvents(res, [
      { type: 'message_start' },
      { type: 'content_block_start', content_block: { type: 'server_tool_use' } },
      { type: 'content_block_start', content_block: { type: 'web_search_tool_result', content: results } },
      { type: 'ping' },
      { type: 'content_block_delta', delta: { type: 'text_delta', text: 'Hello' } },
      ...(index === 1 ? [{
        type: 'content_block_delta',
        delta: { type: 'citations_delta', citation: { url: 'https://r2.test', title: 'Result 2' } },
      }] : []),
      { type: 'message_delta', delta: { stop_reason: index === 1 ? 'end_turn' : 'pause_turn' } },
      { type: 'message_stop' },
    ]);
  });
  const app = await startApp(t, { upstream: { anthropic: upstream.url } });
  const connected = await app.json('PUT', '/api/providers/anthropic', { key: 'sk-ant-1234' });
  assert.deepEqual(connected.body.anthropic, { connected: true, hint: '1234' });
  assert.equal(connected.body.active, 'anthropic');
  const { body: { models } } = await app.json('GET', '/api/providers/anthropic/models');
  assert.deepEqual(models[0], { id: 'searcher', name: 'SEARCHER' });
  await app.json('PUT', '/api/settings', { models: { anthropic: { quick: 'searcher', deep: 'plain' } } });

  const cited = await ask(app.call, { webSearch: true });
  assert.deepEqual(kinds(cited), ['start', 'status', 'delta', 'sources', 'done']);
  assert.deepEqual(cited.at(-2).sources, [{ url: 'https://r2.test', title: 'Result 2' }]);
  const sent = upstream.requests[1];
  assert.equal(sent.headers['x-api-key'], 'sk-ant-1234');
  assert.equal(sent.headers['anthropic-version'], '2026-10-21');
  assert.equal(sent.body.max_tokens, 700);
  assert.equal(sent.body.tools[0].name, 'web_search');

  const paused = await ask(app.call, { webSearch: true });
  assert.match(textOf(paused), /^Hello\n\n_Search was paused/);
  assert.equal(paused.at(-2).sources.length, 2, 'uncited results are the fallback');

  const plain = await ask(app.call, { tier: 'deep', webSearch: true });
  assert.equal(plain[0].webSearch, false);
  assert.equal(upstream.requests[3].body.tools, undefined);
});

test('pictures reach every wire in its own form', async t => {
  const url = 'data:image/jpeg;base64,/9j/4AAQ';
  const messages = [{ role: 'user', content: [{ type: 'image', url }, { type: 'text', text: 'Read.' }] }];
  const upstream = await startUpstream(t, (request, res) => res.writeHead(400).end());
  const app = await startApp(t, { upstream: { anthropic: upstream.url } });
  const sent = async () => {
    await ask(app.call, { messages });
    return upstream.requests.at(-1).body;
  };

  await connectCompat(app, upstream.url);
  assert.deepEqual((await sent()).input[0].content,
    [{ type: 'input_image', image_url: url, detail: 'high' }, { type: 'input_text', text: 'Read.' }]);
  await connectCompat(app, upstream.url, 'chat');
  assert.deepEqual((await sent()).messages[1].content,
    [{ type: 'image_url', image_url: { url, detail: 'high' } }, { type: 'text', text: 'Read.' }]);
  await app.json('PUT', '/api/providers/anthropic', { key: 'k' });
  await app.json('PUT', '/api/settings',
    { provider: 'anthropic', models: { anthropic: { quick: 'm', deep: 'm' } } });
  assert.deepEqual((await sent()).messages[0].content, [
    { type: 'image', source: { type: 'base64', media_type: 'image/jpeg', data: '/9j/4AAQ' } },
    { type: 'text', text: 'Read.' },
  ]);
});

test('a refused search tool is dropped exactly once', async t => {
  const upstream = await startUpstream(t, (request, res) => {
    if (request.body.tools) sendError(res, 400, { message: 'No tools for you.' });
    else sendEvents(res, [{ type: 'response.output_text.delta', delta: 'ok' },
      { type: 'response.completed', response: { output: [] } }]);
  });
  const app = await startApp(t);
  await connectCompat(app, upstream.url);
  const events = await ask(app.call, { webSearch: true });
  assert.deepEqual(kinds(events), ['start', 'delta', 'done']);
  assert.equal(events[0].webSearch, false);
  assert.equal(upstream.requests.length, 2);
});

test('a 400 without search is reported, not retried', async t => {
  const upstream = await startUpstream(t, (request, res) =>
    sendError(res, 400, { type: 'invalid_request_error', code: null, message: 'Bad model.' },
      { 'x-request-id': 'req_1' }));
  const app = await startApp(t);
  await connectCompat(app, upstream.url);
  assert.deepEqual(await ask(app.call), [{
    type: 'error', code: 'invalid_request_error', message: 'Bad model.', status: 400,
    requestId: 'req_1', action: null,
  }]);
  assert.equal(upstream.requests.length, 1);
});

test('ChatGPT usage limits lead to the usage page', async t => {
  const upstream = await startUpstream(t, (request, res) =>
    sendError(res, 429, { code: 'subscription_sharing_usage_limit_exceeded', message: 'Limit.' }));
  const app = await startApp(t, { upstream: { openaiApi: `${upstream.url}/v1` } });
  updateSecrets(app.home, secrets => {
    secrets.chatgpt = {
      clientId: 'oaiapp_1', accessToken: 'at', refreshToken: 'rt', expiresAt: Date.now() + 3_600_000,
      scopes: ['chatgpt.tokens.use.direct'],
    };
  });
  await app.json('PUT', '/api/settings',
    { provider: 'chatgpt', models: { chatgpt: { quick: 'm', deep: 'm' } } });
  const [error] = await ask(app.call);
  assert.deepEqual([error.status, error.action], [429, 'manage_usage']);
  assert.equal(upstream.requests[0].headers.authorization, 'Bearer at');
});

test('a hostile endpoint can neither redirect a request nor flood the server or the log', async t => {
  const reached = [];
  const other = await startUpstream(t, (request, res) => { reached.push(request); res.end('{}'); });
  const endless = (res, chunk) => {
    const more = () => { while (!res.destroyed && res.write(chunk)); };
    res.on('drain', more);
    more();
  };
  const upstream = await startUpstream(t, (request, res, index) => {
    if (index === 0) res.writeHead(307, { Location: `${other.url}/v1/responses` }).end();
    else if (index === 1) endless(res.writeHead(400), 'x'.repeat(10_000));
    else if (index === 2) endless(res.writeHead(200), `data: ${'x'.repeat(10_000)}\n`);
    else sendError(res, 400, { code: 'bad\n\u001b[2Jcode', message: 'm'.repeat(5000) });
  });
  const app = await startApp(t);
  await connectCompat(app, upstream.url);
  assert.equal((await ask(app.call)).at(-1).code, 'network');
  assert.equal(reached.length, 0, 'the key and the text stay with the endpoint');
  assert.equal((await ask(app.call)).at(-1).code, 'http_400');
  assert.equal((await ask(app.call)).at(-1).code, 'interrupted');
  const last = (await ask(app.call)).at(-1);
  assert.deepEqual([last.code, last.message.length], ['failed', 500]);
});

test('broken streams and unreachable servers become error events', async t => {
  const upstream = await startUpstream(t, (request, res, index) => {
    if (index === 0) {
      sendEvents(res, [{ type: 'response.output_text.delta', delta: 'half' }]);
      return;
    }
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    res.write('data: {"type":"response.output_text.delta","delta":"half"}\n\n',
      () => setTimeout(() => res.destroy(), 20));
  });
  const app = await startApp(t);
  await connectCompat(app, upstream.url);
  for (const how of ['ended early', 'socket reset']) {
    const events = await ask(app.call);
    assert.deepEqual(kinds(events), ['start', 'delta', 'error'], how);
    assert.equal(events.at(-1).code, 'interrupted', how);
  }
  await connectCompat(app, 'http://127.0.0.1:1');
  const [error] = await ask(app.call);
  assert.deepEqual([error.code, error.message], ['network', 'Could not reach 127.0.0.1:1.']);
});

test('leaving the page stops the upstream request', async t => {
  let closed;
  const upstreamClosed = new Promise(resolve => { closed = resolve; });
  const upstream = await startUpstream(t, (request, res) => {
    res.on('close', closed);
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    res.write('data: {"type":"response.output_text.delta","delta":"a"}\n\n');
  });
  const app = await startApp(t);
  await connectCompat(app, upstream.url);
  const abort = new AbortController();
  const response = await fetch(`${app.origin}/api/llm/stream`, {
    method: 'POST', headers: { ...app.asPage, 'Content-Type': 'application/json' },
    body: JSON.stringify(llmRequest()), signal: abort.signal,
  });
  await response.body.getReader().read();
  abort.abort();
  await upstreamClosed;
});

test('keys stay on the server and follow their base URL', async t => {
  const app = await startApp(t);
  const connect = body => app.json('PUT', '/api/providers/compat', body);
  const first = await connect({ baseUrl: 'https://one.test/v1/', apiStyle: 'responses', key: 'sk-abcdef' });
  assert.deepEqual(first.body.compat,
    { connected: true, baseUrl: 'https://one.test/v1', apiStyle: 'responses', hint: 'cdef' });
  assert.ok(!JSON.stringify(first.body).includes('sk-abcdef'));
  assert.equal(fs.statSync(path.join(app.home, 'credentials.json')).mode & 0o777, 0o600);

  const restyled = await connect({ baseUrl: 'https://one.test/v1', apiStyle: 'chat' });
  assert.deepEqual([restyled.body.compat.apiStyle, restyled.body.compat.hint], ['chat', 'cdef']);
  const moved = await connect({ baseUrl: 'https://two.test/v1', apiStyle: 'chat' });
  assert.equal(moved.body.compat.hint, '');
  for (const baseUrl of ['ftp://x', 'https://user:pass@one.test/v1', 'https://one.test/v1?key=1']) {
    assert.equal((await connect({ baseUrl, apiStyle: 'chat' })).status, 400, baseUrl);
  }
  const plain = key => connect({ baseUrl: 'http://one.test/v1', apiStyle: 'chat', key });
  assert.deepEqual([(await plain('sk-abcdef')).status, (await plain('')).status], [400, 200],
    'a key never travels unencrypted');
  assert.equal((await connect({ baseUrl: 'http://localhost:1/v1', apiStyle: 'chat', key: 'k\nX: y' })).status, 400);
  assert.equal((await connect({ baseUrl: 'http://localhost:1/v1', apiStyle: 'chat', key: 'k' })).status, 200);

  assert.equal((await app.json('PUT', '/api/settings', { provider: 'openrouter' })).status, 400);
  const removed = await app.json('DELETE', '/api/providers/compat');
  assert.deepEqual([removed.body.active, removed.body.compat.connected], [null, false]);
});

test('malformed requests are refused before any provider is called', async t => {
  const { json } = await startApp(t);
  const status = async fields => (await json('POST', '/api/llm/stream', llmRequest(fields))).status;
  assert.equal(await status({ tier: 'huge' }), 400);
  assert.equal(await status({ messages: [{ role: 'system', content: 'x' }] }), 400);
  assert.equal(await status({ maxTokens: 100_000 }), 400);
  assert.equal(await status({ messages: [{ role: 'user', content: 'x'.repeat(400_001) }] }), 413);
  const parts = (...content) => status({ messages: [{ role: 'user', content }] });
  assert.equal(await parts(), 400);
  assert.equal(await parts({ type: 'image', url: 'https://example.org/x.png' }), 400);
  assert.equal(await parts({ type: 'image', url: 'data:image/svg+xml;base64,AAAA' }), 400);
  assert.equal(await parts({ type: 'text', text: 'x'.repeat(400_001) }), 413);
});
