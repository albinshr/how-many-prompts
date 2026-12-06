import { execFileSync } from 'node:child_process';
import { GITHUB_API, readJson, writeJson, insecureHttpUrl } from './paths.mjs';

const CACHE_MS = 24 * 3600 * 1000;

function git(args, cwd) {
  return execFileSync('git', args, { cwd, encoding: 'utf8', timeout: 2000 }).trim();
}

export function parseRemote(url) {
  url = url.trim();
  let m;
  if ((m = url.match(/^[\w.-]+@([\w.-]+):(.+)$/))) {
    return { host: m[1].toLowerCase(), path: clean(m[2]) };
  }
  if ((m = url.match(/^ssh:\/\/(?:[^@/]*@)?([\w.-]+)(?::\d+)?\/(.+)$/))) {
    return { host: m[1].toLowerCase(), path: clean(m[2]) };
  }
  if ((m = url.match(/^https?:\/\/(?:[^@/]*@)?([\w.-]+)\/(.+)$/))) {
    return { host: m[1].toLowerCase(), path: clean(m[2]) };
  }
  return null;
}

const clean = p => p.replace(/\.git\/?$/, '').replace(/\/$/, '');

export async function resolveProject(cwd) {
  let top;
  try {
    top = git(['-C', cwd, 'rev-parse', '--show-toplevel'], cwd);
  } catch {
    return { hold: true };
  }
  let remote;
  try {
    remote = git(['-C', top, 'remote', 'get-url', 'origin'], top);
  } catch {
    return { hold: true };
  }
  const parsed = parseRemote(remote);
  if (!parsed) return { hold: true };
  if (parsed.host !== 'github.com') return { unsupported: true, name: parsed.path };

  const key = `${parsed.host}:${parsed.path.toLowerCase()}`;
  const store = readJson('projects.json', { remotes: {} });
  const cached = store.remotes[key];
  if (cached && Date.now() - cached.at < CACHE_MS) return cached;

  const result = await lookupGithub(parsed.path);
  if (!result) return { hold: true };
  result.at = Date.now();
  store.remotes[key] = result;
  writeJson('projects.json', store);
  return result;
}

async function lookupGithub(path) {
  if (insecureHttpUrl(GITHUB_API)) return null;
  try {
    const res = await fetch(`${GITHUB_API}/repos/${path}`, {
      headers: { 'User-Agent': 'how-many-prompts', Accept: 'application/vnd.github+json' },
    });
    if (res.status === 404) return { unsupported: true, name: path };
    if (!res.ok) return null;
    const repo = await res.json();
    if (repo.private) return { unsupported: true, name: repo.full_name ?? path };
    return { project: `github:${repo.id}`, name: repo.full_name };
  } catch {
    return null;
  }
}
