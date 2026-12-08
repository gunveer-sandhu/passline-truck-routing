import { defineConfig, devices } from '@playwright/test'

const baseURL = process.env.PASSLINE_TEST_URL ?? 'http://127.0.0.1:8765'

export default defineConfig({
  testDir: './e2e',
  fullyParallel: true,
  workers: 2,
  use: {
    ...devices['Desktop Chrome'],
    baseURL,
    channel: process.env.PASSLINE_TEST_BROWSER || undefined,
    trace: 'retain-on-failure',
  },
  webServer: process.env.PASSLINE_TEST_URL ? undefined : {
    command: 'python ../backend/manage.py runserver 127.0.0.1:8765 --noreload',
    url: `${baseURL}/api/health`,
  },
})
