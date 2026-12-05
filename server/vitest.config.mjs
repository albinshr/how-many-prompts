import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';
import { cloudflareTest, readD1Migrations } from '@cloudflare/vitest-plugin';

export default defineConfig(async () => {
  const migrations = await readD1Migrations('./migrations');
  const testD1 = { DB: 'hmp-test' };
  return {
    plugins: [cloudflareTest({
      wrangler: { configPath: './wrangler.toml' },
      miniflare: {
        bindings: { TEST_MIGRATIONS: migrations },
        d1Databases: testD1,
        outboundService: 'mock-hosts',
        workers: [{
          name: 'mock-hosts',
          modules: true,
          scriptPath: fileURLToPath(new URL('./test/outbound.mjs', import.meta.url)),
          d1Databases: testD1,
          compatibilityDate: '2026-12-04',
        }],
      },
    })],
    test: {
      setupFiles: ['./test/setup.mjs'],
    },
  };
});
