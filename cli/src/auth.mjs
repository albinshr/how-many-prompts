import fs from 'node:fs';
import { spawnSync } from 'node:child_process';
import { KEYCHAIN_SERVICE as SVC, GITHUB_WEB, GITHUB_CLIENT_ID, file, ensureHome, insecureHttpUrl } from './paths.mjs';

const HOST = 'github';
if (/[\r\n]/.test(SVC)) throw new Error('HMP_KEYCHAIN_SERVICE must not contain newlines');
const securityEscape = value => String(value).replace(/\\/g, '\\\\').replace(/"/g, '\\"');
const storeScript = secret =>
  `add-generic-password -U -s "${securityEscape(SVC)}" -a "${HOST}" -w "${securityEscape(secret)}"\n`;

const tokenFile = () => file(`${SVC.replace(/[^a-z0-9_.-]/gi, '_')}-${HOST}.token`);

const protectScript = `
[Console]::OutputEncoding = [Text.Encoding]::UTF8;
Add-Type -AssemblyName System.Security;
$secret = [Console]::In.ReadToEnd();
$bytes = [Text.Encoding]::UTF8.GetBytes($secret);
$protected = [Security.Cryptography.ProtectedData]::Protect($bytes, $null, [Security.Cryptography.DataProtectionScope]::CurrentUser);
[Console]::Out.Write([Convert]::ToBase64String($protected));
`;

const unprotectScript = `
[Console]::OutputEncoding = [Text.Encoding]::UTF8;
Add-Type -AssemblyName System.Security;
$protected = [Convert]::FromBase64String([Console]::In.ReadToEnd());
$bytes = [Security.Cryptography.ProtectedData]::Unprotect($protected, $null, [Security.Cryptography.DataProtectionScope]::CurrentUser);
[Console]::Out.Write([Text.Encoding]::UTF8.GetString($bytes));
`;

function powershell(script, input) {
  return spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script],
    { input, encoding: 'utf8' });
}

function setTokenFile(secret) {
  ensureHome();
  fs.writeFileSync(tokenFile(), secret, { mode: 0o600 });
  fs.chmodSync(tokenFile(), 0o600);
}

function getTokenFile() {
  try { return fs.readFileSync(tokenFile(), 'utf8'); } catch { return null; }
}

function deleteTokenFile() {
  fs.rmSync(tokenFile(), { force: true });
}

function setTokenWindows(secret) {
  const r = powershell(protectScript, secret);
  if (r.status !== 0 || !r.stdout.trim()) throw new Error(`credential protection failed: ${r.stderr?.trim()}`);
  setTokenFile(r.stdout.trim());
}

function getTokenWindows() {
  const encrypted = getTokenFile();
  if (!encrypted) return null;
  const r = powershell(unprotectScript, encrypted);
  return r.status === 0 ? r.stdout.trimEnd() : null;
}

export function setToken(secret) {
  if (secret.includes('\n') || secret.includes('\r')) {
    throw new Error('refusing to store a token with unsafe characters');
  }
  if (process.platform === 'darwin') {
    const r = spawnSync('/usr/bin/security', ['-i'], {
      input: storeScript(secret), encoding: 'utf8',
    });
    if (r.status !== 0) throw new Error(`security failed: ${r.stderr?.trim()}`);
  } else if (process.platform === 'linux') {
    const r = spawnSync('secret-tool', ['store', '--label=how-many-prompts',
      'service', SVC, 'account', HOST], { input: secret, encoding: 'utf8' });
    if (r.status !== 0) {
      if (process.env.HMP_ALLOW_FILE_TOKEN !== '1') {
        throw new Error('Linux Secret Service is unavailable. Install/configure secret-tool, or set HMP_ALLOW_FILE_TOKEN=1 to accept a user-only plaintext fallback file.');
      }
      setTokenFile(secret);
    }
  } else if (process.platform === 'win32') {
    setTokenWindows(secret);
  } else {
    throw new Error("Token storage isn't supported on this OS yet.");
  }
}

export function getTokenRaw() {
  if (process.platform === 'darwin') {
    const r = spawnSync('/usr/bin/security',
      ['find-generic-password', '-s', SVC, '-a', HOST, '-w'], { encoding: 'utf8' });
    return r.status === 0 ? r.stdout.trimEnd() : null;
  }
  if (process.platform === 'linux') {
    const r = spawnSync('secret-tool', ['lookup', 'service', SVC, 'account', HOST],
      { encoding: 'utf8' });
    return r.status === 0 ? r.stdout : getTokenFile();
  }
  if (process.platform === 'win32') return getTokenWindows();
  return null;
}

export function deleteToken() {
  if (process.platform === 'darwin') {
    spawnSync('/usr/bin/security',
      ['delete-generic-password', '-s', SVC, '-a', HOST], { encoding: 'utf8' });
  } else if (process.platform === 'linux') {
    spawnSync('secret-tool', ['clear', 'service', SVC, 'account', HOST],
      { encoding: 'utf8' });
    deleteTokenFile();
  } else if (process.platform === 'win32') {
    deleteTokenFile();
  }
}

async function refreshGithub(saved) {
  if (!saved.refresh_token) return null;
  if (insecureHttpUrl(GITHUB_WEB)) return null;
  let res;
  try {
    res = await fetch(`${GITHUB_WEB}/login/oauth/access_token`, {
      method: 'POST',
      redirect: 'error',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' },
      body: new URLSearchParams({
        grant_type: 'refresh_token',
        client_id: GITHUB_CLIENT_ID,
        refresh_token: saved.refresh_token,
      }),
    });
  } catch {
    return null;
  }
  if (!res.ok) return null;
  const t = await res.json();
  if (!t.access_token) return null;
  const next = {
    access_token: t.access_token,
    refresh_token: t.refresh_token ?? saved.refresh_token,
  };
  if (t.expires_in) next.expires_at = Date.now() + t.expires_in * 1000;
  setToken(JSON.stringify(next));
  return next.access_token;
}

export async function getToken() {
  const raw = getTokenRaw();
  if (!raw) return null;
  let saved;
  try {
    saved = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!saved.access_token) return null;
  if (saved.expires_at && saved.expires_at - Date.now() < 60_000) {
    return refreshGithub(saved);
  }
  return saved.access_token;
}
