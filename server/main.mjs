import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { handleApi } from './api.mjs';
import { HttpError, sendJson } from './http.mjs';
import { serveStatic } from './static.mjs';
import { openStore } from './store.mjs';

const HOST = '127.0.0.1';

export function createApp({ home, upstream = {}, log = console.log }) {
  fs.mkdirSync(path.join(home, 'papers'), { recursive: true, mode: 0o700 });
  const ctx = {
    home,
    port: 0,
    origin: '',
    store: openStore(home),
    upstream: {
      openaiAuth: process.env.RPWA_OPENAI_AUTH ?? 'https://auth.openai.com',
      openaiApi: process.env.RPWA_OPENAI_API ?? 'https://api.openai.com/v1',
      openrouter: process.env.RPWA_OPENROUTER ?? 'https://openrouter.ai',
      anthropic: process.env.RPWA_ANTHROPIC ?? 'https://api.anthropic.com',
      ...upstream,
    },
    pending: { chatgpt: null, openrouter: null },
    log,
  };
  const server = http.createServer((req, res) => handle(ctx, req, res));
  return { server, ctx };
}

export function listen(app, port) {
  return new Promise((resolve, reject) => {
    app.server.once('error', reject);
    app.server.listen(port, HOST, () => {
      app.server.off('error', reject);
      app.ctx.port = app.server.address().port;
      app.ctx.origin = `http://${HOST}:${app.ctx.port}`;
      resolve({ origin: app.ctx.origin });
    });
  });
}

async function handle(ctx, req, res) {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'no-referrer');
  try {
    // A foreign Host header means DNS rebinding: refuse before looking at anything else.
    if (req.headers.host !== `${HOST}:${ctx.port}`) {
      if (req.headers.host === `localhost:${ctx.port}` && req.method === 'GET') {
        res.writeHead(308, { Location: ctx.origin + req.url }).end();
      } else {
        res.writeHead(421).end();
      }
      return;
    }

    const url = URL.parse(ctx.origin + req.url);
    if (!url) throw new HttpError(400, 'bad_request', 'The request target is not valid.');
    const isApi = url.pathname.startsWith('/api/');
    const guarded = isApi || (url.pathname.startsWith('/auth/') && req.method !== 'GET');
    if (guarded && req.headers['sec-fetch-site'] !== 'same-origin' && req.headers.origin !== ctx.origin) {
      throw new HttpError(403, 'forbidden_origin', 'Cross-origin requests are not allowed.');
    }

    if (await handleApi(ctx, req, res, url)) return;
    if (isApi) throw new HttpError(404, 'not_found', 'No such endpoint.');
    serveStatic(req, res, url.pathname);
  } catch (error) {
    const known = error instanceof HttpError;
    if (!known) console.error(error);
    if (res.headersSent) res.destroy();
    else if (known) sendJson(res, error.status, { error: { code: error.code, message: error.message } });
    else sendJson(res, 500, { error: { code: 'internal', message: 'Internal server error.' } });
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  const home = process.env.RPWA_HOME ?? path.join(os.homedir(), '.readpaperswithai');
  const port = Number(process.env.RPWA_PORT ?? 7272);
  try {
    const { origin } = await listen(createApp({ home }), port);
    console.log(`Read Papers with AI → ${origin}`);
  } catch (error) {
    if (error.code !== 'EADDRINUSE') throw error;
    console.error(`Port ${port} is in use. Set RPWA_PORT to another port.`);
    process.exit(1);
  }
}
