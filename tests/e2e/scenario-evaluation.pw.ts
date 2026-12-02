import { expect, test } from '@playwright/test';

test('scenario entry point is hidden from the player navigation', async ({ page }) => {
  await page.goto('/');
  const areas = page.getByRole('navigation', { name: 'Bank areas' });
  await expect(areas.getByRole('button', { name: 'Scenarios', exact: true })).toHaveCount(0);
  await expect(page.locator('.scenario-briefing')).toHaveCount(0);
});

test('continuous playback continues when the player changes screen', async ({ page }) => {
  await page.goto('/');
  await page.getByLabel('Advance time').selectOption('auto');
  const initialDate = await page.locator('.clock-date span').textContent();
  await page.getByRole('button', { name: '▶ Run', exact: true }).click();

  const areas = page.getByRole('navigation', { name: 'Bank areas' });
  await areas.getByRole('button', { name: 'Treasury & Funding', exact: true }).click();
  await expect(page.getByRole('button', { name: 'Pause simulation' })).toBeEnabled();
  await expect(page.getByRole('status')).toContainText('Running continuously');

  await expect.poll(async () => page.locator('.clock-date span').textContent(), { timeout: 5000 })
    .not.toBe(initialDate);
  await page.getByRole('button', { name: 'Pause simulation' }).click();
});
