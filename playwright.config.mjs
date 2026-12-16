import { defineConfig } from '@playwright/test';

export default defineConfig({
  testDir: './tests',
  // Clean the suite's files without unlinking a mounted test-results directory.
  outputDir: './test-results/ui',
  testMatch: 'ui.spec.mjs',
  fullyParallel: false,
  workers: 1,
  timeout: 30_000,
  expect: { timeout: 5_000 },
  reporter: 'list',
  use: { screenshot: 'only-on-failure', trace: 'retain-on-failure' },
});
