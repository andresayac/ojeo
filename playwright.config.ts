import { defineConfig, devices } from '@playwright/test';

/**
 * The end-to-end suite: a real browser (Chromium) against the platform started
 * by e2e/global-setup.ts on a fresh data folder and a free port. The tests run
 * in order, one after another, as one person setting up an installation would.
 * Build the web app first (pnpm run test:e2e does).
 */
export default defineConfig({
  testDir: 'e2e',
  globalSetup: './e2e/global-setup.ts',
  fullyParallel: false,
  workers: 1,
  // Each test builds on the one before it (the installation they set up): a retry would start halfway.
  retries: 0,
  forbidOnly: Boolean(process.env['CI']),
  timeout: 60_000,
  expect: { timeout: 15_000 },
  reporter: process.env['CI'] ? [['list'], ['github']] : 'list',
  // Under dist/, which git and Docker already leave out.
  outputDir: 'dist/e2e-results',
  use: {
    ...devices['Desktop Chrome'],
    // Set by the global setup, before the workers start.
    baseURL: process.env['E2E_BASE_URL'],
    locale: 'en-US',
    timezoneId: 'UTC',
    trace: 'retain-on-failure',
  },
  projects: [{ name: 'chromium' }],
});
