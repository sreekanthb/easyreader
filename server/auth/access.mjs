// The key that lets a browser use this server. The origin check in main.mjs stops other websites;
// this stops other users and programs on the same computer, which can send any header they like.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

const YEAR_S = 365 * 24 * 3600;

const sha256 = text => crypto.createHash('sha256').update(text).digest();
export const randomToken = () => crypto.randomBytes(32).toString('base64url');
export const sameSecret = (a, b) => crypto.timingSafeEqual(sha256(a), sha256(b));

/** The key of this library; created on first use and readable only by its owner. */
export function readAccessKey(home) {
  const file = path.join(home, 'access-key');
  try {
    const key = fs.readFileSync(file, 'utf8').trim();
    if (key.length >= 43) return key;
    fs.rmSync(file);
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
  const key = randomToken();
  fs.writeFileSync(file, key, { mode: 0o600, flag: 'wx' });
  return key;
}

/** Cookies are shared by all ports of a host, so the name tells the servers apart. */
const cookieName = ctx => `access-${ctx.port}`;

/** The headers that let a browser in; Strict keeps the cookie off requests other sites cause. */
export const accessCookie = ctx =>
  `${cookieName(ctx)}=${ctx.accessKey}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${YEAR_S}`;

export function hasAccess(ctx, req) {
  const prefix = `${cookieName(ctx)}=`;
  const cookie = (req.headers.cookie ?? '').split(/;\s*/).find(part => part.startsWith(prefix));
  return cookie !== undefined && sameSecret(cookie.slice(prefix.length), ctx.accessKey);
}
