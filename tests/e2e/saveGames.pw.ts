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
  await expect(autosave).toHaveText(/^Game autosaved in this browser\. Last committed:/);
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
  await expect(autosave).toHaveText(/^Game autosaved in this browser\. Last committed:/);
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
  expect(snapshot!.length).toBeLessThan(8192);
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

test('replay autosave commits each historical month and rejects a stale tab', async ({ page, context }) => {
  await page.goto('/');
  const openSettings = (p: typeof page) => p.getByText('Settings', { exact: true }).click();
  await openSettings(page);
  await expect(page.getByRole('status', { name: 'Browser autosave' })).toHaveText(/^Game autosaved in this browser\. Last committed: month 0/);
  const stale = await context.newPage();
  await stale.goto(page.url());
  await openSettings(stale);
  await expect(stale.getByRole('status', { name: 'Browser autosave' })).toHaveText(/^Game autosaved in this browser\. Last committed: month 0/);
  // The second tab has acquired the latest commit; the first tab must not overwrite it.
  await page.getByLabel('Advance time').selectOption('month');
  await page.getByRole('button', { name: '▶ Run', exact: true }).click();
  await expect(page.getByRole('alert').filter({ hasText: 'Another tab changed the browser save' })).toBeVisible();
  await stale.getByLabel('Advance time').selectOption('month');
  await stale.getByRole('button', { name: '▶ Run', exact: true }).click();
  await expect(stale.getByRole('status', { name: 'Browser autosave' })).toHaveText(/^Game autosaved in this browser\. Last committed: month 1/);
  const stored = await stale.evaluate(() => new Promise<{count: number; bytes: number; replay: boolean}>((resolve, reject) => {
    const request = indexedDB.open('banksim-browser-saves', 2);
    request.onerror = () => reject(request.error);
    request.onsuccess = () => {
      const db = request.result;
      const tx = db.transaction(['history','games'], 'readonly');
      const count = tx.objectStore('history').count();
      const bytes = tx.objectStore('games').get('replay');
      const head = tx.objectStore('games').get('active');
      tx.oncomplete = () => { db.close(); resolve({count: count.result, bytes: bytes.result?.byteLength ?? 0, replay: head.result?.replay === true}); };
      tx.onabort = () => { db.close(); reject(tx.error); };
    };
  }));
  expect(stored.count).toBe(0);
  expect(stored.replay).toBe(true);
  expect(stored.bytes).toBeGreaterThan(0);
  expect(stored.bytes).toBeLessThan(8192);
  const date = await stale.locator('.clock-date').innerText();
  await page.reload();
  await expect(page.locator('.clock-date')).toHaveText(date.replace(/\n/g, ''));
});

test('a failed autosave transaction preserves the previous committed month', async ({ page }) => {
  await page.goto('/');
  await page.getByText('Settings', { exact: true }).click();
  await expect(page.getByRole('status', { name: 'Browser autosave' })).toHaveText(/^Game autosaved in this browser\. Last committed: month 0/);
  const openingDate = await page.locator('.clock-date').innerText();
  await page.evaluate(() => {
    const put = IDBObjectStore.prototype.put;
    IDBObjectStore.prototype.put = function(value, key) {
      if (this.name === 'games' && key === 'active') throw new DOMException('Simulated storage exhaustion', 'QuotaExceededError');
      return put.call(this, value, key);
    };
  });
  await page.getByLabel('Advance time').selectOption('month');
  await page.getByRole('button', { name: '▶ Run', exact: true }).click();
  await expect(page.locator('.post-close-links')).toHaveCount(1);
  await expect(page.getByRole('status', { name: 'Browser autosave' })).toContainText('Last committed: month 0');
  await expect(page.getByRole('alert').filter({ hasText: /save/i })).toBeVisible();
  await page.reload();
  await expect(page.locator('.clock-date')).toHaveText(openingDate.replace(/\n/g, ''));
  await expect(page.locator('.post-close-links')).toHaveCount(0);
});
