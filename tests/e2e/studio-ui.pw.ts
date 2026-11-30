import { test, expect, type Page } from '@playwright/test';
import { studioHtml } from '../../evaluation-client/src/studio/ui';
const runs = [{ evalId: 'eval-1', evalName: 'Profit study', candidateId: 'luna', candidateLabel: 'Luna', model: 'gpt-6-luna', status: 'completed', runId: 'run-1', simulationStep: 3, horizonMonths: 3, estimatedUsd: 0.125, updatedAt: '2026-11-29T21:00:00Z' }];
async function pageWithApi(page: Page): Promise<{ calls: string[] }> {
  const calls: string[] = [];
  await page.route('http://studio.test/**', async route => {
    const path = new URL(route.request().url()).pathname; calls.push(path);
    if (path === '/') return route.fulfill({ contentType: 'text/html', body: studioHtml('test-token') });
    let body: unknown = {};
    if (path === '/api/evals') body = [{ id: 'eval-1', name: 'Profit study', status: 'completed' }];
    if (path === '/api/history') body = runs;
    if (path === '/api/models') body = { models: ['gpt-6-luna'] };
    if (path === '/api/scenarios') {
      await new Promise(resolve => setTimeout(resolve, 100));
      body = { scenarios: [{ id: 'supervisory-review', name: 'Supervisory review' }], runtime: { maxHorizonMonths: 36, engineVersion: 'test' } };
    }
    if (path === '/api/evals/eval-1') body = { definition: { name: 'Profit study', scenarioId: 'supervisory-review', startDate: '2026-01-01', seed: 1, horizonMonths: 3, maxModelTurns: 120, maxToolCalls: 240, maxNoProgressTurns: 24, candidates: [{ id: 'luna', label: 'Luna', model: 'gpt-6-luna', adapter: 'openai-responses' }] }, manifest: { status: 'completed', candidates: [{ candidateId: 'luna', runId: 'run-1', status: 'completed', result: { simulationStep: 3, modelTurns: 24, toolCalls: 24, terminalReason: 'horizon_reached', scenarioScore: null } }] }, running: false };
    return route.fulfill({ contentType: 'application/json', body: JSON.stringify(body) });
  });
  await page.goto('http://studio.test/');
  return { calls };
}

test.describe('Studio workspace navigation', () => {
  test('separates history from the editor, supports keyboard tabs, search, and run inspection', async ({ page }) => {
    await pageWithApi(page);
    const historyTab = page.getByRole('tab', { name: 'Historical runs' });
    await page.getByRole('tab', { name: 'New Eval' }).focus();
    expect(await page.locator('#history-panel').isVisible()).toBe(false);
    await page.keyboard.press('ArrowRight');
    expect(await historyTab.getAttribute('aria-selected')).toBe('true');
    expect(await page.locator('#editor-panel').isVisible()).toBe(false);
    await page.getByRole('button', { name: 'Profit study', exact: true }).click();
    await expect(page.locator('#details')).toContainText('month 3');
    expect(await page.getByRole('link', { name: 'Transcript' }).isVisible()).toBe(true);
    expect(await page.locator('[data-delete-run]').isVisible()).toBe(false);
    await page.getByText('Manage this run', { exact: true }).click();
    expect(await page.locator('[data-delete-run]').isVisible()).toBe(true);
    expect(await page.locator('[data-remove-history]').isVisible()).toBe(true);
    page.once('dialog', dialog => dialog.dismiss());
    await page.locator('[data-delete-run]').click();
    expect(await page.getByRole('link', { name: 'Transcript' }).isVisible()).toBe(true);
    await page.getByLabel('Search runs').fill('no matching run');
    await expect(page.locator('#history')).toContainText('No matching runs');
    await historyTab.focus(); await page.keyboard.press('Home');
    expect(await page.locator('#editor-panel').isVisible()).toBe(true);
  });

  test('keeps advanced inputs available and preserves scenario selection through duplicate discovery events', async ({ page }) => {
    const { calls } = await pageWithApi(page);
    expect(await page.locator('#system-instruction').isVisible()).toBe(false);
    await page.getByText('Instructions & tools', { exact: true }).click();
    expect(await page.locator('#system-instruction').isVisible()).toBe(true);
    await page.locator('#serverUrl').fill('http://127.0.0.1:3000');
    await page.locator('#serverUrl').press('Tab');
    await page.locator('#scenario option[value="supervisory-review"]').waitFor({ state: 'attached' });
    await page.locator('#scenario').selectOption('supervisory-review');
    await page.locator('#serverUrl').focus(); await page.locator('#serverUrl').press('Tab');
    expect(await page.locator('#scenario').inputValue()).toBe('supervisory-review');
    expect(calls.filter(path => path === '/api/scenarios')).toHaveLength(1);
    await page.locator('#view-prompt').click();
    expect(await page.getByRole('dialog').isVisible()).toBe(true);
    expect(await page.locator('#prompt-preview').innerText()).toContain('parallel_tool_calls');
    await page.locator('#close-dialog').click();
    await page.setViewportSize({ width: 390, height: 844 });
    expect(await page.locator('body').evaluate(el => el.scrollWidth <= window.innerWidth)).toBe(true);
    await page.getByRole('tab', { name: 'Historical runs' }).click();
    expect(await page.locator('body').evaluate(el => el.scrollWidth <= window.innerWidth)).toBe(true);
  });
});
