import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['test/**/*.test.ts'],
    testTimeout: 30_000,
    hookTimeout: 60_000,
    // pnpm run test:coverage. Every file of the server, the web app and the plugins counts, so what no test
    // touches shows at 0 %. The web app and the plugins are mostly exercised by the end-to-end suite instead.
    coverage: {
      provider: 'v8',
      include: ['src/**/*.ts', 'web/**/*.{ts,tsx}', 'plugins/**/*.js'],
      exclude: ['**/*.d.ts'],
      reporter: ['text-summary', 'text', 'html', 'json-summary'],
      reportsDirectory: 'coverage',
    },
  },
});
