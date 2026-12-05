import fs from 'node:fs';

const read = p => fs.readFileSync(new URL(`../${p}`, import.meta.url), 'utf8');
const failures = [];

const paths = read('cli/src/paths.mjs');
if (/DEFAULT_GITHUB_CLIENT_ID\s*=\s*''/.test(paths)) {
  failures.push('cli/src/paths.mjs: DEFAULT_GITHUB_CLIENT_ID is empty; create the GitHub OAuth App and paste its public client ID');
}

const pkg = JSON.parse(read('cli/package.json'));
const changelog = read('CHANGELOG.md');
if (!changelog.includes(`## ${pkg.version}`)) {
  failures.push(`CHANGELOG.md: no entry for cli version ${pkg.version}`);
}

if (failures.length) {
  for (const failure of failures) console.error(`release check: ${failure}`);
  process.exit(1);
}
console.log('release metadata checks passed');
