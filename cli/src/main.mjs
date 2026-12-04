import fs from 'node:fs';
import { spawn } from 'node:child_process';
import { track } from './track.mjs';
import { runSync } from './sync.mjs';
import { resolveProject } from './project.mjs';
import { getToken, setToken } from './auth.mjs';
import { installHooks, uninstallHooks } from './install.mjs';
import { backfill } from './backfill.mjs';
import { HOME, file, ensureHome, serverUrl, readJson, writeJson,
  GITHUB_API, GITHUB_WEB, GITLAB, GITHUB_CLIENT_ID, GITLAB_CLIENT_ID,
  DEVICE_POLL_MS,
} from './paths.mjs';

const sleep = ms => new Promise(r => setTimeout(r, ms));

async function postForm(url, params) {
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' },
    body: new URLSearchParams(params),
  });
  return res.json();
}

function openBrowser(url) {
  const cmd = process.platform === 'darwin' ? 'open'
    : process.platform === 'linux' ? 'xdg-open' : null;
  if (cmd) try { spawn(cmd, [url], { stdio: 'ignore' }).unref(); } catch {}
}

async function deviceLogin(host, startUrl, pollUrl, clientId, extra = {}) {
  const start = await postForm(startUrl, { client_id: clientId, ...extra });
  if (!start.device_code) {
    throw new Error(`Could not start ${host} sign-in: ${start.error ?? 'no device code'}`);
  }
  console.log(`Open ${start.verification_uri} and enter ${start.user_code}`);
  openBrowser(start.verification_uri);
  let interval = DEVICE_POLL_MS ?? (start.interval ?? 5) * 1000;
  const deadline = Date.now() + (start.expires_in ?? 900) * 1000;
  while (Date.now() < deadline) {
    await sleep(interval);
    const t = await postForm(pollUrl, {
      client_id: clientId,
      device_code: start.device_code,
      grant_type: 'urn:ietf:params:oauth:grant-type:device_code',
    });
    if (t.access_token) {
      const saved = { access_token: t.access_token };
      if (t.refresh_token) saved.refresh_token = t.refresh_token;
      if (t.expires_in) saved.expires_at = Date.now() + t.expires_in * 1000;
      setToken(host, JSON.stringify(saved));
      return;
    }
    if (t.error === 'authorization_pending') continue;
    if (t.error === 'slow_down') { interval += 5000; continue; }
    if (t.error === 'expired_token') throw new Error('Sign-in expired. Run hmp login again.');
    if (t.error === 'access_denied') throw new Error('Sign-in was denied.');
    if (t.error) throw new Error(`Sign-in failed: ${t.error}`);
  }
  throw new Error('Sign-in expired. Run hmp login again.');
}

async function login(host = 'github', { soft = false } = {}) {
  try {
    ensureHome();
    if (process.env.HMP_SERVER) {
      writeJson('config.json', { ...readJson('config.json', {}), server: process.env.HMP_SERVER });
    }
    if (host === 'github') {
      if (!GITHUB_CLIENT_ID) throw new Error("GitHub sign-in isn't configured in this build yet.");
      await deviceLogin('github', `${GITHUB_WEB}/login/device/code`,
        `${GITHUB_WEB}/login/oauth/access_token`, GITHUB_CLIENT_ID);
      const token = await getToken('github');
      const res = await fetch(`${GITHUB_API}/user`, {
        headers: { Authorization: `Bearer ${token}`, 'User-Agent': 'how-many-prompts' },
      });
      const me = res.ok ? await res.json() : {};
      console.log(`Signed in as ${me.login ?? '?'}`);
    } else if (host === 'gitlab') {
      if (!GITLAB_CLIENT_ID) throw new Error("GitLab sign-in isn't configured in this build yet.");
      await deviceLogin('gitlab', `${GITLAB}/oauth/authorize_device`,
        `${GITLAB}/oauth/token`, GITLAB_CLIENT_ID, { scope: 'read_api' });
      console.log('Signed in.');
    } else {
      throw new Error(`Unknown host: ${host}`);
    }
    return true;
  } catch (e) {
    console.log(e.message);
    if (!soft) process.exit(1);
    return false;
  }
}

async function publish() {
  const proj = await resolveProject(process.cwd());
  if (proj.hold || !proj.project) {
    console.log('Could not resolve this repo to a project. Is it a git repo with an origin?');
    process.exit(1);
  }
  const host = proj.project.startsWith('gitlab:') ? 'gitlab' : 'github';
  if (!(await getToken(host))) {
    console.log(`Run \`hmp login ${host}\` first.`);
    process.exit(1);
  }
  ensureHome();
  const state = readJson('state.json', { published: [], ignored: [] });
  if (!state.published.includes(proj.project)) state.published.push(proj.project);
  writeJson('state.json', state);

  const rest = [];
  let moved = 0;
  try {
    for (const line of fs.readFileSync(file('local.jsonl'), 'utf8').split('\n')) {
      if (!line) continue;
      const e = JSON.parse(line);
      if (e.project === proj.project) {
        fs.appendFileSync(file('queue.jsonl'), line + '\n');
        moved++;
      } else {
        rest.push(line);
      }
    }
  } catch {}
  fs.writeFileSync(file('local.jsonl'), rest.length ? rest.join('\n') + '\n' : '');

  await runSync({ wait: true });
  console.log(`Published ${proj.name ?? proj.project}: ${moved} ${moved === 1 ? 'prompt' : 'prompts'} queued for upload.`);
}

function badgeUrl(proj, server) {
  return proj.project.startsWith('p_')
    ? `${server}/p/${proj.project}`
    : `${server}/${proj.project.split(':')[0]}/${proj.name}`;
}

const readEvents = f => {
  try {
    return fs.readFileSync(file(f), 'utf8').split('\n').filter(Boolean)
      .map(l => { try { return JSON.parse(l); } catch { return null; } })
      .filter(Boolean);
  } catch {
    return [];
  }
};

async function status() {
  const proj = await resolveProject(process.cwd());
  if (proj.hold || !proj.project) {
    console.log('Could not resolve this repo to a project. Is it a git repo with an origin?');
    process.exit(0);
  }
  ensureHome();
  const state = readJson('state.json', { published: [], ignored: [] });

  const waitingIds = new Set();
  const files = ['queue.jsonl', 'held.jsonl',
    ...fs.readdirSync(HOME).filter(f => f.startsWith('pending-'))];
  const byCwd = new Map();
  for (const f of files) {
    for (const e of readEvents(f)) {
      if (e.project === proj.project || e.cwd === process.cwd()) {
        waitingIds.add(e.turn_id);
        continue;
      }
      (byCwd.get(e.cwd) ?? byCwd.set(e.cwd, []).get(e.cwd)).push(e.turn_id);
    }
  }
  for (const [cwd, ids] of byCwd) {
    const p2 = await resolveProject(cwd);
    if (!p2.hold && p2.project === proj.project) for (const id of ids) waitingIds.add(id);
  }
  const localIds = new Set();
  for (const e of readEvents('local.jsonl')) {
    if (e.project === proj.project) localIds.add(e.turn_id);
  }

  const vis = proj.unverified ? 'unverified' : proj.private ? 'private' : 'public';
  console.log(`${proj.name ?? proj.project} (${proj.project}, ${vis})`);
  console.log(`  sent: ${state.sent?.[proj.project] ?? 0}   waiting: ${waitingIds.size}   local only: ${localIds.size}`);
  if (state.authError) console.log('Sign-in expired. Run hmp login.');
  else if (!(await getToken('github')) && !(await getToken('gitlab'))) {
    console.log('Not signed in. Run hmp login.');
  }
  const ignored = state.ignored.includes(proj.project);
  const unpublished = proj.private && !state.published.includes(proj.project);
  if (unpublished) console.log('Private: stays on this machine until you run hmp publish.');
  if (ignored) console.log("Ignored: prompts here aren't counted.");
  if (!ignored && !unpublished) {
    const url = badgeUrl(proj, serverUrl());
    console.log(`  [![prompts](${url}.svg)](${url})`);
  }
}

async function ignore() {
  const proj = await resolveProject(process.cwd());
  if (proj.hold || !proj.project) {
    console.log('Could not resolve this repo to a project. Is it a git repo with an origin?');
    process.exit(1);
  }
  ensureHome();
  const state = readJson('state.json', { published: [], ignored: [] });
  if (!state.ignored.includes(proj.project)) {
    state.ignored.push(proj.project);
    writeJson('state.json', state);
  }
  const rest = readEvents('local.jsonl').filter(e => e.project !== proj.project);
  fs.writeFileSync(file('local.jsonl'),
    rest.length ? rest.map(e => JSON.stringify(e)).join('\n') + '\n' : '');
  console.log(`Ignoring ${proj.name ?? proj.project}. Prompts here won't be counted.`);
}

async function main() {
  const [cmd, ...args] = process.argv.slice(2);
  switch (cmd) {
    case 'track':
      return track(args);
    case 'sync':
      return runSync();
    case 'backfill':
      return backfill();
    case 'login':
      return login(args[0]);
    case 'status':
      return status();
    case 'publish':
      return publish();
    case 'ignore':
      return ignore();
    case 'uninstall':
      return uninstallHooks();
    case undefined:
      break;
    default:
      console.log('Usage: hmp [login|status|publish|ignore|uninstall]');
      process.exit(1);
  }
  // bare `hmp`: install hooks, backfill history, sign in, print the badge
  installHooks();
  const filled = await backfill();
  for (const [agent, label] of [['claude-code', 'Claude Code'], ['codex', 'Codex']]) {
    if (filled[agent] > 0) console.log(`Backfilled ${filled[agent]} past prompts from ${label}`);
  }
  if (!(await getToken('github'))) await login('github', { soft: true });
  await runSync({ wait: true });
  const proj = await resolveProject(process.cwd());
  if (proj.hold || !proj.project) process.exit(0);
  console.log(`[![prompts](${badgeUrl(proj, serverUrl())}.svg)](${badgeUrl(proj, serverUrl())})`);
  const state = readJson('state.json', { published: [], ignored: [] });
  if (proj.private && !state.published.includes(proj.project)) {
    console.log('This repo is private. Prompts stay on this machine until you run hmp publish.');
  }
}

await main();
