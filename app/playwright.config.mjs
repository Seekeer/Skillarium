import { defineConfig } from '@playwright/test';

export default defineConfig({
  testDir: 'tests',
  // tests/unit runs under node --test.
  testMatch: 'app.spec.mjs',
  timeout: 300_000,
  // An action runs Git many times, which takes seconds on Windows.
  expect: { timeout: 30_000 },
  // Every test has its own library, profile and task names.
  fullyParallel: true,
  workers: 3,
  reporter: 'list',
});
