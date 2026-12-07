import { expect, test } from '@playwright/test'

test('app shell loads and reloads with no network after one online visit', async ({ page, context }) => {
  await page.goto('/')
  await expect(page.getByRole('button', { name: /try as a guest/i })).toBeVisible()

  // Wait until the service worker is active and controlling this page.
  await page.evaluate(() => navigator.serviceWorker.ready)
  await expect.poll(() => page.evaluate(() => !!navigator.serviceWorker.controller)).toBe(true)

  await context.setOffline(true)

  await page.reload()
  await expect(page.getByRole('button', { name: /try as a guest/i })).toBeVisible()

  // Direct navigation to a non-root path is served by the precached index.html.
  await page.goto('/calendar')
  await expect(page.getByRole('button', { name: /try as a guest/i })).toBeVisible()
})
