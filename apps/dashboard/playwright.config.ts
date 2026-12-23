import { defineConfig, devices } from '@playwright/test';

/** Live smoke against a running stack (dashboard + control plane): `make smoke-ui`, and the CI job `e2e-smoke`. */
export default defineConfig({
  testDir: 'e2e',
  timeout: 60_000,
  retries: 0,
  // One stack, one owner: the specs run one after another (each logs in and makes its own project).
  workers: 1,
  fullyParallel: false,
  reporter: [['list']],
  use: {
    baseURL: process.env.BASE_URL ?? 'http://127.0.0.1:8080',
    trace: 'retain-on-failure',
  },
  projects: [{ name: 'chromium', use: { ...devices['Desktop Chrome'] } }],
});
