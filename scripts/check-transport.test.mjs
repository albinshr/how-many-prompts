import assert from 'node:assert/strict';
import { test } from 'node:test';
import { EventEmitter } from 'node:events';
import { probe } from './check-transport.mjs';

function connector(group, { error = false, timeout = false, authorized = true } = {}) {
  return options => {
    assert.equal(options.rejectUnauthorized, true);
    assert.equal(options.minVersion, 'TLSv1.3');
    assert.equal(options.maxVersion, 'TLSv1.3');
    assert.equal(options.servername, 'howmanyprompts.dev');
    const socket = new EventEmitter();
    socket.getProtocol = () => 'TLSv1.3';
    socket.getCipher = () => ({ name: 'TLS_AES_256_GCM_SHA384' });
    socket.getEphemeralKeyInfo = () => ({ name: group });
    socket.authorized = authorized;
    socket.end = () => {};
    socket.destroy = () => {};
    socket.setTimeout = (ms, callback) => {
      assert.equal(ms, 8000);
      queueMicrotask(() => timeout ? callback() : error
        ? socket.emit('error', new Error('must not log arbitrary errors or secrets'))
        : socket.emit('secureConnect'));
    };
    return socket;
  };
}

test('reports only safe negotiated metadata and recognizes the hybrid group', async () => {
  assert.deepEqual(await probe('howmanyprompts.dev', { connect: connector('X25519MLKEM768') }), {
    host: 'howmanyprompts.dev', status: 'HYBRID', protocol: 'TLSv1.3',
    group: 'X25519MLKEM768', cipher: 'TLS_AES_256_GCM_SHA384', authenticated: true,
  });
});

test('classical and unknown groups never count as hybrid', async () => {
  for (const group of ['X25519', undefined]) {
    const result = await probe('howmanyprompts.dev', { connect: connector(group) });
    assert.equal(result.status, 'CLASSICAL_OR_UNKNOWN');
  }
});

test('strict checks offer only hybrid key exchange', async () => {
  const connect = connector('X25519MLKEM768');
  await probe('howmanyprompts.dev', { requireHybrid: true, connect: options => {
    assert.equal(options.ecdhCurve, 'X25519MLKEM768');
    return connect(options);
  } });
});

test('errors, timeouts, and failed authentication produce bounded metadata', async () => {
  for (const options of [{ error: true }, { timeout: true }, { authorized: false }]) {
    const result = await probe('howmanyprompts.dev', { connect: connector('X25519MLKEM768', options) });
    assert.deepEqual(result, { host: 'howmanyprompts.dev', status: 'ERROR' });
  }
});
