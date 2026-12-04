import { spawnSync } from 'node:child_process';
import { KEYCHAIN_SERVICE as SVC, GITLAB, GITLAB_CLIENT_ID } from './paths.mjs';

const storeScript = (svc, host, secret) =>
  `add-generic-password -U -s "${svc}" -a "${host}" -w "${secret}"\n`;

export function setToken(host, secret) {
  if (secret.includes('\n') || secret.includes('\r')) {
    throw new Error('refusing to store a token with unsafe characters');
  }
  if (process.platform === 'darwin') {
    const escaped = secret.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
    const r = spawnSync('/usr/bin/security', ['-i'], {
      input: storeScript(SVC, host, escaped), encoding: 'utf8',
    });
    if (r.status !== 0) throw new Error(`security failed: ${r.stderr?.trim()}`);
  } else if (process.platform === 'linux') {
    const r = spawnSync('secret-tool', ['store', '--label=how-many-prompts',
      'service', SVC, 'account', host], { input: secret, encoding: 'utf8' });
    if (r.status !== 0) throw new Error(`secret-tool failed: ${r.stderr?.trim()}`);
  } else {
    throw new Error("Token storage isn't supported on this OS yet.");
  }
}

export function getTokenRaw(host) {
  if (process.platform === 'darwin') {
    const r = spawnSync('/usr/bin/security',
      ['find-generic-password', '-s', SVC, '-a', host, '-w'], { encoding: 'utf8' });
    return r.status === 0 ? r.stdout.trimEnd() : null;
  }
  if (process.platform === 'linux') {
    const r = spawnSync('secret-tool', ['lookup', 'service', SVC, 'account', host],
      { encoding: 'utf8' });
    return r.status === 0 ? r.stdout : null;
  }
  return null;
}

export function deleteToken(host) {
  if (process.platform === 'darwin') {
    spawnSync('/usr/bin/security',
      ['delete-generic-password', '-s', SVC, '-a', host], { encoding: 'utf8' });
  } else if (process.platform === 'linux') {
    spawnSync('secret-tool', ['clear', 'service', SVC, 'account', host],
      { encoding: 'utf8' });
  }
}

async function refreshGitlab(saved) {
  const res = await fetch(`${GITLAB}/oauth/token`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' },
    body: new URLSearchParams({
      grant_type: 'refresh_token',
      client_id: GITLAB_CLIENT_ID,
      refresh_token: saved.refresh_token,
    }),
  });
  if (!res.ok) return null;
  const t = await res.json();
  const next = {
    access_token: t.access_token,
    refresh_token: t.refresh_token ?? saved.refresh_token,
    expires_at: Date.now() + (t.expires_in ?? 7200) * 1000,
  };
  setToken('gitlab', JSON.stringify(next));
  return next.access_token;
}

export async function getToken(host) {
  const raw = getTokenRaw(host);
  if (!raw) return null;
  let saved;
  try {
    saved = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!saved.access_token) return null;
  if (host === 'gitlab' && saved.expires_at && saved.expires_at - Date.now() < 60_000) {
    return refreshGitlab(saved);
  }
  return saved.access_token;
}
