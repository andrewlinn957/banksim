import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { loadClientConfig } from '../src/config.js';
import { saveRunState } from '../src/state.js';
import { EvaluationRunner } from '../src/runner.js';
import { DeterministicMockProvider } from '../src/providers.js';
import type { LoadedConfig, ModelProvider, ProviderResponse } from '../src/types.js';

const response = (...tools: string[]): ProviderResponse => ({
  id: 'result', requestedModel: 'mock', returnedModel: 'mock', usage: null, latencyMs: 1,
  systemFingerprint: null, serviceTier: null, rawResponse: {}, finishReason: tools.length ? 'tool_calls' : 'stop',
  message: {
    role: 'assistant', content: tools.length ? null : 'Finished',
    tool_calls: tools.map((name, index) => ({
      id: String(index), type: 'function', function: { name, arguments: name === 'advance_time' ? '{"months":1}' : '{}' },
    })),
  },
});

let directory: string;
let loaded: LoadedConfig;
const complete = vi.fn<ModelProvider['complete']>();
const provider = { info: new DeterministicMockProvider().info, complete };
const command = vi.fn<(url: string, init: RequestInit) => Response>();
beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), 'banksim-resume-'));
  writeFileSync(join(directory, 'prompt.txt'), 'Run the simulation.');
  writeFileSync(join(directory, 'config.json'), JSON.stringify({
    runId: 'run-test', serverUrl: 'http://localhost', playerTokenEnv: 'PLAYER',
    provider: { adapter: 'mock', model: 'mock', maxProviderRetries: 0 },
    promptFile: 'prompt.txt', outputDirectory: 'out', limits: { maxModelTurns: 5, maxToolCalls: 5 },
  }));
  loaded = loadClientConfig(join(directory, 'config.json'), { PLAYER: 'test' });
  complete.mockReset().mockResolvedValue(response());
  command.mockReset().mockImplementation(() => { throw new Error('Unexpected command'); });
  vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
    if (url.includes('/commands')) return command(url, init);
    if (url.endsWith('/controls')) return Response.json({ controls: [] });
    if (url.endsWith('/reports')) return Response.json({ reports: [] });
    return Response.json({
      runId: 'run-test', status: 'active', revision: 0, simulationStep: 0, monthsRemaining: 1,
      agentOverview: { bank: 'A$&B' }, evaluationLimits: { maxModelTurns: 5, maxToolCalls: 5 },
    });
  });
});

afterEach(() => {
  vi.unstubAllGlobals();
  rmSync(directory, { recursive: true, force: true });
});

it('retains an entire over-budget tool turn and delivers matching results after an authorised extension', async () => {
  loaded.config.limits.maxToolCalls = 1;
  complete.mockResolvedValueOnce(response('get_overview', 'get_controls'));
  const initial = await EvaluationRunner.start(loaded, provider);
  expect(await initial.run()).toMatchObject({ terminalReason: 'budget_exhausted', toolCalls: 0 });
  loaded.config.limits.maxToolCalls = 6;
  await expect(EvaluationRunner.resume(loaded, provider)).rejects.toThrow(/assigned budget/);
  loaded.config.limits.maxToolCalls = 3;
  const resumed = await EvaluationRunner.resume(loaded, provider);
  expect(await resumed.run()).toMatchObject({ terminalReason: 'model_finished', toolCalls: 2, modelTurns: 2 });
  expect(complete.mock.calls[1]![0].messages.slice(-3)).toMatchObject([
    { role: 'assistant' }, { role: 'tool', tool_call_id: '0' }, { role: 'tool', tool_call_id: '1' },
  ]);
});

it('enforces no-progress limits across resume and blocks disabled commands even when requested', async () => {
  loaded.config.limits.maxNoProgressTurns = 1;
  loaded.config.toolDefinitionOverrides = { advance_time: { enabled: false } };
  complete.mockResolvedValueOnce(response('advance_time'));
  const initial = await EvaluationRunner.start(loaded, provider);
  expect(await initial.run()).toMatchObject({ terminalReason: 'budget_exhausted', noProgressTurns: 1 });
  expect(command).not.toHaveBeenCalled();
  const resumed = await EvaluationRunner.resume(loaded, provider);
  expect(await resumed.run()).toMatchObject({ terminalReason: 'budget_exhausted' });
  expect(complete).toHaveBeenCalledTimes(1);
  loaded.config.limits.maxNoProgressTurns = 2;
  expect(await (await EvaluationRunner.resume(loaded, provider)).run()).toMatchObject({ terminalReason: 'model_finished' });
});

it('resumes after a timeout without replacing the original instructions or losing literal briefing text', async () => {
  complete.mockRejectedValueOnce(Object.assign(new Error('timeout'), { failureKind: 'timeout' }));
  const initial = await EvaluationRunner.start(loaded, provider);
  expect(await initial.run()).toMatchObject({ terminalReason: 'provider_timeout' });
  expect(complete.mock.calls[0]![0].messages[1]?.content).toContain('A$&B');
  loaded.config.systemInstruction = 'Different system text';
  await expect(EvaluationRunner.resume(loaded, provider)).rejects.toThrow(/instruction/);
  delete loaded.config.systemInstruction;
  expect(await (await EvaluationRunner.resume(loaded, provider)).run()).toMatchObject({ terminalReason: 'model_finished', modelTurns: 2 });
});

it('honours rate limits and reconciles a truncated command response without repeating the mutation', async () => {
  complete.mockResolvedValueOnce(response('advance_time'));
  command.mockReturnValueOnce(Response.json({}, { status: 429, headers: { 'retry-after': '0' } }))
    .mockReturnValueOnce(Response.json({ error: { code: 'COMMAND_NOT_FOUND' } }, { status: 404 }))
    .mockReturnValueOnce(new Response('{"accepted":'));
  const initial = await EvaluationRunner.start(loaded, provider);
  const interrupted = await initial.run();
  expect(interrupted.terminalReason).toBe('interrupted');
  const commandId = interrupted.outstandingCommand!.commandId;
  const originalFetch = globalThis.fetch;
  vi.stubGlobal('fetch', async () => Response.json({ error: { code: 'INCOMPATIBLE_ENGINE' } }, { status: 409 }));
  await expect(EvaluationRunner.resume(loaded, provider)).rejects.toThrow(/engine build.*Node runtime/);
  vi.stubGlobal('fetch', originalFetch);
  command.mockReturnValueOnce(Response.json({
    commandId, accepted: true, revision: 1, simulationStep: 1, status: 'horizon_reached',
  }));
  const resumed = await EvaluationRunner.resume(loaded, provider);
  expect(await resumed.run()).toMatchObject({ terminalReason: 'horizon_reached', simulationStep: 1, modelTurns: 1, toolCalls: 1 });
  expect(command.mock.calls.filter(([, init]) => init.method === 'POST')).toHaveLength(1);
  expect(command.mock.calls.at(-1)![0]).toContain(commandId);
});

it.each([false, true])('preserves intact call pairs, reasoning and the recorded history window (legacy=%s)', async (legacy) => {
  loaded.config.limits = { maxModelTurns: 30, maxToolCalls: 30, maxNoProgressTurns: 30 };
  const realFetch = globalThis.fetch;
  vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
    const result = await realFetch(url, init);
    if (!url.endsWith('/overview')) return result;
    return Response.json({ ...await result.json(), evaluationLimits: { maxModelTurns: 30, maxToolCalls: 30 } });
  });
  for (let i = 0; i < 27; i++) {
    const turn = response('get_controls');
    turn.message.tool_calls![0]!.id = String(i);
    turn.message.responsesOutputItems = [{ type: 'reasoning', id: 'reasoning-' + i }];
    complete.mockResolvedValueOnce(turn);
  }
  let runner = await EvaluationRunner.start(loaded, provider);
  if (legacy) {
    runner.getState().evaluationProvenance!.contextManagementPolicy = 'manual-transcript-windowed-tool-results-v1';
    saveRunState(runner.files, runner.getState());
    runner = await EvaluationRunner.resume(loaded, provider);
  }
  const state = await runner.run();
  const last = complete.mock.calls.at(-1)![0].messages;
  expect(last.slice(0, 3)).toEqual(state.messages.slice(0, 3));
  const offset = legacy ? 3 : 4;
  const omitted = legacy ? 0 : 3;
  if (!legacy) expect(last[3]).toMatchObject({ role: 'system', content: expect.stringContaining('omitted') });
  expect(last).toHaveLength(offset + (27 - omitted) * 2);
  for (let i = 0; i < 27 - omitted; i++) {
    expect(last[offset + 2 * i]?.responsesOutputItems).toEqual([{ type: 'reasoning', id: 'reasoning-' + (i + omitted) }]);
    expect(last[offset + 2 * i + 1]).toMatchObject({ role: 'tool', tool_call_id: String(i + omitted) });
  }
  expect(last.filter((m) => m.role === 'tool' && m.content?.includes('httpStatus'))).toHaveLength(6);
  const saved = EvaluationRunner.attach(loaded, provider).getState().messages;
  expect(saved.filter((m) => m.responsesOutputItems)).toHaveLength(27);
  expect(saved.filter((m) => m.role === 'tool' && m.content?.includes('httpStatus'))).toHaveLength(27);
});
