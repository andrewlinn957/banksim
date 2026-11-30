import { expect, test } from '@playwright/test';

test('scenario briefing, objectives and progress are available to the player', async ({ page }) => {
  await page.goto('/');
  const areas = page.getByRole('navigation', { name: 'Bank areas' });
  await areas.getByRole('button', { name: 'Scenarios', exact: true }).click();

  await page.getByRole('group', { name: 'Choose a scenario' })
    .getByRole('button', { name: /The supervisory review/ }).click();

  const briefing = page.locator('.scenario-briefing');
  await expect(briefing).toContainText('Pillar 2A 1.5%; PRA buffer 1%.');
  await expect(briefing).toContainText('Check capital headroom before setting distributions.');
  await expect(briefing).toContainText('Month 4');
  await expect(briefing).toContainText('Month 7');
  await briefing.getByRole('button', { name: 'Start scenario', exact: true }).click();

  await areas.getByRole('button', { name: 'Scenarios', exact: true }).click();
  const run = page.getByRole('region', { name: 'Current run: The supervisory review' });
  await expect(run).toBeVisible();
  await expect(run).toContainText('Month 0 of 12');
  await expect(run.getByRole('columnheader', { name: 'Objective' })).toBeVisible();
  await expect(run.getByRole('row', { name: /Finish with CET1 above 14%/ })).toBeVisible();
  await expect(run.getByRole('row', { name: /Keep liquidity available/ })).toBeVisible();
  await expect(run.getByRole('row', { name: /Keep stable funding/ })).toBeVisible();

  await page.getByLabel('Advance time').selectOption('month');
  await page.getByRole('button', { name: '▶ Run', exact: true }).click();
  await areas.getByRole('button', { name: 'Scenarios', exact: true }).click();
  await expect(page.getByRole('region', { name: 'Current run: The supervisory review' })).toContainText('Month 1 of 12');
});
