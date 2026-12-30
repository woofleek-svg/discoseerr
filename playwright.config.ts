import { defineConfig } from '@playwright/test';

const appPort = process.env.BROWSER_APP_PORT ?? '3100';
const plexTvPort = process.env.BROWSER_PLEX_TV_PORT ?? '4101';
const plexPort = process.env.BROWSER_PLEX_PORT ?? '4102';
const lidarrPort = process.env.BROWSER_LIDARR_PORT ?? '4103';

const appUrl = `http://127.0.0.1:${appPort}`;
const plexTvUrl = `http://127.0.0.1:${plexTvPort}`;
const plexUrl = `http://127.0.0.1:${plexPort}`;
const lidarrUrl = `http://127.0.0.1:${lidarrPort}`;

const browserEnv = {
  ...process.env,
  DATABASE_URL: 'file:../data/browser-smoke.db',
  APP_URL: appUrl,
  APP_PORT: appPort,
  PLEX_TV_BASE_URL: plexTvUrl,
  PLEX_URL: plexUrl,
  PLEX_TOKEN: '',
  LIDARR_URL: lidarrUrl,
  LIDARR_API_KEY: '',
  SESSION_SECRET: 'browser-smoke-session-secret-0123456789abcdef',
  COOKIE_SECURE: 'false',
} as Record<string, string>;

export default defineConfig({
  testDir: './tests/browser',
  testMatch: '**/*.spec.ts',
  fullyParallel: false,
  workers: 1,
  timeout: 60_000,
  expect: { timeout: 15_000 },
  reporter: 'list',
  outputDir: 'test-results',
  use: {
    baseURL: appUrl,
    viewport: { width: 1440, height: 900 },
    screenshot: 'only-on-failure',
    trace: 'retain-on-failure',
  },
  webServer: [
    {
      command: 'node tests/browser/mock-services.mjs',
      url: `${plexTvUrl}/health`,
      reuseExistingServer: false,
      timeout: 30_000,
      env: browserEnv,
      stdout: 'pipe',
      stderr: 'pipe',
    },
    {
      command: `node tests/browser/prepare.mjs && npm run dev -- --hostname 127.0.0.1 --port ${appPort}`,
      url: `${appUrl}/api/status`,
      reuseExistingServer: false,
      timeout: 120_000,
      env: browserEnv,
      stdout: 'pipe',
      stderr: 'pipe',
    },
  ],
});
