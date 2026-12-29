import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { parseClientConfig, loadClientConfig, publicConfigSnapshot } from '../src/config.js';
import { DeterministicMockProvider, OpenAICompatibleProvider, OpenAIResponsesProvider } from '../src/providers.js';
import { EvaluationRunner } from '../src/runner.js';
import { reportedTotalTokens, tokenBudgetSnapshot } from '../src/token-budget.js';
import type { ModelProvider, ProviderRequest, ProviderResponse, RunLimits } from '../src/types.js';

const baseConfig = {
  runId: 'budget-test', serverUrl: 'http://localhost', playerTokenEnv: 'PLAYER',
  provider: { adapter: 'mock', model: 'mock' }, promptFile: 'prompt.txt', outputDirectory: 'out',
};
const limits: RunLimits = { maxModelTurns: 10, maxToolCalls: 20, maxNoProgressTurns: 5 };
const dirs: string[] = [];
afterEach(() => {
  vi.unstubAllGlobals();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe('Token accounting', () => {
  it('includes cached input and reasoning output precisely once, and uses provider-reported total only when needed', () => {
    expect(reportedTotalTokens({ input_tokens: 20, output_tokens: 15, total_tokens: 35,
      input_tokens_details: { cached_tokens: 12 }, output_tokens_details: { reasoning_tokens: 10 } })).toBe(35);
    expect(reportedTotalTokens({ prompt_tokens: 30, completion_tokens: 9 })).toBe(39);
    expect(reportedTotalTokens({ total_tokens: 42 })).toBe(42);
    expect(reportedTotalTokens({ prompt_tokens: 5, completion_tokens: 8, total_tokens: 2 })).toBe(13);
    expect(reportedTotalTokens({ prompt_tokens: 20 })).toBeNull();
    expect(reportedTotalTokens(null)).toBeNull();
    expect(reportedTotalTokens({ total_tokens: -1 })).toBeNull();
  });

  it('retains lifetime usage after a month change and never invents a month for historical records', () => {
    const caps = { ...limits, maxTotalTokens: 100, maxMonthlyTokens: 60 };
    const records = [
      { simulationStep: 0, usage: { total_tokens: 53 } },
      { simulationStep: 0, usage: { total_tokens: 10 } },
      { simulationStep: 1, usage: { total_tokens: 10 } },
    ];
    expect(tokenBudgetSnapshot(caps, records, 0)).toMatchObject({ usedTotalTokens: 73, usedMonthlyTokens: 63, remainingTokens: 0 });
    // Reconstruct from the same serialized ledger, as on resume (no new allowance).
    expect(tokenBudgetSnapshot(caps, JSON.parse(JSON.stringify(records)), 1)).toMatchObject({
      remainingTotalTokens: 27, remainingMonthlyTokens: 50, remainingTokens: 27, unknownUsageRecords: 0,
    });
    expect(tokenBudgetSnapshot(caps, [{ usage: { total_tokens: 3 } }, { simulationStep: 1, usage: null }], 1))
      .toMatchObject({ usedTotalTokens: 3, unknownUsageRecords: 2 });
  });

  it('validates and durably snapshots optional limits and tool flags, without changing uncapped configurations', () => {
    const capped = parseClientConfig({ ...baseConfig, limits: { maxTotalTokens: 52, maxMonthlyTokens: 26 }, enableNotes: true, enableRules: false });
    expect(publicConfigSnapshot(capped)).toMatchObject({ limits: { maxTotalTokens: 52, maxMonthlyTokens: 26 }, enableNotes: true, enableRules: false });
    expect(parseClientConfig(baseConfig).limits).not.toHaveProperty('maxTotalTokens');
    expect(() => parseClientConfig({ ...baseConfig, limits: { maxMonthlyTokens: 0 } })).toThrow(/maxMonthlyTokens/);
    expect(() => parseClientConfig({ ...baseConfig, limits: { maxTotalTokens: 1.5 } })).toThrow(/maxTotalTokens/);
    expect(() => parseClientConfig({ ...baseConfig, enableNotes: 'yes' })).toThrow(/enableNotes/);
  });
});

describe('Provider cap', () => {
  it.each(['chat', 'responses'] as const)('accounts for truncated %s tool calls without executing them', async api => {
    const usage = { total_tokens: 125, input_tokens: 100, output_tokens: 25 };
    const fetchMock = vi.fn(async (_url: string, _init: RequestInit) => Response.json(api === 'chat'
      ? { id: 'limited-1', choices: [{ finish_reason: 'length', message: {
        role: 'assistant', tool_calls: [{ id: 'partial', type: 'function', function: { name: 'advance_time', arguments: '{"months":' } }],
      } }], usage }
      : { id: 'limited-1', status: 'incomplete', incomplete_details: { reason: 'max_output_tokens' },
        output: [{ type: 'function_call', status: 'incomplete' }], usage }));
    vi.stubGlobal('fetch', fetchMock);
    const provider = api === 'chat' ? new OpenAICompatibleProvider('https://example.test/v1', undefined) :
      new OpenAIResponsesProvider('https://example.test/v1', undefined);
    const request: ProviderRequest = {
      model: 'test-model', messages: [], tools: [],
      sampling: { maxOutputTokens: 25, requestTimeoutMs: 10_000, maxProviderRetries: 0 },
    };
    const result = await provider.complete(request);
    const payload = JSON.parse(String(fetchMock.mock.calls[0]![1].body));
    expect(payload).toMatchObject(api === 'chat' ? { max_completion_tokens: 25 } : { max_output_tokens: 25 });
    expect(result.finishReason).toBe('token_budget_truncated');
    expect(result.usage).toEqual(usage);
    expect(result.message.tool_calls).toBeUndefined();
    delete request.sampling.maxOutputTokens;
    await expect(provider.complete(request)).rejects.toThrow();
  });
});

const providerResponse = (usage: ProviderResponse['usage'], calls = false): ProviderResponse => ({
  id: 'test-response', requestedModel: 'mock', returnedModel: 'mock',
  usage, latencyMs: 1, systemFingerprint: null, serviceTier: null, rawResponse: {},
  finishReason: calls ? 'tool_calls' : 'stop',
  message: calls ? { role: 'assistant', content: null, tool_calls: [
    { id: 'read-controls', type: 'function', function: { name: 'get_controls', arguments: '{}' } },
  ] } : { role: 'assistant', content: 'Finished.' },
});

const fixture = (caps: Pick<RunLimits, 'maxTotalTokens' | 'maxMonthlyTokens'>) => {
  const dir = mkdtempSync(join(tmpdir(), 'banksim-budget-test-'));
  dirs.push(dir);
  writeFileSync(join(dir, 'prompt.txt'), 'Manage the bank.');
  writeFileSync(join(dir, 'config.json'), JSON.stringify({ ...baseConfig, limits: { ...limits, ...caps } }));
  const config = loadClientConfig(join(dir, 'config.json'), { PLAYER: 'test' });
  let step = 0;
  const commands: Record<string, unknown>[] = [];
  vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
    if (url.endsWith('/controls')) return Response.json({ controls: [] });
    if (url.endsWith('/reports')) return Response.json({ reports: [] });
    if (url.includes('/commands')) {
      if (init.method === 'GET') return Response.json({ error: { code: 'COMMAND_NOT_FOUND' } }, { status: 404 });
      const command = JSON.parse(String(init.body));
      commands.push(command);
      if (command.type !== 'advance_time' || command.payload.months !== 1) throw new Error('Expected a passive one-month advance');
      step += 1;
      return Response.json({ commandId: command.commandId, accepted: true, revision: step, simulationStep: step, status: step === 2 ? 'horizon_reached' : 'active' });
    }
    return Response.json({
      runId: baseConfig.runId, status: step === 2 ? 'horizon_reached' : 'active', revision: step, simulationStep: step,
      monthsRemaining: 2 - step, agentOverview: {}, evaluationLimits: { maxModelTurns: limits.maxModelTurns, maxToolCalls: limits.maxToolCalls },
    });
  });
  return { config, commands };
};

describe('Budgeted evaluation runner', () => {
  it('stops after an overrun, accounts the full response and never resets budget on resume', async () => {
    const { config } = fixture({ maxTotalTokens: 10 });
    const complete = vi.fn<ModelProvider['complete']>().mockResolvedValue(providerResponse({ input_tokens: 9, output_tokens: 2 }, true));
    const provider = { info: new DeterministicMockProvider().info, complete };
    const runner = await EvaluationRunner.start(config, provider);
    const outcome = await runner.run();
    expect(outcome.terminalReason).toBe('budget_exhausted');
    expect(outcome.usageRecords[0]).toMatchObject({ simulationStep: 0, usage: { input_tokens: 9, output_tokens: 2 } });
    expect(complete).toHaveBeenCalledTimes(1);
    expect(complete.mock.calls[0]![0].sampling).toMatchObject({ maxOutputTokens: 10, maxProviderRetries: 0 });
    expect(complete.mock.calls[0]![0].messages.at(-1)?.content).toContain('10 of 10 tokens');
    const resumed = await EvaluationRunner.resume(config, provider);
    expect((await resumed.run()).terminalReason).toBe('budget_exhausted');
    expect(complete).toHaveBeenCalledTimes(1);
  });

  it('does not send a run-wide budget of millions of tokens as a single-request output limit', async () => {
    const { config } = fixture({ maxTotalTokens: 5_000_000 });
    const complete = vi.fn<ModelProvider['complete']>().mockResolvedValue(providerResponse({ total_tokens: 100 }));
    const runner = await EvaluationRunner.start(config, { info: new DeterministicMockProvider().info, complete });
    expect((await runner.run()).terminalReason).toBe('model_finished');
    const request = complete.mock.calls[0]![0];
    expect(request.sampling).not.toHaveProperty('maxOutputTokens');
    expect(request.sampling.maxProviderRetries).toBe(0);
  });

  it('does not retry a lost response or permit resume with unaccounted spend under a cap', async () => {
    const { config } = fixture({ maxTotalTokens: 1_000 });
    const complete = vi.fn<ModelProvider['complete']>().mockRejectedValue(Object.assign(new Error('provider timeout'), {
      retryable: true, failureKind: 'timeout',
    }));
    const provider = { info: new DeterministicMockProvider().info, complete };
    const runner = await EvaluationRunner.start(config, provider);
    const result = await runner.run();
    expect(result.terminalReason).toBe('token_usage_unknown');
    expect(result.usageRecords).toMatchObject([{ simulationStep: 0, usage: null }]);
    expect(complete).toHaveBeenCalledTimes(1);
    await expect(EvaluationRunner.resume(config, provider)).rejects.toThrow(/terminal/);
  });

  it('stops on missing metering rather than executing unmetered actions or making more provider requests', async () => {
    const { config } = fixture({ maxMonthlyTokens: 20 });
    const complete = vi.fn<ModelProvider['complete']>().mockResolvedValue(providerResponse(null, true));
    const runner = await EvaluationRunner.start(config, { info: new DeterministicMockProvider().info, complete });
    const outcome = await runner.run();
    expect(outcome.terminalReason).toBe('token_usage_unknown');
    expect(outcome.usageRecords).toHaveLength(1);
    expect(outcome.toolCalls).toBe(0);
    expect(complete).toHaveBeenCalledTimes(1);
  });

  it('advances a locked-out month without another model call, then restores that month’s allowance only', async () => {
    const { config, commands } = fixture({ maxMonthlyTokens: 10, maxTotalTokens: 100 });
    const complete = vi.fn<ModelProvider['complete']>()
      .mockResolvedValueOnce(providerResponse({ total_tokens: 11 }, true))
      .mockResolvedValueOnce(providerResponse({ total_tokens: 2 }));
    const runner = await EvaluationRunner.start(config, { info: new DeterministicMockProvider().info, complete });
    const outcome = await runner.run();
    expect(outcome.terminalReason).toBe('model_finished');
    expect(commands).toHaveLength(1);
    expect(commands[0]).toMatchObject({ type: 'advance_time', expectedRevision: 0, payload: { months: 1 } });
    expect(outcome.modelTurns).toBe(2);
    expect(outcome.usageRecords.map(record => record.simulationStep)).toEqual([0, 1]);
    const notice = complete.mock.calls[1]![0].messages.at(-1)?.content;
    expect(notice).toContain('89 of 100 tokens');
    expect(notice).toContain('10 of 10 tokens');
  });
});
