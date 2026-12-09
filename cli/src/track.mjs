import fs from 'node:fs';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { file, ensureHome, NO_SYNC } from './paths.mjs';

const AGENTS = new Set(['claude-code', 'codex', 'cursor', 'devin', 'gemini']);

async function readStdin() {
  return new Promise(resolve => {
    let data = '';
    let done = false;
    const finish = () => { if (!done) { done = true; clearTimeout(timer); resolve(data); } };
    const timer = setTimeout(finish, 500);
    process.stdin.on('data', c => {
      data += c;
      if (data.length > 1024 * 1024) finish();
    });
    process.stdin.on('end', finish);
    process.stdin.on('error', finish);
    process.stdin.on('close', finish);
    void timer;
  });
}

function extract(agent, p) {
  let native; let cwd = p.cwd;
  if (agent === 'codex') native = p.turn_id;
  else if (agent === 'cursor') { native = p.generation_id; cwd = p.workspace_roots?.[0] ?? cwd; }
  else if (agent === 'devin') native = p.prompt_id ?? p.execution_id;
  return { native: native ?? crypto.randomUUID(), cwd: cwd ?? process.cwd() };
}

export async function track(argv) {
  try {
    const ai = argv.indexOf('--agent');
    let agent = ai >= 0 ? argv[ai + 1] : null;
    const raw = await readStdin();
    let p = {};
    try { p = JSON.parse(raw) ?? {}; } catch {}

    if (process.env.DEVIN_PROJECT_DIR && (!agent || agent === 'claude-code' || agent === 'devin')) {
      agent = 'devin';
      p.cwd = process.env.DEVIN_PROJECT_DIR;
    }
    if (!AGENTS.has(agent)) process.exit(0);

    const source = p.source ?? p.tool_info?.source;
    if (source !== undefined && source !== 'user') process.exit(0);

    const { native, cwd } = extract(agent, p);
    const turn_id = crypto.createHash('sha256')
      .update(`${agent}:${native}`).digest('hex');

    ensureHome();
    fs.appendFileSync(file('queue.jsonl'),
      JSON.stringify({ agent, turn_id, ts: new Date().toISOString(), cwd }) + '\n');

    if (!NO_SYNC) {
      const bin = fileURLToPath(new URL('../bin/hmp.mjs', import.meta.url));
      spawn(process.execPath, [bin, 'sync'], {
        detached: true, stdio: 'ignore',
      }).unref();
    }
  } catch {}
  process.exit(0);
}
