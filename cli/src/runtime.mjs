function atLeast(version, minimum) {
  const match = /^(\d+)\.(\d+)\.(\d+)(?:[+-].*)?$/.exec(version ?? '');
  if (!match) return false;
  const parts = match.slice(1).map(Number);
  for (let i = 0; i < minimum.length; i++) {
    if (parts[i] !== minimum[i]) return parts[i] > minimum[i];
  }
  return true;
}

export function runtimeError(versions) {
  if (!atLeast(versions.node, [24, 22, 2])) {
    return 'hmp requires Node 24.22.2 or newer. Install a maintained Node release and retry.';
  }
  if (!atLeast(versions.openssl, [3, 5, 0])) {
    return 'hmp requires a Node build with OpenSSL 3.5 or newer for hybrid TLS support.';
  }
  return null;
}
