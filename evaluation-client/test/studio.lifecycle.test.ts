import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { createBankSimServer } from '../../server/app';
import { EvaluationStore } from '../../server/store';
import { EvaluationRunner } from '../src/runner';
import { StudioAdminApi } from '../src/studio/adminApi';
import { parseStudioDefinition } from '../src/studio/definition';
import { StudioOrchestrator } from '../src/studio/orchestrator';
import { readEconomicMetrics } from '../src/studio/economic-store';
import type { StudioEconomicPoint } from '../src/studio/types';
import { loadStoredEval, saveNewEval, studioRoot, updateStoredEval } from '../src/studio/persistence';

const definition = {
  id: 'comparison-run', name: 'Comparison', prompt: 'Manage the bank.', objectives: ['Test objective'],
  serverUrl: 'http://localhost:8080', scenarioId: 'supervisory-review', seed: 93,
  startDate: '2028-02-29', horizonMonths: 3,
  candidates: ['first', 'second'].map((id) => ({ id, label: id, adapter: 'mock', model: 'test' })),
};
const adminToken = 'studio-test-admin-token-1234567890123456789';

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

it('rejects ambiguous dates, impossible dates and colliding candidate artifact paths', () => {
  for (const startDate of ['2026-02-29', '01/02/2026', '2026-02-01T00:00:00']) {
    expect(() => parseStudioDefinition({ ...definition, startDate })).toThrow(/startDate/);
  }
  const candidates = definition.candidates.map((candidate) => ({ ...candidate, id: 'duplicate' }));
  expect(() => parseStudioDefinition({ ...definition, candidates })).toThrow(/IDs/);
});

it('keeps the local administrator token bound to the launched server', () => {
  vi.stubEnv('BANKSIM_LOCAL_API_URL', definition.serverUrl);
  expect(() => new StudioAdminApi('http://localhost:9000', adminToken)).toThrow(/own BankSim/);
});

it('stops the whole queue, resumes matched runs and recovers finalisation without replaying the provider', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'banksim-studio-lifecycle-'));
  const root = studioRoot(directory);
  const store = new EvaluationStore(':memory:');
  const server = await createBankSimServer({ store, adminToken, engineVersion: 'lifecycle-v1', logger: false });
  try {
    const serverUrl = await server.listen({ host: '127.0.0.1', port: 0 });
    vi.stubEnv('BANKSIM_LOCAL_API_URL', serverUrl);
    vi.stubEnv('STUDIO_TEST_ADMIN', adminToken);
    vi.stubEnv('BANKSIM_STUDIO_PLAYER_COMPARISON_RUN_0', 'existing-value');
    const admin = new StudioAdminApi(serverUrl, adminToken);
    const studio = new StudioOrchestrator(root, 'STUDIO_TEST_ADMIN');
    const { id } = definition;
    saveNewEval(root, parseStudioDefinition({ ...definition, serverUrl }));
    const run = EvaluationRunner.prototype.run;
    const runs = vi.spyOn(EvaluationRunner.prototype, 'run').mockImplementationOnce(function (this: EvaluationRunner) {
      expect(studio.stop(id)).toBe(true);
      return run.call(this);
    });
    await studio.run(id);
    const stopped = loadStoredEval(root, id);
    expect(stopped.manifest.candidates[0]?.result?.terminalReason).toBe('interrupted');
    expect(stopped.manifest.candidates[1]).toMatchObject({ status: 'pending' });
    expect(stopped.manifest.candidates[1]?.runId).toBeUndefined();
    expect(process.env.BANKSIM_STUDIO_PLAYER_COMPARISON_RUN_0).toEqual('existing-value');
    const first = stopped.manifest.candidates[0]!.runId!;
    const definitionFile = join(stopped.directory, 'definition.json');
    writeFileSync(definitionFile, JSON.stringify({ ...stopped.definition, objectives: ['Different objective'] }));
    await expect(studio.run(id, true)).rejects.toThrow(/definition changed/);
    writeFileSync(definitionFile, JSON.stringify(stopped.definition));
    const external = await admin.issuePlayerToken(first);
    await studio.run(id, true);
    const finished = loadStoredEval(root, id);
    expect(finished.manifest.candidates.map((item) => item.error)).toEqual([undefined, undefined]);
    expect(finished.manifest.status).toBe('completed');
    expect(finished.manifest.candidates[0]?.runId).toBe(first);
    expect(store.listCredentials(first).filter((item) => !item.revokedAt).map((item) => item.credentialId)).toEqual([external.credentialId]);
    for (const item of finished.manifest.candidates) {
      expect(store.getRun(item.runId!)?.status).toBe('owner_stopped');
      expect(item.result?.scenarioScore).toBeTypeOf('number');
    }

    // Simulate loss of the final Studio write after the client reached its terminal state.
    finished.manifest.status = 'running';
    finished.manifest.candidates[0]!.status = 'running';
    delete finished.manifest.candidates[0]!.result;
    updateStoredEval(finished);
    runs.mockClear();
    vi.spyOn(EvaluationRunner.prototype, 'collectScenarioEvaluation').mockRejectedValueOnce(new Error('Report request failed'));
    await studio.run(id, true);
    expect(runs).not.toHaveBeenCalled();
    expect(loadStoredEval(root, id).manifest.candidates[0]?.result).toMatchObject({
      terminalReason: 'model_finished', scenarioScore: null, warnings: ['Scenario evaluation unavailable'],
    });
    await studio.deleteCandidateRun(id, 'first');
    expect(store.getRun(first)).toBeUndefined();
    expect(loadStoredEval(root, id).manifest.status).toBe('completed');

    // A paused run is still active on the server. Explicit deletion must close it first.
    const paused = await admin.createRun({
      engineVersion: 'lifecycle-v1', scenarioId: null, seed: 1, startDate: definition.startDate,
      horizonMonths: 1, limits: { maxModelTurns: 1, maxToolCalls: 1 },
    });
    const pending = saveNewEval(root, parseStudioDefinition({ ...definition, id: 'paused', serverUrl }));
    pending.manifest.candidates[0]!.runId = paused.runId;
    updateStoredEval(pending);
    await studio.deleteCandidateRun('paused', 'first');
    expect(store.getRun(paused.runId)).toBeUndefined();
  } finally {
    await server.close();
    store.close();
    rmSync(directory, { recursive: true, force: true });
  }
}, 60_000);

it('runs matched seed blocks with passive baselines, full-horizon metrics, and isolated artifacts', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'banksim-studio-trials-'));
  const root = studioRoot(directory);
  const store = new EvaluationStore(':memory:');
  const server = await createBankSimServer({ store, adminToken, engineVersion: 'trials-v1', logger: false });
  try {
    const serverUrl = await server.listen({ host: '127.0.0.1', port: 0 });
    vi.stubEnv('BANKSIM_LOCAL_API_URL', serverUrl);
    vi.stubEnv('STUDIO_TEST_ADMIN', adminToken);
    const studio = new StudioOrchestrator(root, 'STUDIO_TEST_ADMIN');
    const saved = saveNewEval(root, parseStudioDefinition({
      ...definition, serverUrl, scenarioId: null, horizonMonths: 1, trialCount: 2, includePassiveBaseline: true,
      maxTotalTokens: 10_000, maxMonthlyTokens: 5_000, candidates: definition.candidates.slice(0, 1),
    }));
    const expected = saved.manifest.candidates.map(item => [item.modelCandidateId, item.seed, Boolean(item.baseline)]);
    expect(expected).toEqual([['first', 93, false], ['__passive_baseline__', 93, true], ['first', 94, false], ['__passive_baseline__', 94, true]]);
    await studio.run(definition.id);
    const finished = loadStoredEval(root, definition.id);
    expect(finished.manifest.status).toBe('completed');
    expect(new Set(finished.manifest.candidates.map(item => item.runId)).size).toBe(4);
    expect(new Set(finished.manifest.candidates.map(item => item.outputDirectory)).size).toBe(4);
    expect(Object.keys(finished.manifest.runManifestHashes ?? {})).toEqual(['0', '1']);
    const metrics = readEconomicMetrics(root, definition.id);
    expect(metrics.size).toBe(4);
    expect(readFileSync(join(finished.directory, 'manifest.json'), 'utf8')).not.toContain('"economicMetrics":');
    for (const item of finished.manifest.candidates) {
      expect(store.getRun(item.runId!)?.manifest.seed).toEqual(item.seed);
      expect(item.result?.terminalReason).toEqual('horizon_reached');
      expect(item.result?.economicMetricsStored).toBe(true);
      expect(metrics.get(item.candidateId)).toMatchObject([
        { step: 0, cumulativeProfit: 0, totalAssets: expect.any(Number), netIncome: null },
        { step: 1, cumulativeProfit: expect.any(Number), totalAssets: expect.any(Number), netIncome: expect.any(Number), sharePrice: expect.any(Number), totalCapital: expect.any(Number) },
      ]);
      if (item.baseline) {
        expect(item.result).toMatchObject({
          modelTurns: 0, toolCalls: 1, tokenUsage: { inputTokens: 0, outputTokens: 0, estimatedUsd: 0 },
          evaluationProvenance: { provider: { adapter: 'passive' } },
        });
        expect(store.listCommands(item.runId!)).toHaveLength(1);
      } else {
        expect(item.result?.tokenBudget).toMatchObject({ maxTotalTokens: 10_000, maxMonthlyTokens: 5_000 });
      }
    }
    const { aggregateTrials } = await import('../src/studio/economics');
    const aggregate = aggregateTrials(finished.definition, finished.manifest.candidates, metrics);
    expect(aggregate).toMatchObject([
      { modelCandidateId: 'first', totalRuns: 2, survivedRuns: 2, metrics: { marketCap: { n: 2 } }, pairedVsBaseline: { marketCap: { n: 2 } } },
      { modelCandidateId: '__passive_baseline__', totalRuns: 2, survivedRuns: 2, metrics: { marketCap: { n: 2 } }, pairedVsBaseline: {} },
    ]);
    // Remove a trial entry; it must not remove the other replicate from history or statistics.
    const deletedRunId = finished.manifest.candidates[0]!.runId!;
    await studio.deleteCandidateRun(definition.id, finished.manifest.candidates[0]!.candidateId);
    const afterDeletion = loadStoredEval(root, definition.id);
    expect(store.getRun(deletedRunId)).toBeUndefined();
    const remainingMetrics = readEconomicMetrics(root, definition.id);
    expect(remainingMetrics.has(finished.manifest.candidates[0]!.candidateId)).toBe(false);
    expect(remainingMetrics.size).toBe(3);
    expect(aggregateTrials(afterDeletion.definition, afterDeletion.manifest.candidates, remainingMetrics)[0]).toMatchObject({
      totalRuns: 1, metrics: { marketCap: { n: 1 } }, pairedVsBaseline: { marketCap: { n: 1 } },
    });

    // A passive baseline keeps advancing to the full horizon even if its model
    // counterpart chooses to finish after only one simulated month.
    const longer = saveNewEval(root, parseStudioDefinition({
      ...definition, id: 'longer-passive', serverUrl, scenarioId: null, horizonMonths: 3,
      includePassiveBaseline: true, candidates: definition.candidates.slice(0, 1),
    }));
    await studio.run(longer.definition.id);
    const longResult = loadStoredEval(root, longer.definition.id);
    const [early, passive] = longResult.manifest.candidates;
    expect(early?.result).toMatchObject({ terminalReason: 'model_finished', simulationStep: 1 });
    expect(passive?.result).toMatchObject({ terminalReason: 'horizon_reached', simulationStep: 3, modelTurns: 0, toolCalls: 3 });
    expect(store.listCommands(passive!.runId!).map(command => command.request)).toEqual(
      [0, 1, 2].map(expectedRevision => ({ commandId: expect.any(String), expectedRevision, type: 'advance_time', payload: { months: 1 } })),
    );
    const longMetrics = readEconomicMetrics(root, longer.definition.id);
    expect(longMetrics.get(passive!.candidateId)?.map(point => point.step)).toEqual([0, 1, 2, 3]);
    const passDirectory = join(passive!.outputDirectory!, 'client-run', passive!.runId!);
    const transcript = readFileSync(join(passDirectory, 'transcript.jsonl'), 'utf8').trim().split('\n').map(line => JSON.parse(line));
    expect(transcript[0]).toMatchObject({ type: 'client_run_started', adapter: 'passive', messages: [], toolDefinitions: [] });
    expect(transcript.filter(event => event.type === 'model_response')).toHaveLength(0);
    expect(transcript.filter(event => event.type === 'player_command_completed').map(event => event.requestBody.type)).toEqual(['advance_time', 'advance_time', 'advance_time']);
    const exported = JSON.parse(readFileSync(join(passDirectory, 'player-export.json'), 'utf8'));
    expect(exported.extract.run.series.months).toHaveLength(4);
    expect(aggregateTrials(longResult.definition, longResult.manifest.candidates, longMetrics)).toMatchObject([
      { earlyFinishes: 1, survivedRuns: 0, metrics: {}, pairedVsBaseline: {} },
      { earlyFinishes: 0, survivedRuns: 1, metrics: { marketCap: { n: 1 } } },
    ]);
  } finally {
    await server.close();
    store.close();
    rmSync(directory, { recursive: true, force: true });
  }
}, 60_000);

it('excludes early and failed runs from full-horizon and paired endpoint summaries', async () => {
  const { aggregateTrials } = await import('../src/studio/economics');
  const def = parseStudioDefinition({ ...definition, horizonMonths: 2, trialCount: 2, includePassiveBaseline: true, candidates: definition.candidates.slice(0, 1) });
  const { makeTrials } = await import('../src/studio/trials');
  const items = makeTrials(def);
  const metrics = new Map<string, StudioEconomicPoint[]>();
  for (const item of items) {
    item.status = 'completed';
    const early = !item.baseline && item.trialIndex === 1;
    const end = early ? 1 : 2;
    item.result = { terminalReason: early ? 'model_finished' : 'horizon_reached', simulationStep: end };
    metrics.set(item.candidateId, [{ step: end, month: '2028-04', marketCap: item.baseline ? 100 : 130, netIncome: null,
      totalAssets: null, sharePrice: null, cet1: null, lcr: null, nsfr: null, leverage: null, totalCapital: null,
      customerDeposits: null, grossLoans: null, dividends: null, cumulativeProfit: null, cumulativeDividends: null, cet1Headroom: null }]);
  }
  expect(aggregateTrials(def, items, metrics)[0]).toMatchObject({
    totalRuns: 2, completedRuns: 2, survivedRuns: 1, earlyFinishes: 1, metrics: { marketCap: { n: 1, mean: 130 } }, pairedVsBaseline: { marketCap: { n: 1, mean: 30 } },
  });
});

it('preserves native Claude messages, tool results and remaining budget across a Studio restart', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'banksim-native-'));
  const root = studioRoot(directory);
  const store = new EvaluationStore(':memory:');
  const server = await createBankSimServer({ store, adminToken, engineVersion: 'native-v1', logger: false });
  try {
    const serverUrl = await server.listen({ host: '127.0.0.1', port: 0 });
    vi.stubEnv('BANKSIM_LOCAL_API_URL', serverUrl);
    vi.stubEnv('STUDIO_ADMIN', adminToken);
    vi.stubEnv('ANTHROPIC_API_KEY', 'synthetic-native-test-key');
    const studio = new StudioOrchestrator(root, 'STUDIO_ADMIN');
    const { id } = definition;
    const native = { adapter: 'anthropic-messages', model: 'claude-sonnet-4-6', reasoningEffort: 'high', label: 'High effort' };
    saveNewEval(root, parseStudioDefinition({ ...definition, serverUrl, candidates: [native], scenarioId: null, horizonMonths: 1, maxTotalTokens: 8000 }));
    const originalFetch = globalThis.fetch;
    const requests: Array<{ system: string; tools: unknown[]; messages: Array<{ role: string; content: unknown }>; max_tokens: number }> = [];
    vi.stubGlobal('fetch', async (input: string | URL, init: RequestInit) => {
      const url = String(input);
      if (url.startsWith(serverUrl + '/')) return originalFetch(input, init);
      if (url !== 'https://api.anthropic.com/v1/messages') throw new Error('Unexpected external URL');
      requests.push(JSON.parse(String(init.body)));
      const index = requests.length;
      if (index === 3) studio.stop(id);
      return Response.json({
        type: 'message', role: 'assistant', id: 'msg_' + index, model: native.model, stop_reason: 'tool_use',
        content: [{ type: 'thinking', thinking: '', signature: 'opaque-' + index },
          { type: 'tool_use', id: 'toolu_' + index, name: index < 9 ? 'get_overview' : 'advance_time',
            input: index < 9 ? {} : { months: 1 } }],
        usage: { input_tokens: 50, cache_read_input_tokens: 20, cache_creation_input_tokens: 10,
          output_tokens: 20, output_tokens_details: { thinking_tokens: 8 } },
      });
    });
    await studio.run(id);
    const paused = loadStoredEval(root, id).manifest.candidates[0]!;
    expect(paused.result?.terminalReason, paused.error).toBe('interrupted');
    await new StudioOrchestrator(root, 'STUDIO_ADMIN').run(id, true);
    const finished = loadStoredEval(root, id).manifest.candidates[0]!;
    expect(finished.result, finished.error).toMatchObject({
      terminalReason: 'horizon_reached', modelTurns: 9, toolCalls: 9,
      evaluationProvenance: { provider: { adapter: 'anthropic-messages' }, reasoningEffort: 'high',
        contextManagementPolicy: 'anthropic-append-only-v1' },
      tokenUsage: { inputTokens: 720, outputTokens: 180, reasoningTokens: 72 },
    });
    expect(store.listCommands(finished.runId!)).toHaveLength(1);
    expect(requests).toHaveLength(9);
    requests.forEach((request, index) => {
      expect(request).toMatchObject({ system: requests[0]!.system, max_tokens: 8000 - index * 100,
        output_config: { effort: 'high' }, thinking: { type: 'adaptive' } });
      expect(request.tools).toEqual(requests[0]!.tools);
      if (!index) return;
      const previous = requests[index - 1]!.messages;
      expect(request.messages.slice(0, previous.length)).toEqual(previous);
      expect(request.messages[previous.length]).toMatchObject({ role: 'assistant', content: [
        { type: 'thinking', signature: 'opaque-' + index }, { type: 'tool_use', id: 'toolu_' + index },
      ] });
      expect(request.messages.at(-1)).toMatchObject({ role: 'user', content: expect.stringContaining('tokens remaining') });
    });
    const transcript = readFileSync(join(finished.outputDirectory!, 'client-run', finished.runId!, 'transcript.jsonl'), 'utf8');
    expect(transcript).not.toContain('synthetic-native-test-key');
    const events = transcript.trim().split('\n').map(line => JSON.parse(line));
    expect(events.filter(event => event.type === 'model_response').map(event => event.requestPayload)).toEqual(requests);
  } finally { vi.unstubAllGlobals(); await server.close(); store.close(); rmSync(directory, { recursive: true, force: true }); }
}, 60_000);
