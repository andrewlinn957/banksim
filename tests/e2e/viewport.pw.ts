import { expect, test, type Page } from '@playwright/test';

// Representative viewport coverage for management and prudential surfaces.
const profiles = [
  { name: 'desktop', width: 1440, height: 1000 },
  { name: 'narrow', width: 390, height: 844 },
] as const;

const expectNoDocumentOverflow = async (page: Page, context: string) => {
  const layout = await page.evaluate(() => {
    const clientWidth = document.documentElement.clientWidth;
    const scrollWidth = document.documentElement.scrollWidth;
    const offenders = Array.from(document.querySelectorAll<HTMLElement>('body *'))
      .map((element) => {
        const rect = element.getBoundingClientRect();
        return {
          tag: element.tagName.toLowerCase(),
          classes: element.className?.toString().slice(0, 120) ?? '',
          left: Math.round(rect.left),
          right: Math.round(rect.right),
          width: Math.round(rect.width),
          inScrollableNavigation: Boolean(element.closest('.functional-navigation')),
        };
      })
      .filter((item) => !item.inScrollableNavigation && (item.right > clientWidth + 1 || item.left < -1))
      .sort((a, b) => b.right - a.right)
      .slice(0, 8);
    return { clientWidth, scrollWidth, offenders };
  });
  expect(
    layout.scrollWidth,
    `${context}: viewport ${layout.clientWidth}px, document ${layout.scrollWidth}px; offenders ${JSON.stringify(layout.offenders)}`
  ).toBeLessThanOrEqual(layout.clientWidth + 1);
};

for (const profile of profiles) {
  test.describe(profile.name, () => {
    test.use({ viewport: { width: profile.width, height: profile.height } });

    test('management workspace remains usable', async ({ page }) => {
      await page.goto('/');
      await page
        .getByRole('navigation', { name: 'Bank areas' })
        .getByRole('button', { name: 'Treasury & Funding', exact: true })
        .click();
      await expect(page.locator('.department-workspace')).toBeVisible();
      await expect(page.locator('.department-workspace')).toContainText('Treasury');
      await expectNoDocumentOverflow(page, 'Treasury workspace');
    });

    test('retail deposit rate can be cleared and replaced in either pricing mode', async ({ page }) => {
      await page.goto('/');
      await page.getByRole('navigation', { name: 'Bank areas' }).getByRole('button', { name: 'Deposits', exact: true }).click();
      const card = page.getByRole('region', { name: 'Retail current accounts' });
      const rate = card.locator('input');
      await expect(rate).toHaveValue('1.70');
      await rate.fill('1');
      await rate.press('End');
      await rate.press('Backspace');
      await expect(rate).toHaveValue('');
      await expect(rate).toHaveAttribute('aria-invalid', 'true');
      await rate.pressSequentially('0.75');
      await expect(rate).toHaveValue('0.75');
      await expect(rate).toHaveAttribute('aria-invalid', 'false');
      await card.getByRole('button', { name: 'Spread', exact: true }).click();
      await expect(rate).toHaveValue('-115');
      await rate.fill('');
      await expect(rate).toHaveValue('');
      await expect(rate).toHaveAttribute('aria-invalid', 'true');
      await rate.pressSequentially('-50');
      await expect(rate).toHaveValue('-50');
      await expect(rate).toHaveAttribute('aria-invalid', 'false');
      await card.getByRole('button', { name: 'Rate', exact: true }).click();
      await expect(rate).toHaveValue('1.4');
      await rate.fill('0');
      await expect(rate).toHaveAttribute('aria-invalid', 'false');
      await expectNoDocumentOverflow(page, 'Deposit pricing');
    });

    test('capital raising is queued explicitly and executes at the next close', async ({ page }) => {
      await page.goto('/');
      await page
        .getByRole('navigation', { name: 'Bank areas' })
        .getByRole('button', { name: 'Finance & Capital', exact: true })
        .click();

      const ticket = page.getByRole('region', { name: 'Capital markets' });
      await ticket.getByLabel('Instrument').selectOption('cet1');
      await ticket.getByLabel('Target size (£)').fill('100m');
      await expect(ticket).toContainText('Draft · not queued');
      await ticket.getByRole('button', { name: 'Queue transaction' }).click();
      await expect(page.getByRole('status', { name: 'Queued transactions for next close' })).toContainText('CET1 equity');
      await expect(ticket).toContainText('Queued for next close');

      await page.getByRole('button', { name: /Bank overview/ }).click();
      await expect(page.locator('.home-transactions')).toContainText('CET1 equity');
      await page.getByLabel('Advance time').selectOption('month');
      await page.getByRole('button', { name: '▶ Run', exact: true }).click();
      await expect(page.locator('.post-close-links')).toHaveCount(1);
      await expect(page.locator('.home-transactions')).toContainText('Latest capital-market result');
      await expect(page.locator('.home-transactions')).toContainText('No transactions queued.');
    });

    test('bank overview shows all operating areas without clipping', async ({ page }) => {
      await page.goto('/');
      await expect(page.getByRole('heading', { name: 'Bank overview' })).toBeVisible();
      await expect(page.locator('.masthead-actions > button').filter({ hasText: /^New game$/ })).toBeVisible();
      await expect(page.locator('.settings-menu')).not.toHaveAttribute('open', '');
      await expect(page.getByRole('navigation', { name: 'Bank functional areas' }).locator('.home-department')).toHaveCount(4);
      await expect.poll(() => page.locator('.home-department img').evaluateAll(
        (images) => images.filter((image) => (image as HTMLImageElement).complete && (image as HTMLImageElement).naturalWidth > 0).length
      )).toBe(4);
      await expectNoDocumentOverflow(page, 'Bank overview');
    });

    test('finance report shortcuts sit between time controls and management workspace', async ({ page }) => {
      await page.goto('/');
      await page
        .getByRole('navigation', { name: 'Bank areas' })
        .getByRole('button', { name: 'Finance & Capital', exact: true })
        .click();

      const reports = page.getByRole('navigation', { name: 'Finance and capital screens' });
      await expect(reports).toBeVisible();
      await expect(reports.getByRole('button', { name: 'Performance', exact: false })).toBeVisible();
      await expect(reports.getByRole('button', { name: 'Accounts', exact: false })).toBeVisible();
      await expect(reports.getByRole('button', { name: 'Share price', exact: false })).toBeVisible();
      await expect(reports.getByRole('button', { name: 'Costs', exact: false })).toBeVisible();
      await expect(reports.evaluate((element) => {
        const clock = document.querySelector('.time-console');
        const workspace = document.querySelector('.department-workspace');
        return Boolean(clock && workspace && (clock.compareDocumentPosition(element) & Node.DOCUMENT_POSITION_FOLLOWING) && (element.compareDocumentPosition(workspace) & Node.DOCUMENT_POSITION_FOLLOWING));
      })).resolves.toBe(true);
      await expect(page.locator('.department-workspace')).not.toContainText('Open the detailed view when you need it.');
      await expectNoDocumentOverflow(page, 'Finance report shortcuts');
    });

    test('redundant report breadcrumb row is absent from tab views', async ({ page }) => {
      const financeReports = ['Performance', 'Accounts', 'Share price', 'Costs'] as const;

      for (const report of financeReports) {
        await page.goto('/');
        await page
          .getByRole('navigation', { name: 'Bank areas' })
          .getByRole('button', { name: 'Finance & Capital', exact: true })
          .click();
        await page
          .getByRole('navigation', { name: 'Finance and capital screens' })
          .getByRole('button', { name: report, exact: false })
          .click();

        await expect(page.locator('.report-breadcrumb')).toHaveCount(0);
        await expectNoDocumentOverflow(page, `${report} report without redundant breadcrumb`);
      }

      for (const tab of ['Risk & Regulatory', 'Past games', 'Help'] as const) {
        await page.goto('/');
        await page
          .getByRole('navigation', { name: 'Bank areas' })
          .getByRole('button', { name: tab, exact: true })
          .click();
        await expect(page.locator('.report-breadcrumb')).toHaveCount(0);
        await expectNoDocumentOverflow(page, `${tab} without redundant breadcrumb`);
      }
    });

    test('event log and reconciliations stay behind the Settings menu', async ({ page }) => {
      await page.goto('/');
      await page.getByLabel('Advance time').selectOption('month');
      await page.getByRole('button', { name: '▶ Run', exact: true }).click();
      await expect(page.locator('.post-close-links')).toHaveCount(1);
      await expect(page.locator('.post-close-links')).toBeHidden();

      await page.getByText('Settings', { exact: true }).click();
      const menu = page.locator('.settings-menu');
      await expect(menu.getByRole('button', { name: 'Event log', exact: true })).toBeVisible();
      await expect(menu.getByRole('button', { name: 'Reconciliations', exact: true })).toBeVisible();
      await expectNoDocumentOverflow(page, 'Settings menu close-review links');
    });

    test('capital and liquidity dashboards render without page overflow', async ({ page }) => {
      await page.goto('/');
      await page
        .getByRole('navigation', { name: 'Bank areas' })
        .getByRole('button', { name: 'Risk & Regulatory', exact: true })
        .click();
      await expect(page.locator('.regulatory-detail')).toBeVisible();

      const dashboards = [
        { label: 'Capital', selector: '.capital-dashboard' },
        { label: 'LCR', selector: '.lcr-dashboard' },
        { label: 'NSFR', selector: '.nsfr-dashboard' },
        { label: 'Leverage', selector: '.leverage-dashboard' },
      ] as const;

      const regulatoryScreens = page.getByRole('navigation', { name: 'Risk and regulatory screens' });
      for (const dashboard of dashboards) {
        await regulatoryScreens.getByRole('button', { name: dashboard.label, exact: true }).click();
        await expect(page.locator(dashboard.selector)).toBeVisible();
        await expectNoDocumentOverflow(page, dashboard.label);
      }
    });
  });
}

test.describe('intermediate viewport', () => {
  test.use({ viewport: { width: 900, height: 960 } });

  test('bank overview adapts its department cards without horizontal overflow', async ({ page }) => {
    await page.goto('/');
    await expect(page.getByRole('heading', { name: 'Bank overview' })).toBeVisible();
    await expect(page.locator('.home-department img')).toHaveCount(4);
    await expectNoDocumentOverflow(page, '900px bank overview');
  });
});
