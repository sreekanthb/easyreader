import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { accessCookie } from '../../server/auth/access.mjs';
import { createApp, listen } from '../../server/main.mjs';

export const fixture = name =>
  fs.readFileSync(new URL(`../fixtures/${name}`, import.meta.url));

export function tempHome(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'easyreader-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  return home;
}

/** Boots the app on a free port with an empty library, and tears it down after the test. */
export async function startApp(t, { home = tempHome(t), upstream } = {}) {
  const app = createApp({ home, upstream, log: () => {} });
  const { origin } = await listen(app, 0);
  t.after(() => {
    app.server.closeAllConnections();
    app.server.close();
    app.ctx.store.close();
  });

  /** What the app's own page sends along. */
  const asPage = { Origin: origin, Cookie: accessCookie(app.ctx).split(';')[0] };

  const call = (method, url, body, headers = {}) => fetch(origin + url, {
    method,
    redirect: 'manual',
    headers: {
      ...asPage,
      ...(body !== undefined && { 'Content-Type': 'application/json' }),
      ...headers,
    },
    body: body === undefined || Buffer.isBuffer(body) ? body : JSON.stringify(body),
  });
  const json = async (method, url, body) => {
    const response = await call(method, url, body);
    return { status: response.status, body: await response.json() };
  };
  const upload = async name => {
    const response = await call('POST', '/api/papers', fixture(name), {
      'Content-Type': 'application/pdf', 'X-File-Name': encodeURIComponent(name),
    });
    return { status: response.status, body: await response.json() };
  };
  return { app, ctx: app.ctx, home, origin, asPage, call, json, upload };
}

/** A document body for `PUT /api/papers/:id/doc`. */
export const doc = (fields = {}) => ({
  numPages: 1, title: 'Untitled', authors: [], abstract: '', pages: [''],
  sections: [], references: [], ...fields,
});

/** A complete card for `store.putCard`. */
export const card = (fields = {}) => ({
  paperId: null, kind: 'explain', subject: '', variant: '', text: '', data: {}, sources: [],
  library: [], verified: false, page: null, parentKey: null, provider: '', model: '', ...fields,
});
