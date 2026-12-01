import './scripts/test-isolation.cjs';
import { defineConfig } from '@playwright/test';

export default defineConfig({
  testDir: './e2e',
  fullyParallel: false,
  workers: 1,
  retries: 0,
  timeout: 60_000,
  use: {
    headless: true,
    browserName: 'chromium',
  },
  reporter: [['list']],
});
