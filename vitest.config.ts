import { configDefaults, defineConfig } from 'vitest/config';
import react from '@vitejs/plugin-react';

export default defineConfig({
  test: {
    testTimeout: 30_000,
    hookTimeout: 60_000,
    /*
     * Two projects run together. The server's tests run in Node. The web app's, the frame's and the
     * plugins' (test/web) run in a browser-like document (jsdom), with React's JSX, and never touch a
     * server or a database: their API calls go to a fetch the test answers.
     */
    projects: [
      {
        extends: true,
        test: {
          name: 'server',
          include: ['test/**/*.test.ts'],
          exclude: [...configDefaults.exclude, 'test/web/**'],
        },
      },
      {
        extends: true,
        plugins: [react()],
        test: {
          name: 'web',
          include: ['test/web/**/*.test.{ts,tsx}'],
          environment: 'jsdom',
          setupFiles: ['test/web/setup.ts'],
        },
      },
    ],
    // pnpm run test:coverage. Every file of the server, the web app and the plugins counts, so what no test
    // touches shows at 0 %. Markup-heavy pages of the web app are left to the end-to-end suite.
    coverage: {
      provider: 'v8',
      include: ['src/**/*.ts', 'web/**/*.{ts,tsx}', 'plugins/**/*.js'],
      exclude: ['**/*.d.ts'],
      reporter: ['text-summary', 'text', 'html', 'json-summary'],
      reportsDirectory: 'coverage',
    },
  },
});
