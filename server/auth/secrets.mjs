import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export class AuthError extends Error {
  constructor(code, message = code) {
    super(message);
    this.code = code;
  }
}

const fileIn = home => path.join(home, 'credentials.json');

function write(home, secrets) {
  const file = fileIn(home);
  const temporary = `${file}.${process.pid}.tmp`;
  fs.rmSync(temporary, { force: true });
  fs.writeFileSync(temporary, JSON.stringify(secrets, null, 2), { mode: 0o600, flag: 'wx' });
  fs.renameSync(temporary, file);
}

/** `{hostId, chatgpt, openrouter, anthropic, compat}`; the host id is created on first use. */
export function readSecrets(home) {
  let secrets = {};
  try {
    secrets = JSON.parse(fs.readFileSync(fileIn(home), 'utf8'));
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
  if (!secrets.hostId) {
    secrets.hostId = `urn:uuid:${crypto.randomUUID()}`;
    write(home, secrets);
  }
  return secrets;
}

/** Applies `mutator` to the stored secrets and saves them. */
export function updateSecrets(home, mutator) {
  const secrets = readSecrets(home);
  mutator(secrets);
  write(home, secrets);
}

// The active provider is always a connected one, or null.

export function markConnected(ctx, provider) {
  if (ctx.store.getSetting('provider', null) === null) ctx.store.setSetting('provider', provider);
}

export function markDisconnected(ctx, provider) {
  if (ctx.store.getSetting('provider', null) === provider) ctx.store.setSetting('provider', null);
}
