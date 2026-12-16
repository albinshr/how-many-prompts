import fs from 'node:fs';
import { spawn, spawnSync } from 'node:child_process';
import { track } from './track.mjs';
import { runSync } from './sync.mjs';
import { resolveProject } from './project.mjs';
import { getToken, setToken, deleteToken } from './auth.mjs';
import { installHooks, uninstallHooks } from './install.mjs';
import { backfill } from './backfill.mjs';
import { HOME, file, ensureHome, serverUrl, readJson, writeJson,
  GITHUB_API, GITHUB_WEB, GITHUB_CLIENT_ID, DEVICE_POLL_MS, insecureHttpUrl, NO_BROWSER,
} from './paths.mjs';

const sleep = ms => new Promise(r => setTimeout(r, ms));
const PKG = JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8'));

async function postForm(url, params) {
  const res = await fetch(url, {
    method: 'POST',
    redirect: 'error',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' },
    body: new URLSearchParams(params),
  });
  return res.json();
}

function ghCliToken() {
  const r = spawnSync(process.env.HMP_GH_BIN ?? 'gh', ['auth', 'token'], { encoding: 'utf8' });
  return r.status === 0 && r.stdout.trim() ? r.stdout.trim() : null;
}

function browserUrl(raw) {
  try {
    const url = new URL(String(raw));
    if (url.protocol === 'https:') return url.toString();
    if (url.protocol === 'http:' && !insecureHttpUrl(url.toString())) return url.toString();
  } catch {}
  return null;
}

function openBrowser(url) {
  if (NO_BROWSER) return;
  if (process.platform === 'win32') {
    try { spawn('rundll32.exe', ['url.dll,FileProtocolHandler', url], { stdio: 'ignore' }).unref(); } catch {}
    return;
  }
  const cmd = process.platform === 'darwin' ? 'open'
    : process.platform === 'linux' ? 'xdg-open' : null;
  if (cmd) try { spawn(cmd, [url], { stdio: 'ignore' }).unref(); } catch {}
}

async function deviceLogin() {
  const start = await postForm(`${GITHUB_WEB}/login/device/code`, { client_id: GITHUB_CLIENT_ID });
  if (!start.device_code) {
    throw new Error(`Could not start GitHub sign-in: ${start.error ?? 'no device code'}`);
  }
  const verificationUrl = browserUrl(start.verification_uri);
  const userCode = String(start.user_code ?? '');
  if (!verificationUrl) throw new Error('GitHub sign-in returned an invalid verification URL.');
  if (!/^[A-Za-z0-9-]{4,64}$/.test(userCode)) throw new Error('GitHub sign-in returned an invalid user code.');
  console.log(`Open ${verificationUrl} and enter ${userCode}`);
  openBrowser(verificationUrl);
  let interval = DEVICE_POLL_MS ?? (start.interval ?? 5) * 1000;
  const deadline = Date.now() + (start.expires_in ?? 900) * 1000;
  while (Date.now() < deadline) {
    await sleep(interval);
    const t = await postForm(`${GITHUB_WEB}/login/oauth/access_token`, {
      client_id: GITHUB_CLIENT_ID,
      device_code: start.device_code,
      grant_type: 'urn:ietf:params:oauth:grant-type:device_code',
    });
    if (t.access_token) {
      const saved = { access_token: t.access_token };
      if (t.refresh_token) saved.refresh_token = t.refresh_token;
      if (t.expires_in) saved.expires_at = Date.now() + t.expires_in * 1000;
      setToken(JSON.stringify(saved));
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

async function login({ soft = false } = {}) {
  try {
    ensureHome();
    if (insecureHttpUrl(GITHUB_WEB) || insecureHttpUrl(GITHUB_API)) {
      throw new Error('Refusing to use insecure HTTP for GitHub credential traffic. Use HTTPS, or set HMP_ALLOW_INSECURE_HTTP=1 for a trusted private network.');
    }
    if (process.env.HMP_SERVER) {
      writeJson('config.json', { ...readJson('config.json', {}), server: process.env.HMP_SERVER });
    }
    if (!GITHUB_CLIENT_ID) {
      if (process.env.HMP_ALLOW_GH_CLI_TOKEN !== '1') {
        throw new Error('GitHub sign-in is not configured in this build. For local development only, set HMP_ALLOW_GH_CLI_TOKEN=1 to use the GitHub CLI token.');
      }
      const token = ghCliToken();
      if (!token) throw new Error('GitHub CLI was not found or is not signed in.');
      setToken(JSON.stringify({ access_token: token }));
    } else {
      await deviceLogin();
    }
    const token = await getToken();
    const res = await fetch(`${GITHUB_API}/user`, {
      headers: { Authorization: `Bearer ${token}`, 'User-Agent': 'how-many-prompts' },
    });
    if (!res.ok) throw new Error(`GitHub sign-in verification failed (${res.status}).`);
    const me = await res.json();
    if (!me.id) throw new Error('GitHub sign-in verification failed.');
    console.log(`Signed in as ${me.login ?? '?'}`);
    return true;
  } catch (e) {
    console.log(e.message);
    if (!soft) process.exit(1);
    return false;
  }
}

function badgeUrl(proj, server) {
  return `${server}/github/${proj.name}`;
}

function printLinks(proj, indent = '') {
  const url = badgeUrl(proj, serverUrl());
  console.log(`${indent}live count: ${url}`);
  console.log(`${indent}README badge:`);
  console.log(`${indent}[![prompts](${url}.svg)](${url})`);
  console.log(`${indent}Share the project link or add the badge to your README.`);
  console.log(`${indent}Contributors: run npx -y how-many-prompts in your own checkout and sign in with your own GitHub account.`);
  console.log(`${indent}Only prompts from people with push access count.`);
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

function unsupportedMessage(proj) {
  return `${proj.name ?? 'This repo'} is not a public GitHub repository. Prompts here are not counted.`;
}

async function status() {
  const proj = await resolveProject(process.cwd());
  if (proj.unsupported) {
    console.log(unsupportedMessage(proj));
    process.exit(0);
  }
  if (proj.hold || !proj.project) {
    console.log('Could not resolve this repo to a public GitHub project. Is it a git repo with a public GitHub origin?');
    process.exit(0);
  }
  ensureHome();
  const state = readJson('state.json', { ignored: [] });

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

  console.log(`${proj.name} (${proj.project}, public)`);
  console.log(`  counted from this machine: ${state.sent?.[proj.project] ?? 0}   waiting to upload: ${waitingIds.size}`);
  if (state.authError) console.log('Sign-in expired. Run hmp login.');
  else if (!(await getToken())) console.log('Not signed in. Run hmp login.');
  const ignored = state.ignored.includes(proj.project);
  if (ignored) console.log("Ignored: prompts here aren't counted.");
  if (!ignored) printLinks(proj, '  ');
}

async function ignore() {
  const proj = await resolveProject(process.cwd());
  if (proj.unsupported) {
    console.log(unsupportedMessage(proj));
    process.exit(0);
  }
  if (proj.hold || !proj.project) {
    console.log('Could not resolve this repo to a public GitHub project. Is it a git repo with a public GitHub origin?');
    process.exit(1);
  }
  ensureHome();
  const state = readJson('state.json', { ignored: [] });
  if (!state.ignored.includes(proj.project)) {
    state.ignored.push(proj.project);
    writeJson('state.json', state);
  }
  console.log(`Ignoring ${proj.name}. Prompts here won't be counted.`);
}

async function loginCommand() {
  if (await login()) await runSync({ wait: true });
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
      return loginCommand();
    case 'logout':
      deleteToken();
      console.log('Signed out. The GitHub token stored by hmp was removed.');
      return;
    case 'version':
    case '--version':
    case '-v':
      console.log(PKG.version);
      return;
    case 'help':
    case '--help':
    case '-h':
      console.log('Usage: hmp [login|logout|status|ignore|uninstall|version|help]');
      return;
    case 'status':
      return status();
    case 'ignore':
      return ignore();
    case 'uninstall':
      return uninstallHooks();
    case undefined:
      break;
    default:
      console.log('Usage: hmp [login|logout|status|ignore|uninstall|version|help]');
      process.exit(1);
  }
  // bare `hmp`: install hooks, backfill history, sign in, print the badge
  installHooks();
  const filled = await backfill();
  for (const [agent, label] of [['claude-code', 'Claude Code'], ['codex', 'Codex']]) {
    if (filled[agent] > 0) console.log(`Backfilled ${filled[agent]} past prompts from ${label}`);
  }
  let signedIn = Boolean(await getToken());
  if (!signedIn) signedIn = await login({ soft: true });
  await runSync({ wait: true });
  const proj = await resolveProject(process.cwd());
  if (proj.unsupported) {
    console.log(unsupportedMessage(proj));
    process.exit(0);
  }
  if (proj.hold || !proj.project) {
    console.log('Could not resolve this repo to a public GitHub project. Is it a git repo with a public GitHub origin?');
    process.exit(0);
  }
  if (signedIn) console.log('Done. Use your coding agent as usual; counts update in the background.');
  else console.log('Hooks are installed, but GitHub sign-in did not finish. Run hmp login; prompts stay on this machine until then.');
  printLinks(proj);
  console.log('Paste the badge into README.md once. README counts can take a minute to refresh.');
}

await main();
