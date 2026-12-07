import assert from 'node:assert/strict';
import { prepareScenarioSession } from '../src/application/scenarioSession';
import { SimulationController } from '../src/application/simulationController';
import { createPlayerSessionState, closePlayerSessionMonth } from '../src/application/playerSession';
import { encodeBrowserPlayerSessionState, canonicalBankStateHash } from '../src/application/sessionCodec';
import { compressGameSave, expandGameSave, compactBrowserSession, MAX_COMPRESSED_SAVE_BYTES } from '../src/application/publicSaveFormat';
import { buildPlayerRunExtract } from '../src/application/playerExport';

// Same surviving 120-month default fixture as the sizing study. This benchmark runs
// in a separate CI job so the old full history does not compete with unit-test workers.
const prepared = prepareScenarioSession(null, { seed: 123456789, startDate: '2025-12-31T00:00:00.000Z' });
const controller = new SimulationController(prepared.config);
let full = createPlayerSessionState({ prepared, controller, scenarioId: null, runId: 'private-sizing-fixture' });
let compact = compactBrowserSession(full);
for (let month = 1; month <= 120; month++) {
  const reference = closePlayerSessionMonth(full, controller);
  assert(reference.accepted, 'Reference close failed at month ' + month);
  const candidate = closePlayerSessionMonth(compact, new SimulationController(compact.config));
  assert(candidate.accepted, 'Compact close failed at month ' + month);
  full = reference.session;
  compact = compactBrowserSession(candidate.session);
  assert.equal(await canonicalBankStateHash(compact.bankState), await canonicalBankStateHash(full.bankState), 'Bank state differs at month ' + month);
}
const exportRun = (session: typeof full | typeof compact) => buildPlayerRunExtract({
  bankState: session.bankState, stateHistory: session.stateHistory, simConfig: session.config, timeline: session.timeline, events: session.eventLog,
});
assert.deepEqual(exportRun(compact), exportRun(full));
let start = performance.now();
const raw = Buffer.byteLength(encodeBrowserPlayerSessionState(compact));
const encodeMs = performance.now() - start;
start = performance.now();
const bytes = await compressGameSave(compact);
const compressMs = performance.now() - start;
start = performance.now();
const restored = await expandGameSave(bytes);
const restoreMs = performance.now() - start;
assert.equal(await canonicalBankStateHash(restored.bankState), await canonicalBankStateHash(full.bankState));
assert.deepEqual(exportRun(restored), exportRun(full));
const continued = closePlayerSessionMonth(restored, new SimulationController(restored.config));
const expected = closePlayerSessionMonth(full, controller);
assert(continued.accepted && expected.accepted);
assert.equal(await canonicalBankStateHash(continued.session.bankState), await canonicalBankStateHash(expected.session.bankState));
assert(bytes.byteLength <= MAX_COMPRESSED_SAVE_BYTES, 'Portable save exceeds existing server cap');
console.log(JSON.stringify({ months: 120, rawBytes: raw, compressedBytes: bytes.byteLength, rawMiB: raw / 1048576, compressedMiB: bytes.byteLength / 1048576, encodeMs, compressMs, restoreMs, exactMonthlyStateHashes: true, exactReportExport: true, exactContinuation: true }, null, 2));
