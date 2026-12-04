import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import { GITHUB_API, GITLAB, readJson, writeJson } from './paths.mjs';
import { getToken } from './auth.mjs';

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

function projects() {
  return readJson('projects.json', { remotes: {} });
}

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
  const key = `${parsed.host}:${parsed.path.toLowerCase()}`;

  const store = projects();
  const cached = store.remotes[key];
  if (cached && Date.now() - cached.at < CACHE_MS) return cached;

  let result;
  if (parsed.host === 'github.com') {
    result = await lookupGithub(parsed.path, key);
  } else if (parsed.host === 'gitlab.com') {
    result = await lookupGitlab(parsed.path, key);
  } else {
    if (!store.pids?.[key]) {
      (store.pids ??= {})[key] = `p_${[...crypto.randomBytes(24)]
        .map(b => 'abcdefghijklmnopqrstuvwxyz0123456789'[b % 36]).join('')}`;
    }
    result = { project: store.pids[key], name: parsed.path, private: true, unverified: true };
  }
  if (!result || result.hold) return { hold: true };
  result.at = Date.now();
  store.remotes[key] = result;
  writeJson('projects.json', store);
  return result;
}

async function lookupGithub(path, key) {
  try {
    const token = await getToken("github");
    const headers = { 'User-Agent': 'how-many-prompts', Accept: 'application/vnd.github+json' };
    if (token) headers.Authorization = `Bearer ${token}`;
    const res = await fetch(`${GITHUB_API}/repos/${path}`, { headers });
    if (!res.ok) return { hold: true };
    const repo = await res.json();
    return { project: `github:${repo.id}`, name: repo.full_name, private: repo.private };
  } catch {
    return { hold: true };
  }
}

async function lookupGitlab(path) {
  try {
    const token = await getToken('gitlab');
    const headers = {};
    if (token) headers.Authorization = `Bearer ${token}`;
    const res = await fetch(`${GITLAB}/api/v4/projects/${encodeURIComponent(path)}`, { headers });
    if (!res.ok) return { hold: true };
    const p = await res.json();
    return { project: `gitlab:${p.id}`, name: p.path_with_namespace, private: p.visibility !== 'public' };
  } catch {
    return { hold: true };
  }
}
