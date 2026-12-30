import { test, expect, type Page } from '@playwright/test';
import { composePrompt, parseStudioDefinition } from '../../evaluation-client/src/studio/definition';
import { tokenBudgetMessage, tokenBudgetSnapshot } from '../../evaluation-client/src/token-budget';
import { studioHtml } from '../../evaluation-client/src/studio/ui';
const runs = [{ evalId: 'eval-1', evalName: 'Profit study', candidateId: 'luna', candidateLabel: 'Luna', model: 'gpt-6-luna', status: 'completed', runId: 'run-1', simulationStep: 3, horizonMonths: 3, estimatedUsd: 0.125, updatedAt: '2026-11-29T21:00:00Z' }];
async function pageWithApi(page: Page, localServerUrl = ''): Promise<{ calls: string[] }> {
  const calls: string[] = [];
  await page.route('http://studio.test/**', async route => {
    const path = new URL(route.request().url()).pathname; calls.push(path);
    if (path === '/') return route.fulfill({ contentType: 'text/html', body: studioHtml('test-token', '', localServerUrl) });
    let body: unknown = {};
    if (path === '/api/evals' && route.request().method() === 'POST') body = { id: 'eval-1' };
    else if (path === '/api/evals') body = [{ id: 'eval-1', name: 'Profit study', status: 'completed' }];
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

  test('shows prompt messages in order and preserves scenario selection through duplicate discovery events', async ({ page }) => {
    const { calls } = await pageWithApi(page);
    const fields = page.locator('#system-instruction, #briefing-template, #prompt, #objectives');
    expect(await fields.evaluateAll(elements => elements.map(el => el.id))).toEqual(['system-instruction', 'briefing-template', 'prompt', 'objectives']);
    for (const field of await fields.all()) await expect(field).toBeVisible();
    const positions = await fields.evaluateAll(elements => elements.map(el => el.getBoundingClientRect().top));
    expect(positions).toEqual([...positions].sort((a, b) => a - b));
    await page.locator('#serverUrl').fill('http://127.0.0.1:3000');
    await page.locator('#serverUrl').press('Tab');
    await page.locator('#scenario option[value="supervisory-review"]').waitFor({ state: 'attached' });
    await page.locator('#scenario').selectOption('supervisory-review');
    await page.locator('#serverUrl').focus(); await page.locator('#serverUrl').press('Tab');
    expect(await page.locator('#scenario').inputValue()).toBe('supervisory-review');
    expect(calls.filter(path => path === '/api/scenarios')).toHaveLength(1);
    await page.locator('#view-prompt').click();
    expect(await page.getByRole('dialog').isVisible()).toBe(true);
    await page.getByText('Full request payload (JSON)', { exact: true }).click();
    expect(await page.locator('#prompt-preview').innerText()).toContain('parallel_tool_calls');
    await page.locator('#close-dialog').click();
    await page.setViewportSize({ width: 390, height: 844 });
    expect(await page.locator('body').evaluate(el => el.scrollWidth <= window.innerWidth)).toBe(true);
    await page.getByRole('tab', { name: 'Historical runs' }).click();
    expect(await page.locator('body').evaluate(el => el.scrollWidth <= window.innerWidth)).toBe(true);
  });
});

test('previews the configured tools and sends the same objectives to both candidates', async ({ page }) => {
  const { calls } = await pageWithApi(page, 'http://127.0.0.1:3000');
  await expect(page.locator('#connection-status')).toContainText('Connected');
  await page.locator('#scenario').selectOption('supervisory-review');
  await page.locator('#name').fill('Comparison');
  await page.locator('#system-instruction').fill('Follow the player protocol.');
  await page.locator('#briefing-template').fill('Opening position: {{briefing}}');
  await page.locator('#prompt').fill('Manage the bank.');
  await page.getByLabel('Objective', { exact: true }).fill(' Preserve liquidity. ');
  await page.locator('#add-objective').click();
  await page.getByLabel('Objective', { exact: true }).last().fill('Review capital.');
  await page.locator('#add-objective').click();
  await page.locator('#add-candidate').click();
  await page.locator('#trial-count').fill('3');
  await expect(page.locator('#trial-estimate')).toContainText('6 model runs + 3 passive runs');
  await page.getByText('Start conditions & run limits', { exact: true }).click();
  await page.locator('#token-total').fill('200000');
  await page.locator('#token-monthly').fill('50000');
  await page.locator('#enable-rules').uncheck();
  await page.locator('[data-k=model]').first().fill('mock');
  await page.locator('[data-k=model]').last().fill('test-model');
  await page.locator('[data-k=reasoningEffort]').first().selectOption('high');
  await page.getByText('Provider & sampling settings').first().click();
  await page.locator('[data-k=adapter]').first().selectOption('mock');
  await page.getByText('Tool definitions', { exact: true }).click();
  await page.locator('#tool-overrides').fill(JSON.stringify({ get_overview: { description: 'Inspect the bank.' }, get_player_export: { enabled: false } }));
  await page.locator('#view-prompt').click();
  const preview = await page.locator('#message-preview pre:visible').allTextContents();
  expect(preview).toEqual([
    'Follow the player protocol.',
    'Opening position: [BankSim-generated briefing JSON appears here at run time]',
    'Manage the bank.\n\nObjectives:\n1. Preserve liquidity.\n2. Review capital.',
    tokenBudgetMessage(tokenBudgetSnapshot({ maxTotalTokens: 200000, maxMonthlyTokens: 50000, maxModelTurns: 1000, maxToolCalls: 5000, maxNoProgressTurns: 12 }, [], 0))?.content,
  ]);
  await page.getByText('Full request payload (JSON)', { exact: true }).click();
  const mockPayload = JSON.parse(await page.locator('#prompt-preview').innerText());
  await page.locator('#payload-candidate').selectOption('1');
  const payload = JSON.parse(await page.locator('#prompt-preview').innerText());
  expect(payload.input).toEqual([
    { role: 'system', content: preview[0] },
    { role: 'user', content: preview[1] },
    { role: 'user', content: preview[2] },
    { role: 'system', content: preview[3] },
  ]);
  expect(mockPayload.messages).toEqual(payload.input);
  expect(payload.tools).toContainEqual(expect.objectContaining({ name: 'get_overview', description: 'Inspect the bank.' }));
  expect(payload.tools).toContainEqual(expect.objectContaining({ name: 'list_help_topics' }));
  expect(payload.tools).not.toContainEqual(expect.objectContaining({ name: 'get_player_export' }));
  expect(payload.tools).toContainEqual(expect.objectContaining({ name: 'write_notes' }));
  expect(payload.tools).not.toContainEqual(expect.objectContaining({ name: 'set_rule' }));
  await page.locator('#close-dialog').click();
  const saved = page.waitForRequest(r => r.method() === 'POST' && r.url().endsWith('/api/evals'));
  await page.locator('#run').click();
  const definition = parseStudioDefinition((await saved).postDataJSON());
  expect(definition.scenarioId).toEqual('supervisory-review');
  expect(definition).toMatchObject({ trialCount: 3, includePassiveBaseline: true, enableNotes: true, enableRules: false, maxTotalTokens: 200000, maxMonthlyTokens: 50000 });
  expect(definition.objectives).toEqual(['Preserve liquidity.', 'Review capital.']);
  expect(definition.systemInstruction).toBe(payload.input[0].content);
  expect(definition.openingBriefingTemplate.replaceAll('{{briefing}}', '[BankSim-generated briefing JSON appears here at run time]')).toBe(payload.input[1].content);
  expect(composePrompt(definition).text).toEqual(payload.input[2].content);
  expect(definition.candidates[0]?.reasoningEffort).toBeUndefined();
  expect(definition.candidates[1]?.apiKeyEnv).toEqual('OPENAI_API_KEY');
  await expect(page.locator('#details')).toContainText('month 3');
  expect(calls.filter(url => url.endsWith('/run'))).toEqual(['/api/evals/eval-1/run']);
});

test('starts the selected draft even when its visible details match an earlier one', async ({ page }) => {
  const { calls } = await pageWithApi(page);
  const drafts = ['alpha', 'beta'].map(id => ({ id, name: 'Study', status: 'draft' }));
  await page.route('http://studio.test/api/evals', route => route.fulfill({ json: drafts }));
  await page.route(/\/api\/evals\/(alpha|beta)$/, route => route.fulfill({ json: {
    definition: { name: 'Study', candidates: [{ id: 'mock', label: 'Mock' }], objectives: ['Test goal'] },
    manifest: { status: 'draft', candidates: [{ candidateId: 'mock', status: 'pending' }] },
    running: false,
  } }));
  await page.reload();
  await page.getByRole('tab', { name: 'Historical runs' }).click();
  await page.getByText('Saved Eval definitions', { exact: true }).click();
  await page.locator('#saved button').first().click();
  await expect(page.locator('#start-draft')).toBeVisible();
  const loaded = page.waitForResponse(r => r.url().endsWith('/api/evals/beta'));
  await page.locator('#saved button').last().click();
  await loaded;
  await page.locator('#start-draft').click();
  await expect.poll(() => calls.filter(path => path.endsWith('/run'))).toEqual(['/api/evals/beta/run']);
});

test('compares matched trial histories and changes the economic metric', async ({ page }) => {
  await pageWithApi(page);
  const trial = (candidateId: string, modelCandidateId: string, trialIndex: number, marketCap: number, cet1: number, baseline = false) => ({
    candidateId, modelCandidateId, trialIndex, seed: 10 + trialIndex, baseline, status: 'completed',
    runId: candidateId, result: { terminalReason: 'horizon_reached', simulationStep: 2,
      economicMetrics: [{step: 0, marketCap: 100, cet1: 11}, {step: 1, marketCap: (100 + marketCap)/2, cet1: 12}, {step: 2, marketCap, cet1}] },
  });
  await page.route('http://studio.test/api/evals/eval-1', route => route.fulfill({ json: {
    definition: { name: 'Matched comparison', trialCount: 2, seed: 10, horizonMonths: 2, includePassiveBaseline: true, candidates: [{ id: 'luna', label: 'Luna', model: 'gpt-6-luna' }] },
    manifest: { status: 'completed', candidates: [
      trial('luna-1','luna',0,140,15),trial('passive-1','passive',0,104,11,true),
      trial('luna-2','luna',1,160,17),trial('passive-2','passive',1,106,11,true),
    ] }, running: false,
    aggregate: [
      {modelCandidateId:'luna',label:'Luna',totalRuns:2,survivedRuns:2,bankFailures:0,earlyFinishes:0,budgetExhausted:0,failedRuns:0,
        metrics:{marketCap:{n:2,mean:150,median:150,min:140,max:160,stdDev:14.14},cet1:{n:2,mean:16,median:16,min:15,max:17,stdDev:1.41}},
        pairedVsBaseline:{marketCap:{n:2,mean:45},cet1:{n:2,mean:5}}},
    ],
  }}));
  await page.getByRole('tab', {name:'Historical runs'}).click();
  await page.getByRole('button', {name:'Profit study',exact:true}).click();
  await expect(page.locator('#economic-chart-content svg')).toHaveAttribute('aria-label','Market capitalisation over simulation months');
  await expect(page.locator('#economic-chart-content polyline')).toHaveCount(4);
  await expect(page.locator('#economic-chart-content polyline[stroke-dasharray]')).toHaveCount(2);
  await expect(page.locator('#details')).toContainText('Luna · Trial 2');
  await expect(page.locator('#economic-aggregate')).toContainText('45 (n=2)');
  await page.locator('#economic-metric').selectOption('cet1');
  await expect(page.locator('#economic-chart-content svg')).toHaveAttribute('aria-label','CET1 ratio over simulation months');
  await expect(page.locator('#economic-aggregate')).toContainText('5 (n=2)');
});

test('uses Claude model capabilities to preview and save a native Messages request', async ({ page }) => {
  await pageWithApi(page, 'http://127.0.0.1:3000');
  await expect(page.locator('#connection-status')).toContainText('Connected');
  await page.route('http://studio.test/api/models', async route => {
    expect(route.request().postDataJSON()).toEqual({ baseUrl: 'https://api.anthropic.com/v1', apiKeyEnv: 'ANTHROPIC_API_KEY' });
    await route.fulfill({ json: { models: ['claude-opus-5-6', 'claude-sonnet-4-6', 'claude-haiku-4-5'] } });
  });
  await page.locator('#name').fill('Claude effort comparison');
  await page.locator('#system-instruction').fill('Run the bank.');
  await page.locator('#briefing-template').fill('The bank opens today.');
  await page.locator('#prompt').fill('Protect capital.');
  await page.getByLabel('Objective', { exact: true }).fill('Maintain liquidity.');
  await page.locator('[data-k=model]').first().fill('gpt-6-luna');
  await page.locator('#add-claude').click();
  const claude = page.locator('.candidate').last();
  const picker = claude.getByLabel('Claude model', { exact: true });
  const effort = claude.locator('[data-k=reasoningEffort]');
  await expect(claude.locator('[data-k=adapter]')).toHaveValue('anthropic-messages');
  await expect(claude.locator('[data-k=temperature]')).toBeDisabled();
  await expect(effort).toBeDisabled();
  await picker.selectOption('claude-opus-5-6');
  await effort.selectOption('xhigh');
  await page.getByText('Start conditions & run limits', { exact: true }).click();
  await page.locator('#token-monthly').fill('5000');
  await page.locator('#view-prompt').click();
  await page.locator('#payload-candidate').selectOption('1');
  await page.getByText('Full request payload (JSON)', { exact: true }).click();
  const preview = JSON.parse(await page.locator('#prompt-preview').innerText());
  expect(preview).toMatchObject({
    model: 'claude-opus-5-6', max_tokens: 5000, system: 'Run the bank.', output_config: { effort: 'xhigh' },
    messages: [
      { role: 'user', content: 'The bank opens today.' },
      { role: 'user', content: 'Protect capital.\n\nObjectives:\n1. Maintain liquidity.' },
      { role: 'user', content: expect.stringContaining('5000 of 5000') },
    ],
    tool_choice: { type: 'auto' },
  });
  expect(preview.tools).toContainEqual(expect.objectContaining({ name: 'get_overview', input_schema: expect.any(Object) }));
  const update = preview.tools.find((tool: { name: string }) => tool.name === 'update_decisions');
  expect(update.input_schema).not.toHaveProperty('anyOf');
  expect(update.input_schema).toMatchObject({ minProperties: 1, additionalProperties: false });
  expect(preview).not.toHaveProperty('thinking');
  expect(preview).not.toHaveProperty('reasoning_effort');
  await page.locator('#close-dialog').click();
  await picker.selectOption('claude-sonnet-4-6');
  await expect(effort).toHaveValue('');
  await expect(effort.locator('option[value=xhigh]')).toHaveCount(0);
  await effort.selectOption('high');
  await page.locator('#view-prompt').click();
  await page.locator('#payload-candidate').selectOption('1');
  expect(JSON.parse(await page.locator('#prompt-preview').textContent() || '{}')).toMatchObject({
    thinking: { type: 'adaptive' }, output_config: { effort: 'high' },
  });
  await page.locator('#close-dialog').click();
  await picker.selectOption('claude-haiku-4-5');
  await expect(effort).toBeDisabled();
  await picker.selectOption('claude-sonnet-4-6');
  await claude.getByText('Provider & sampling settings').click();
  await claude.locator('[data-k=adapter]').selectOption('openai-compatible');
  await expect(effort).toBeDisabled();
  await claude.locator('[data-k=adapter]').selectOption('anthropic-messages');
  await effort.selectOption('high');
  const saved = page.waitForRequest(r => r.method() === 'POST' && r.url().endsWith('/api/evals'));
  await page.locator('#run').click();
  const definition = parseStudioDefinition((await saved).postDataJSON());
  expect(definition.candidates[1]).toMatchObject({
    adapter: 'anthropic-messages', model: 'claude-sonnet-4-6', reasoningEffort: 'high',
    apiKeyEnv: 'ANTHROPIC_API_KEY', baseUrl: 'https://api.anthropic.com/v1',
  });
  expect(definition.candidates[1]?.temperature).toBeUndefined();
});
