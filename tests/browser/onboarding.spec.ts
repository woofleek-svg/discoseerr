import { expect, test, type Page } from '@playwright/test';

const lidarrPort = process.env.BROWSER_LIDARR_PORT ?? '4103';
const mockLidarrUrl = `http://127.0.0.1:${lidarrPort}`;

function plexForwardUrl(authUrl: string): string {
  const hashQuery = new URL(authUrl).hash.replace(/^#\?/, '');
  const forwardUrl = new URLSearchParams(hashQuery).get('forwardUrl');
  if (!forwardUrl) throw new Error('Mock Plex authentication URL has no forwardUrl');
  return forwardUrl;
}

async function expectNoHorizontalOverflow(page: Page) {
  const dimensions = await page.evaluate(() => ({
    viewport: window.innerWidth,
    document: document.documentElement.scrollWidth,
    body: document.body.scrollWidth,
  }));
  expect(dimensions.document).toBeLessThanOrEqual(dimensions.viewport);
  expect(dimensions.body).toBeLessThanOrEqual(dimensions.viewport);
}

test('first Plex login and setup work on desktop and mobile', async ({
  page,
  context,
}) => {
  const pageErrors: string[] = [];
  const consoleErrors: Array<{ text: string; url: string }> = [];
  const recordErrors = (target: Page) => {
    target.on('pageerror', (error) => pageErrors.push(error.message));
    target.on('console', (message) => {
      if (message.type() === 'error') {
        consoleErrors.push({ text: message.text(), url: message.location().url });
      }
    });
  };
  recordErrors(page);

  await context.route('https://app.plex.tv/**', (route) =>
    route.fulfill({
      status: 200,
      contentType: 'text/html',
      body: '<!doctype html><title>Mock Plex authorization</title>',
    })
  );

  await page.goto('/');
  await expect(page).toHaveURL(/\/login$/);
  await expect(
    page.getByRole('heading', { name: 'Sign in to request music' })
  ).toBeVisible();
  await expectNoHorizontalOverflow(page);
  await page.screenshot({
    path: 'test-results/onboarding-login.png',
    fullPage: true,
  });

  const popupPromise = page.waitForEvent('popup');
  await page.getByRole('button', { name: 'Sign in with Plex' }).click();
  const popup = await popupPromise;
  recordErrors(popup);
  await popup.waitForLoadState();
  const forwardUrl = plexForwardUrl(popup.url());
  await popup.close();
  await page.goto(forwardUrl);

  await expect(page).toHaveURL(/\/setup$/, { timeout: 30_000 });
  await expect(
    page.getByRole('heading', { name: 'Discoseerr Setup Wizard' })
  ).toBeVisible();
  await expect(page.getByRole('button', { name: 'Next: Lidarr' })).toBeVisible();
  await expectNoHorizontalOverflow(page);

  await page.reload();
  await expect(page.getByRole('button', { name: 'Next: Lidarr' })).toBeVisible();
  await page.evaluate(() => {
    if (document.activeElement instanceof HTMLElement) document.activeElement.blur();
  });
  await page.keyboard.press('Tab');
  const skipLink = page.getByRole('link', { name: 'Skip to content' });
  await expect(skipLink).toBeFocused();
  await expect(skipLink).toBeVisible();
  await page.keyboard.press('Enter');
  await expect(page).toHaveURL(/\/setup#main-content$/);
  await expect(page.locator('#main-content')).toBeVisible();

  await page.getByRole('button', { name: 'Next: Lidarr' }).click();
  await expect(
    page.getByRole('heading', { name: 'Lidarr Connection & Defaults' })
  ).toBeVisible();
  await page.locator('input[type="url"]').fill(mockLidarrUrl);
  await page
    .locator('input[type="password"]')
    .fill('browser-smoke-lidarr-key');
  await page
    .getByRole('button', { name: 'Test & Load Lidarr Profiles' })
    .click();
  await expect(page.getByText('Connected to Lidarr v1.0.0')).toBeVisible();
  await expect(page.locator('select').nth(0)).toHaveValue('1');
  await expect(page.locator('select').nth(1)).toHaveValue('1');
  await expect(page.locator('select').nth(2)).toHaveValue('/music');

  await page.getByRole('button', { name: 'Next: Family Policy' }).click();
  await expect(
    page.getByRole('heading', { name: 'Request Quotas & Access Policy' })
  ).toBeVisible();
  await page.setViewportSize({ width: 390, height: 844 });
  await expectNoHorizontalOverflow(page);

  expect(pageErrors).toEqual([]);
  const unexpectedConsoleErrors = consoleErrors.filter(
    ({ text, url }) =>
      !(url.endsWith('/api/auth/me') && text.includes('401'))
  );
  expect(unexpectedConsoleErrors).toEqual([]);
});
