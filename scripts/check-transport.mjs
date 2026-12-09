import tls from 'node:tls';
import { pathToFileURL } from 'node:url';

const HOSTS = ['howmanyprompts.dev', 'github.com', 'api.github.com', 'registry.npmjs.org'];
const HYBRID_GROUP = 'X25519MLKEM768';

export function probe(host, { requireHybrid = false, connect = tls.connect } = {}) {
  return new Promise(resolve => {
    let socket;
    let finished = false;
    const finish = (result = { host, status: 'ERROR' }) => {
      if (finished) return;
      finished = true;
      socket?.destroy();
      resolve(result);
    };
    try {
      socket = connect({
        host, port: 443, servername: host, rejectUnauthorized: true,
        minVersion: 'TLSv1.3', maxVersion: 'TLSv1.3',
        ...(requireHybrid ? { ecdhCurve: HYBRID_GROUP } : {}),
      });
      socket.once('error', () => finish());
      socket.once('close', () => finish());
      socket.once('secureConnect', () => {
        if (!socket.authorized) return finish();
        const group = socket.getEphemeralKeyInfo()?.name ?? null;
        finish({
          host, status: group === HYBRID_GROUP ? 'HYBRID' : 'CLASSICAL_OR_UNKNOWN',
          protocol: socket.getProtocol(), group, cipher: socket.getCipher()?.name ?? null,
          authenticated: true,
        });
      });
      socket.setTimeout(8000, () => finish());
    } catch {
      finish();
    }
  });
}

async function main() {
  const args = process.argv.slice(2);
  if (args.includes('--help')) {
    console.log('Usage: npm run check:transport -- [--require-hybrid]\nChecks public TLS 1.3 key exchange without HTTP requests or credentials. Certificate authentication is not assessed for quantum resistance.');
    return;
  }
  if (args.some(arg => arg !== '--require-hybrid')) {
    throw new Error('Unsupported option');
  }
  const requireHybrid = args.includes('--require-hybrid');
  const results = await Promise.all(HOSTS.map(host => probe(host, { requireHybrid })));
  console.log(JSON.stringify({
    node: process.versions.node, openssl: process.versions.openssl, requireHybrid,
    scope: 'Public endpoint key exchange only; not Worker egress or post-quantum certificate authentication',
    results,
  }, null, 2));
  if (results.some(result => result.status === 'ERROR' || (requireHybrid && result.status !== 'HYBRID'))) {
    process.exitCode = 1;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch(() => {
    console.error('Transport check failed. Use --help for supported options.');
    process.exitCode = 1;
  });
}
