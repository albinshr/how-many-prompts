import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { isIP } from 'node:net';

const e = process.env;

export const HOME = e.HMP_HOME ?? path.join(os.homedir(), '.how-many-prompts');
export const GITHUB_API = e.HMP_GITHUB_API ?? 'https://api.github.com';
export const GITHUB_WEB = e.HMP_GITHUB_WEB ?? 'https://github.com';
const DEFAULT_GITHUB_CLIENT_ID = 'Ov23liwxihVIb1Kt63F8';
export const GITHUB_CLIENT_ID = e.HMP_GITHUB_CLIENT_ID ?? DEFAULT_GITHUB_CLIENT_ID;
export const KEYCHAIN_SERVICE = e.HMP_KEYCHAIN_SERVICE ?? 'how-many-prompts';
export const NO_SYNC = e.HMP_NO_SYNC === '1';
export const NO_BROWSER = e.HMP_NO_BROWSER === '1';
export const ALLOW_INSECURE_HTTP = e.HMP_ALLOW_INSECURE_HTTP === '1';
export const DEVICE_POLL_MS = Number.isFinite(Number(e.HMP_DEVICE_POLL_MS)) && Number(e.HMP_DEVICE_POLL_MS) > 0
  ? Number(e.HMP_DEVICE_POLL_MS) : null;

export const file = name => path.join(HOME, name);

export function ensureHome() {
  fs.mkdirSync(HOME, { recursive: true, mode: 0o700 });
  if (process.platform !== 'win32') fs.chmodSync(HOME, 0o700);
}

export function insecureHttpUrl(raw) {
  let url;
  try { url = new URL(raw); } catch { return false; }
  const host = url.hostname.toLowerCase();
  const loopback = host === 'localhost' || host === '[::1]' || (isIP(host) === 4 && host.startsWith('127.'));
  return url.protocol === 'http:' && !loopback && !ALLOW_INSECURE_HTTP;
}

export function serverUrl() {
  if (e.HMP_SERVER) return e.HMP_SERVER;
  try {
    const cfg = JSON.parse(fs.readFileSync(file('config.json'), 'utf8'));
    if (cfg.server) return cfg.server;
  } catch {}
  return 'https://howmanyprompts.dev';
}

export function readJson(name, fallback) {
  try {
    return JSON.parse(fs.readFileSync(file(name), 'utf8'));
  } catch {
    return fallback;
  }
}

export function writeJson(name, value) {
  ensureHome();
  fs.writeFileSync(file(name), JSON.stringify(value));
}
