import { expect, test } from '@playwright/test';

test('browser autosave preserves history, spread, and pending transactions; new game replaces it', async ({ page }) => {
  await page.goto('/');
  const nav = page.getByRole('navigation', { name: 'Bank areas' });
  const settings = () => page.getByText('Settings', { exact: true }).click();
  const autosave = page.getByRole('status', { name: 'Browser autosave' });
  await nav.getByRole('button', { name: 'Deposits', exact: true }).click();
  const card = page.getByRole('region', { name: 'Retail current accounts' });
  await card.getByRole('button', { name: 'Spread' }).click();
  await card.locator('input').fill('-30');
  await page.getByLabel('Advance time').selectOption('month');
  await page.getByRole('button', { name: '▶ Run', exact: true }).click();
  await expect(page.locator('.post-close-links')).toHaveCount(1);
  const date = await page.locator('.clock-date').innerText();
  await nav.getByRole('button', { name: 'Finance & Capital', exact: true }).click();
  const ticket = page.getByRole('region', { name: 'Capital markets' });
  await ticket.getByLabel('Instrument').selectOption('cet1');
  await ticket.getByLabel('Target size (£)').fill('100m');
  await ticket.getByRole('button', { name: 'Queue transaction' }).click();
  await settings();
  await expect(autosave).toHaveText('Game autosaved in this browser.');
  await page.reload();
  await expect(page.locator('.clock-date')).toHaveText(date.replace(/\n/g, ''));
  await expect(page.getByRole('button', { name: 'Pause simulation' })).toBeDisabled();
  await expect(page.locator('.home-transactions')).toContainText('CET1 equity');
  await nav.getByRole('button', { name: 'Deposits', exact: true }).click();
  await expect(card.getByRole('button', { name: 'Spread' })).toHaveAttribute('aria-pressed', 'true');
  await expect(card.locator('input')).toHaveValue('-30');
  await expect(page.locator('.settings-menu')).not.toHaveAttribute('open', '');
  await expect(page.getByRole('button', { name: 'New game', exact: true })).toBeVisible();
  page.once('dialog', dialog => dialog.dismiss());
  await page.getByRole('button', { name: 'New game', exact: true }).click();
  await expect(card.locator('input')).toHaveValue('-30');
  page.once('dialog', dialog => dialog.accept());
  await page.getByRole('button', { name: 'New game', exact: true }).click();
  await expect(page.locator('.post-close-links')).toHaveCount(0);
  await settings();
  await expect(autosave).toHaveText('Game autosaved in this browser.');
  await page.reload();
  await nav.getByRole('button', { name: 'Deposits', exact: true }).click();
  await expect(card.locator('input')).toHaveValue('1.70');
});

test('save code restores a snapshot in a separate browser context', async ({ page, browser }) => {
  let snapshot: Buffer | undefined;
  const code = 'BS-0123-4567-89AB-CDEF-GHJK';
  await page.route('**/api/public-saves/v1/saves', async route => {
    snapshot = route.request().postDataBuffer() ?? undefined;
    await route.fulfill({ status: 201, json: { code } });
  });
  await page.goto('/');
  await page.getByRole('navigation', { name: 'Bank areas' }).getByRole('button', { name: 'Deposits', exact: true }).click();
  await page.getByRole('region', { name: 'Retail current accounts' }).locator('input').fill('2.35');
  await page.getByText('Settings', { exact: true }).click();
  await page.getByRole('button', { name: 'Generate save code', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: 'Generate save code' });
  await dialog.getByRole('button', { name: 'Generate code' }).click();
  await expect(dialog.getByLabel('Save code')).toHaveValue(code);
  expect(snapshot?.length).toBeGreaterThan(0);
  const context = await browser.newContext();
  try {
    const other = await context.newPage();
    await other.route('**/api/public-saves/v1/saves/load', async route => {
      expect(route.request().postDataJSON().code).toBe('0123456789ABCDEFGHJK');
      await route.fulfill({ status: 200, contentType: 'application/octet-stream', body: snapshot! });
    });
    await other.goto(page.url());
    await other.getByText('Settings', { exact: true }).click();
    await other.getByRole('button', { name: 'Load save code', exact: true }).click();
    const load = other.getByRole('dialog', { name: 'Load save code' });
    await load.getByLabel('Save code').fill(code.toLowerCase());
    other.once('dialog', prompt => prompt.accept());
    await load.getByRole('button', { name: 'Load game' }).click();
    await expect(load).toHaveCount(0);
    await other.getByRole('navigation', { name: 'Bank areas' }).getByRole('button', { name: 'Deposits', exact: true }).click();
    await expect(other.getByRole('region', { name: 'Retail current accounts' }).locator('input')).toHaveValue('2.35');
  } finally { await context.close(); }
});
