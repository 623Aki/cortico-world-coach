import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';

// Same framework resolution as tsconfig paths: `cortico/*` comes from the pinned checkout.
export default defineConfig({
  resolve: { alias: [{ find: /^cortico\//, replacement: fileURLToPath(new URL('./vendor/cortico/src/', import.meta.url)) }] },
  test: {
    include: ['tests/**/*.test.ts'],
    exclude: ['**/node_modules/**'],
    env: { CORTICO_LANGUAGE: 'zh' },
    testTimeout: 20000,
    expect: { poll: { timeout: 10_000 } },
    pool: 'forks',
    maxWorkers: 2,
  },
});
