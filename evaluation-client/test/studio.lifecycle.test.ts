import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { createBankSimServer } from '../../server/app';
import { EvaluationStore } from '../../server/store';
import { EvaluationRunner } from '../src/runner';
import { StudioAdminApi } from '../src/studio/adminApi';
import { parseStudioDefinition } from '../src/studio/definition';
import { StudioOrchestrator } from '../src/studio/orchestrator';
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
