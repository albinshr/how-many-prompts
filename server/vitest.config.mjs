import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';
import { cloudflareTest, readD1Migrations } from '@cloudflare/vitest-pool-workers';

export default defineConfig(async () => {
  const migrations = await readD1Migrations('./migrations');
  return {
    plugins: [cloudflareTest({
      wrangler: { configPath: './wrangler.toml' },
      miniflare: {
        bindings: { TEST_MIGRATIONS: migrations },
        outboundService: 'mock-hosts',
        workers: [{
          name: 'mock-hosts',
          modules: true,
          scriptPath: fileURLToPath(new URL('./test/outbound.mjs', import.meta.url)),
          d1Databases: { DB: '00000000-0000-0000-0000-000000000000' },
          compatibilityDate: '2026-08-01',
        }],
      },
    })],
    test: {
      setupFiles: ['./test/setup.mjs'],
    },
  };
});
