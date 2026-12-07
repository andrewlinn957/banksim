import assert from 'node:assert/strict';
import { cloneBankState } from '../src/engine/clone';
import type { Shock } from '../src/domain/shocks';
import { prepareScenarioSession } from '../src/application/scenarioSession';
import { SimulationController } from '../src/application/simulationController';
import { createPlayerSessionState, closePlayerSessionMonth, type BrowserPlayerSession } from '../src/application/playerSession';
import { queuePlayerSessionTransaction } from '../src/application/playerSessionCommands';
import { canonicalBankStateHash } from '../src/application/sessionCodec';
import { compactBrowserSession, compressGameSave } from '../src/application/publicSaveFormat';
import { createMonthlyReportingRecord } from '../src/presentation/monthlyReporting';
import { buildPlayerRunExtract } from '../src/application/playerExport';
import { actionsForStrategy, type CalibrationStrategyId } from '../src/engine/integratedCalibration';
import { captureSparseMonth, createReplaySave, encodeReplaySave, compressReplaySave, decodeReplaySave, restoreReplaySave, type SparseMonth } from '../src/application/replaySavePrototype';

const exportRun = (session: BrowserPlayerSession) => buildPlayerRunExtract({
  bankState: session.bankState, stateHistory: session.stateHistory, simConfig: session.config,
  timeline: session.timeline, events: session.eventLog,
});

async function benchmark(name: string, session: BrowserPlayerSession, hashes: string[], sparse?: SparseMonth[]) {
  const snapshotBytes = (await compressGameSave(session)).byteLength;
  const baseline = exportRun(session);
  for (const kind of sparse ? ['actions', 'policy'] as const : ['actions'] as const) {
    const save = await createReplaySave(session, hashes, kind === 'policy' ? sparse : undefined);
    const rawBytes = Buffer.byteLength(encodeReplaySave(save));
    let t = performance.now();
    const bytes = await compressReplaySave(save);
    const encodeMs = performance.now() - t;
    t = performance.now();
    const restored = await restoreReplaySave(await decodeReplaySave(bytes));
    const restoreMs = performance.now() - t;
    // Full current state, every historical reporting record, exact decisions, events,
    // snapshots, attribution, current drafts and queued transactions.
    assert.deepEqual(restored, session, name + ' ' + kind + ': reconstructed session differs');
    assert.deepEqual(exportRun(restored), baseline, name + ' ' + kind + ': export differs');
    const next = closePlayerSessionMonth(restored, new SimulationController(restored.config));
    const expected = closePlayerSessionMonth(session, new SimulationController(session.config));
    assert.equal(next.accepted, expected.accepted);
    assert.deepEqual(next, expected, name + ' ' + kind + ': next close differs');
    assert(bytes.byteLength < 64 * 1024, 'Replay exceeds 64 KiB target');
    if (name === 'default' && kind === 'actions') {
      const corrupt = { ...save, hashes: [...save.hashes] };
      corrupt.hashes[1] = '0'.repeat(64);
      await assert.rejects(() => restoreReplaySave(corrupt), /State hash mismatch at month 1/);
      await assert.rejects(() => restoreReplaySave({ ...save, engine: 'unknown' }), /Unsupported replay engine/);
    }
    console.log('REPLAY_RESULT ' + JSON.stringify({ name, kind, months: session.timeline.length,
      terminal: session.status, snapshotBytes, rawBytes, compressedBytes: bytes.byteLength,
      encodeMs: Math.round(encodeMs), restoreMs: Math.round(restoreMs),
      exactMonthlyHashes: true, exactSession: true, exactExport: true, exactContinuation: true,
      processPeakRssKiB: process.resourceUsage().maxRSS }));
  }
}

async function gui(name: string, scenarioId: string | null, seed: number, managed: boolean) {
  const prepared = prepareScenarioSession(scenarioId, { seed, startDate: '2025-12-31T00:00:00.000Z' });
  const controller = new SimulationController(prepared.config);
  let session = compactBrowserSession(createPlayerSessionState({ runId: 'replay-' + name, scenarioId, prepared, controller, safetyPause: false }));
  const hashes = [await canonicalBankStateHash(session.bankState)];
  const sparse: SparseMonth[] = [];
  for (let month = 0; month < 120 && session.status === 'active'; month++) {
    let before = session;
    if (managed && month % 12 === 0) {
      before = { ...before, actionForm: { ...before.actionForm,
        retailCurrentAccountRate: 'spread:' + String(month % 24 === 0 ? 0 : -10),
        mortgageRate: 'spread:' + String(month % 24 === 0 ? 10 : 20),
        dividendPayoutRatio: '10%',
      }, revision: before.revision + 1 };
    }
    if (managed && month % 24 === 3) {
      before = { ...before, actionForm: { ...before.actionForm, giltTradeDirection: 'buy', giltTradeAmount: '10m' } };
      const queued = queuePlayerSessionTransaction(before, 'giltTrade');
      if (queued.accepted) before = queued.session;
      else throw new Error('Could not queue fixture gilt trade');
    }
    if (managed && month === 2) {
      before = { ...before, eventLog: [...before.eventLog, { id: 'ui-test-event', severity: 'info', message: 'Test UI note', timestamp: 12345 }] };
    }
    const row = captureSparseMonth(session, before);
    const result = closePlayerSessionMonth(before, controller);
    assert(result.accepted, name + ': rejected close at ' + month);
    sparse.push(row);
    session = compactBrowserSession(result.session);
    hashes.push(await canonicalBankStateHash(session.bankState));
  }
  if (name === 'default') assert.equal(session.timeline.length, 120);
  if (session.status === 'active') {
    // Preserve current pending drafts and transaction IDs independently of history.
    session = { ...session, actionForm: { ...session.actionForm, giltTradeDirection: 'buy', giltTradeAmount: '10m' } };
    const queued = queuePlayerSessionTransaction(session, 'giltTrade');
    if (queued.accepted) session = queued.session;
    session = { ...session, actionForm: { ...session.actionForm, mortgageRate: 'spread:25' }, revision: session.revision + 1 };
  }
  await benchmark(name, session, hashes, sparse);
}

async function calibration(strategy: CalibrationStrategyId, seed: number) {
  const prepared = prepareScenarioSession(null, { seed, startDate: '2025-12-31T00:00:00.000Z' });
  const controller = new SimulationController(prepared.config);
  let session = compactBrowserSession(createPlayerSessionState({ runId: 'replay-' + strategy, scenarioId: null, prepared, controller, safetyPause: false }));
  const hashes = [await canonicalBankStateHash(session.bankState)];
  // Use existing calibration policies on the public seeded opening book. This is
  // an action-journal benchmark, not a reproduction of the calibration harness's opening config.
  for (let month = 0; month < 120 && session.status === 'active'; month++) {
    const actions = actionsForStrategy(strategy, session.bankState, month);
    const shocks: Shock[] = [];
    const result = controller.step(session.bankState, actions, shocks, session.runId);
    // Match the public month-close contract, which clones the engine output and
    // normalizes optional fields before committing its canonical state hash.
    const state = cloneBankState(result.nextState);
    session = { ...session, revision: session.revision + 1, bankState: state,
      stateHistory: [...session.stateHistory, createMonthlyReportingRecord(state)],
      timeline: [...session.timeline, { step: state.time.step, actions, shocks }],
      snapshots: [...session.snapshots, controller.createSnapshot(state)],
      eventLog: [...session.eventLog, ...result.events],
      lastAttribution: result.diagnostics.attribution,
      status: state.status.hasFailed ? 'bank_failure' : 'active',
    };
    hashes.push(await canonicalBankStateHash(state));
  }
  await benchmark(strategy, session, hashes);
}

await gui('default', null, 123456789, false);
await gui('managed-spreads', null, 123456789, true);
await gui('wholesale-stress', 'wholesale-funding-reliance', 101, false);
await calibration('balanced', 123456789);
await calibration('fortress', 101);
await calibration('capital-markets-reliant', 123456789);
