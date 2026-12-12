import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { createBankSimServer, SimulatedProcessInterruption } from './app';
import { EvaluationStore } from './store';
import { loadPrivateScenarioRegistry } from './privateScenarios';

const adminToken = 'abcdefghij0123456789abcdefghij+/';
const headers = { authorization: `Bearer ${adminToken}` };
const opening = { engineVersion: 'test', scenarioId: null, seed: 123, horizonMonths: 3 };

it('keeps the final close details and honours a safety pause when resuming after the checkpoint', async ({ onTestFinished }) => {
  const store = new EvaluationStore(':memory:');
  const options = { store, adminToken, engineVersion: 'test', logger: false as const };
  let app = await createBankSimServer({ ...options, testHooks: {
    afterAdvanceMonthCommit: () => { throw new SimulatedProcessInterruption(); },
  } });
  onTestFinished(async () => { await app.close(); store.close(); });
  const run = await app.inject({ method: 'POST', url: '/admin/v1/runs', headers, payload: opening });
  expect(run.statusCode).toBe(201);
  const { runId } = run.json();
  const credentials = await app.inject({ method: 'POST', url: `/admin/v1/runs/${runId}/credentials`, headers, payload: {} });
  const player = { authorization: `Bearer ${credentials.json().token}` };
  const url = `/api/v1/runs/${runId}/commands`;
  const targets = { cet1: 0.9, leverage: 0.9, lcr: 9, nsfr: 9, irrbbEveLimit: 0.2 };
  const setting = await app.inject({ method: 'POST', url, headers: player, payload: {
    commandId: 'risk', expectedRevision: 0, type: 'set_risk_appetite', payload: { targets },
  } });
  expect(setting.json().accepted).toBe(true);
  const payload = { commandId: 'advance', expectedRevision: 1, type: 'advance_time', payload: { months: 3 } };
  expect((await app.inject({ method: 'POST', url, headers: player, payload })).statusCode).toBe(500);
  expect(store.getSession(runId)?.stopReason).toBe('safety_pause');
  const close = store.lastMonthClose(runId)!;
  await app.close();
  app = await createBankSimServer(options);
  const poll = await app.inject({ url: url + '/advance', headers: player });
  expect(poll.json()).toMatchObject({
    accepted: true, monthsClosed: 1, simulationStep: 1, stopReason: 'safety_pause',
    events: close.events,
    lastClose: { pausedForAttention: true, attribution: close.attribution, executions: close.executions },
  });
  const retry = await app.inject({ method: 'POST', url, headers: player, payload });
  expect(retry.json()).toEqual(poll.json());
  expect(store.listCheckpoints(runId)).toHaveLength(2);
  const reset = await app.inject({ method: 'POST', url, headers: player, payload: {
    commandId: 'reset', expectedRevision: 2, type: 'set_risk_appetite', payload: { targets: null },
  } });
  expect(reset.json().accepted).toBe(true);
  const controls = await app.inject({ url: `/api/v1/runs/${runId}/controls`, headers: player });
  expect(controls.json().riskAppetite).toMatchObject({ pendingReset: true, effective: null });
});

it('rejects invalid dates, limits read-only credentials and preserves HTTP error statuses', async ({ onTestFinished }) => {
  const store = new EvaluationStore(':memory:');
  const app = await createBankSimServer({ store, adminToken, engineVersion: 'test', logger: false, requestRateLimitMax: 7 });
  onTestFinished(async () => { await app.close(); store.close(); });
  const create = { method: 'POST' as const, url: '/admin/v1/runs', headers };
  const invalid = await app.inject({ ...create, payload: { ...opening, startDate: '2026-02-29' } });
  expect(invalid.json().error.code).toBe('INVALID_START_DATE');
  const malformed = await app.inject({ ...create, headers: { ...headers, 'content-type': 'application/json' }, payload: '{' });
  expect(malformed.statusCode).toBe(400);
  const run = await app.inject({ ...create, payload: { ...opening, startDate: '2028-02-29' } });
  expect(run.statusCode).toBe(201);
  const { runId } = run.json();
  const credential = await app.inject({ method: 'POST', url: `/admin/v1/runs/${runId}/credentials`, headers, payload: { scopes: ['player:read'] } });
  const get = (path: string) => app.inject({ url: `/api/v1/runs/${runId}/${path}`, headers: { authorization: `Bearer ${credential.json().token}` } });
  expect((await get('reports')).json().reports).toContainEqual(expect.objectContaining({ id: 'report.player_export', available: false }));
  expect((await get('export')).statusCode).toBe(403);
  expect((await get('reports/report.player_export')).statusCode).toBe(403);
  expect((await get('overview')).statusCode).toBe(429);
});

it('rejects private scenarios with unscorable objectives, failed openings or unreachable shocks', ({ onTestFinished }) => {
  const dir = mkdtempSync(join(tmpdir(), 'evaluation-'));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, 'scenario.json');
  const load = (override: object) => {
    writeFileSync(path, JSON.stringify([{ id: 'example', name: 'Example', description: 'Example', scheduledShocks: [], ...override }]));
    loadPrivateScenarioRegistry(path);
  };
  const objective = { label: 'Example', metric: ['roe'], direction: 'min', target: 0.05, weight: 1 };
  expect(() => load({ goals: { horizonMonths: 1, objectives: [objective] } })).toThrow(/objective fields/);
  expect(() => load({ initialStateOverride: { market: { macroModel: { termPremium: 0.1 } } } })).toThrow(/missing field/);
  expect(() => load({ initialStateOverride: { status: { hasFailed: true } } })).toThrow(/failed bank/);
  expect(() => load({ scheduledShocks: [{ stepNumber: 120, shock: { type: 'depositCompetition', retailRateIncrease: 0.01 } }] })).toThrow(/stepNumber/);
});

it('reads mixed legacy and compressed checkpoints and fetches only the opening session for replay', async ({ onTestFinished }) => {
  const store = new EvaluationStore(':memory:');
  const app = await createBankSimServer({ store, adminToken, engineVersion: 'test', logger: false });
  onTestFinished(async () => { await app.close(); store.close(); });
  const run = await app.inject({ method: 'POST', url: '/admin/v1/runs', headers, payload: opening });
  const { runId } = run.json();
  const openingJson = store.getRun(runId)!.sessionJson;
  expect(store.listCheckpointIndex(runId)[0].session_json).toBe(openingJson);
  const credential = await app.inject({ method: 'POST', url: `/admin/v1/runs/${runId}/credentials`, headers, payload: {} });
  const response = await app.inject({
    method: 'POST', url: `/api/v1/runs/${runId}/commands`,
    headers: { authorization: `Bearer ${credential.json().token}` },
    payload: { commandId: 'close', expectedRevision: 0, type: 'advance_time', payload: { months: 1 } },
  });
  expect(response.statusCode).toBe(200);
  const finalJson = store.getRun(runId)!.sessionJson;
  const size = store.db.prepare('SELECT SUM(length(session_json)) FROM checkpoints WHERE run_id=?').pluck().get(runId);
  expect(size).toBeLessThan(Buffer.byteLength(openingJson) + Buffer.byteLength(finalJson));
  store.db.prepare('UPDATE checkpoints SET session_json=? WHERE run_id=? AND step=0').run(openingJson, runId);
  const checkpoints = store.listCheckpoints(runId);
  expect(checkpoints.map(({ session_json }) => session_json)).toEqual([openingJson, finalJson]);
  // A metadata query must not even decompress the later snapshot.
  store.db.prepare('UPDATE checkpoints SET session_json=? WHERE run_id=? AND step=1').run(Buffer.from('invalid gzip'), runId);
  expect(store.listCheckpointIndex(runId)).toEqual([checkpoints[0], { ...checkpoints[1], session_json: null }]);
});
