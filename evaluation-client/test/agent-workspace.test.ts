import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { EvaluationRunner } from '../src/runner.js';
import { loadClientConfig } from '../src/config.js';
import { DeterministicMockProvider } from '../src/providers.js';
import { buildPlayerTools, parseToolDefinitionOverrides } from '../src/tools.js';
import { parseDecisionRule } from '../src/agentWorkspace.js';
import type { ModelProvider, ProviderResponse } from '../src/types.js';

const directories: string[] = [];
afterEach(() => {
  vi.unstubAllGlobals();
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true });
});

const response = (...calls: Array<[string, Record<string, unknown>]>): ProviderResponse => ({
  id: 'response', requestedModel: 'mock', returnedModel: 'mock', usage: { total_tokens: 0 }, latencyMs: 1,
  systemFingerprint: null, serviceTier: null, rawResponse: {}, finishReason: calls.length ? 'tool_calls' : 'stop',
  message: calls.length ? { role: 'assistant', content: null, tool_calls: calls.map(([name, args], i) => ({
    id: `call-${i}`, type: 'function', function: { name, arguments: JSON.stringify(args) },
  })) } : { role: 'assistant', content: 'Finished' },
});

const fixture = (options: { enableNotes?: boolean; enableRules?: boolean; horizon?: number; maxToolCalls?: number; lcrAt?: (step: number) => number; onCommand?: (command: Record<string, unknown>) => Response | undefined } = {}) => {
  const directory = mkdtempSync(join(tmpdir(), 'banksim-agent-workspace-'));
  directories.push(directory);
  const horizon = options.horizon ?? 2;
  const maxToolCalls = options.maxToolCalls ?? 30;
  writeFileSync(join(directory, 'prompt.txt'), 'Run BankSim.');
  writeFileSync(join(directory, 'config.json'), JSON.stringify({
    runId: 'workspace-test', serverUrl: 'http://localhost', playerTokenEnv: 'PLAYER',
    provider: { adapter: 'mock', model: 'mock', maxProviderRetries: 0 },
    promptFile: 'prompt.txt', outputDirectory: 'out', limits: { maxModelTurns: 30, maxToolCalls },
    enableNotes: options.enableNotes ?? true, enableRules: options.enableRules ?? true,
  }));
  const loaded = loadClientConfig(join(directory, 'config.json'), { PLAYER: 'test' });
  let step = 0;
  let revision = 0;
  const commands: Record<string, unknown>[] = [];
  const storedCommands = new Map<string, Record<string, unknown>>();
  vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
    if (url.endsWith('/controls')) return Response.json({ controls: [] });
    if (url.endsWith('/reports')) return Response.json({ reports: [] });
    if (url.includes('/commands')) {
      if (init.method === 'GET') {
        const stored = storedCommands.get(url.split('/').at(-1)!);
        return stored ? Response.json(stored) : Response.json({ error: { code: 'COMMAND_NOT_FOUND' } }, { status: 404 });
      }
      const command = JSON.parse(String(init.body)) as Record<string, unknown>;
      expect(command.expectedRevision).toBe(revision);
      commands.push(command);
      revision++;
      if (command.type === 'advance_time') step++;
      const data = { commandId: command.commandId, accepted: true, revision, simulationStep: step,
        status: step >= horizon ? 'horizon_reached' : 'active' };
      storedCommands.set(String(command.commandId), data);
      return options.onCommand?.(command) ?? Response.json(data);
    }
    return Response.json({
      runId: 'workspace-test', status: step >= horizon ? 'horizon_reached' : 'active', revision, simulationStep: step,
      monthsRemaining: horizon - step, agentOverview: { ratios: { lcr: options.lcrAt?.(step) ?? 1.01 } },
      evaluationLimits: { maxModelTurns: 30, maxToolCalls },
    });
  });
  const complete = vi.fn<ModelProvider['complete']>().mockResolvedValue(response());
  const provider = { info: new DeterministicMockProvider().info, complete };
  return { loaded, provider, complete, commands };
};
const rule = { id: 'liquidity', condition: { metric: 'ratios.lcr', operator: 'lt', threshold: 1.2 }, controls: { 'policy.loan.mortgage_selectivity': .8 } };

it('makes notes searchable and recoverable on resume without sending them automatically or mutating the bank', async () => {
  const { loaded, provider, complete, commands } = fixture();
  complete.mockResolvedValueOnce(response(['write_notes', { key: 'plan', text: 'Reduce risk after a capital breach.' }]))
    .mockRejectedValueOnce(new Error('provider offline'));
  const runner = await EvaluationRunner.start(loaded, provider);
  expect((await runner.run()).terminalReason).toBe('provider_error');
  const state = await EvaluationRunner.resume(loaded, provider);
  expect(state.getState().agentNotes).toEqual([{ key: 'plan', text: 'Reduce risk after a capital breach.', updatedStep: 0 }]);
  complete.mockResolvedValueOnce(response(['search_notes', { query: 'CAPITAL' }], ['read_notes', { key: 'plan' }]))
    .mockResolvedValueOnce(response(['write_notes', { key: 'plan', text: null }]));
  const outcome = await state.run();
  expect(outcome.agentNotes).toEqual([]);
  expect(commands).toHaveLength(0);
  expect(outcome.messages.filter(message => message.name === 'search_notes').at(-1)?.content).toContain('Reduce risk after a capital breach.');
  expect(outcome.messages.filter(message => message.name === 'read_notes').at(-1)?.content).toContain('Reduce risk after a capital breach.');
});

it('rejects unsupported rule targets and only exposes features opted into their toolset', () => {
  expect(buildPlayerTools().some(t => t.function.name === 'write_notes' || t.function.name === 'set_rule')).toBe(false);
  expect(buildPlayerTools({ enableNotes: true, enableRules: true }).some(t => t.function.name === 'set_rule')).toBe(true);
  expect(parseToolDefinitionOverrides({ set_rule: { enabled: false } })).toMatchObject({ set_rule: { enabled: false } });
  expect(() => parseDecisionRule({ ...rule, condition: { ...rule.condition, metric: 'private.secret' } })).toThrow(/metric/);
  expect(() => parseDecisionRule({ ...rule, controls: { 'policy.loan.mortgage_selectivity': 'shell command' } })).toThrow(/value/);
  expect(() => parseDecisionRule({ ...rule, controls: { 'draft.capitalMarkets': 5 } })).toThrow(/standing policies/);
});

it('performs a matched rule via ordinary validated commands before a close but skips it when the ratio improves', async () => {
  const { loaded, provider, complete, commands } = fixture({ lcrAt: step => step === 0 ? 1.01 : 1.4 });
  complete.mockResolvedValueOnce(response(['set_rule', rule], ['advance_time', { months: 1 }]))
    .mockResolvedValueOnce(response(['advance_time', { months: 1 }]));
  const runner = await EvaluationRunner.start(loaded, provider);
  const outcome = await runner.run();
  expect(outcome.terminalReason).toBe('horizon_reached');
  expect(outcome.toolCalls).toBe(4); // Set rule + two model advances + one rule mutation.
  expect(commands.map(c => c.type)).toEqual(['update_decisions', 'advance_time', 'advance_time']);
  expect(commands[0]?.payload).toEqual({ controls: rule.controls });
  expect(outcome.messages.filter(message => message.name === 'advance_time')[0]?.content).toContain('recurringRules');
});

it('resumes a rule command whose response was lost, without applying it a second time', async () => {
  let truncated = false;
  const { loaded, provider, complete, commands } = fixture({ horizon: 1, onCommand: command => {
    if (command.type === 'update_decisions' && !truncated) { truncated = true; return new Response('{"accepted":'); }
    return undefined;
  } });
  complete.mockResolvedValueOnce(response(['set_rule', rule], ['advance_time', { months: 1 }]));
  const runner = await EvaluationRunner.start(loaded, provider);
  expect((await runner.run()).terminalReason).toBe('interrupted');
  expect(commands.map(c => c.type)).toEqual(['update_decisions']);
  const resumed = await EvaluationRunner.resume(loaded, provider);
  const outcome = await resumed.run();
  expect(outcome.terminalReason).toBe('horizon_reached');
  expect(outcome.toolCalls).toBe(3);
  expect(commands.map(c => c.type)).toEqual(['update_decisions', 'advance_time']);
  expect(readFileSync(resumed.files.transcriptFile, 'utf8')).toContain('recurring_rule_action');
});

it('does not repeat a committed recurring action when stopped between rules and the monthly close', async () => {
  let runner: EvaluationRunner;
  const { loaded, provider, complete, commands } = fixture({ horizon: 1, onCommand: command => {
    if (command.type === 'update_decisions') runner.requestStop();
    return undefined;
  } });
  complete.mockResolvedValueOnce(response(['set_rule', rule], ['advance_time', { months: 1 }]));
  runner = await EvaluationRunner.start(loaded, provider);
  expect((await runner.run()).terminalReason).toBe('interrupted');
  expect(runner.getState().outstandingCommand).toBeUndefined();
  expect(runner.getState().pendingRuleAdvance?.nextRuleIndex).toBe(1);
  expect(commands.map(c => c.type)).toEqual(['update_decisions']);
  const resumed = await EvaluationRunner.resume(loaded, provider);
  expect((await resumed.run()).terminalReason).toBe('horizon_reached');
  expect(commands.map(c => c.type)).toEqual(['update_decisions', 'advance_time']);
});
