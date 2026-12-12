import { test, expect } from '@playwright/test';

test('Treasury Max respects reservations and queues the available drawing after a close', async ({ page }) => {
  await page.goto('/');
  await page.getByLabel('Advance time').selectOption('month');
  await page.getByRole('button', { name: '▶ Run', exact: true }).click();
  await expect(page.locator('.post-close-links')).toHaveCount(1);
  await page.getByRole('navigation', { name: 'Bank areas' })
    .getByRole('button', { name: 'Treasury & Funding', exact: true }).click();

  await page.getByLabel('Gilt transaction').selectOption('sell');
  await page.getByRole('button', { name: 'Max', exact: true }).click();
  await page.getByRole('button', { name: 'Queue transaction', exact: true }).click();
  const queue = page.getByRole('status', { name: 'Queued transactions for next close' });
  await expect(queue).toContainText('Sell gilts');

  const funding = page.locator('details').filter({ hasText: 'Central-bank funding' });
  await funding.locator('summary').click();
  await funding.getByLabel('Bank of England facility').selectOption('ILTR');
  await expect(funding).toContainText('Maximum executable now: £0.');
  await queue.getByRole('button', { name: 'Remove' }).click();
  await funding.getByRole('button', { name: 'Max', exact: true }).click();
  await funding.getByRole('button', { name: 'Queue transaction', exact: true }).click();
  await expect(queue).toContainText('ILTR drawing');
});
