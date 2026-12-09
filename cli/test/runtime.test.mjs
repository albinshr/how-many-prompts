import assert from 'node:assert/strict';
import { test } from 'node:test';
import { spawnSync } from 'node:child_process';
import { runtimeError } from '../src/runtime.mjs';

const versions = { node: '24.22.2', openssl: '3.5.9' };

test('requires the maintained Node baseline and hybrid-capable OpenSSL', () => {
  assert.equal(runtimeError(versions), null);
  assert.equal(runtimeError({ node: '26.0.0', openssl: '3.6.0' }), null);
  assert.equal(runtimeError({ ...versions, openssl: '3.5.9+quic' }), null);
  for (const node of ['18.20.0', '22.22.0', '24.5.0', '24.22.1', 'invalid']) {
    assert.match(runtimeError({ ...versions, node }), /Node 24\.22\.2/);
  }
  for (const openssl of ['3.0.19', '3.4.9', 'invalid', undefined]) {
    assert.match(runtimeError({ ...versions, openssl }), /OpenSSL 3\.5/);
  }
});

test('unsupported CLI fails clearly while hooks stay silent and non-blocking', () => {
  const bin = new URL('../bin/hmp.mjs', import.meta.url).href;
  for (const [command, status] of [['version', 1], ['track', 0]]) {
    const script = `Object.defineProperty(process.versions, 'node', { value: '18.20.0' }); process.argv[2] = ${JSON.stringify(command)}; await import(${JSON.stringify(bin)});`;
    const result = spawnSync(process.execPath, ['--input-type=module', '-e', script], { encoding: 'utf8' });
    assert.equal(result.status, status, result.stderr);
    assert.equal(result.stdout, '');
    if (command === 'track') assert.equal(result.stderr, '');
    else assert.match(result.stderr, /Node 24\.22\.2/);
  }
});
