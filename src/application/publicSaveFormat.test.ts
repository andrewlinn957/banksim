import { describe, expect, it } from 'vitest';
import { encodePlayerSessionState } from './sessionCodec';
import { prepareScenarioSession } from './scenarioSession';
import { SimulationController } from './simulationController';
import { createPlayerSessionState, closePlayerSessionMonth } from './playerSession';
import { queuePlayerSessionTransaction } from './playerSessionCommands';
import { compressGameSave, expandGameSave, normalizeSaveCode, formatSaveCode, readSaveBytes, compactBrowserSession } from './publicSaveFormat';

describe('portable public game snapshot', () => {
  it('continues identically after restoring a compressed save with spread policies and queued orders', async () => {
    const prepared = prepareScenarioSession(null);
    const controller = new SimulationController(prepared.config);
    const initial = createPlayerSessionState({ runId: 'public-game', scenarioId: null, prepared, controller });
    initial.actionForm.retailCurrentAccountRate = 'spread:-25';
    const first = closePlayerSessionMonth(initial, controller);
    expect(first.accepted).toBe(true);
    if (!first.accepted) throw Error('Initial close failed');
    first.session.actionForm.giltTradeDirection = 'buy';
    first.session.actionForm.giltTradeAmount = '10m';
    const queued = queuePlayerSessionTransaction(first.session, 'giltTrade');
    if (!queued.accepted) throw Error('Could not queue test transaction');
    const restored = await expandGameSave(await compressGameSave(queued.session));
    expect(restored).toEqual(compactBrowserSession(queued.session));
    expect(restored.bankState.time.date).toBeInstanceOf(Date);
    const continued = closePlayerSessionMonth(restored, controller);
    const reference = closePlayerSessionMonth(queued.session, controller);
    expect(continued.accepted).toBe(true);
    expect(reference.accepted).toBe(true);
    expect(compactBrowserSession(continued.session)).toEqual(compactBrowserSession(reference.session));
  });
  it('migrates legacy compressed saves with complete history', async () => {
    const prepared = prepareScenarioSession(null);
    const controller = new SimulationController(prepared.config);
    const initial = createPlayerSessionState({ runId: 'legacy-save', scenarioId: null, prepared, controller });
    const closed = closePlayerSessionMonth(initial, controller);
    if (!closed.accepted) throw Error('Initial close failed');
    const legacy = encodePlayerSessionState(closed.session);
    const bytes = await readSaveBytes(new Blob([legacy]).stream().pipeThrough(new CompressionStream('gzip')), 8 * 1024 * 1024);
    const restored = await expandGameSave(bytes);
    expect(restored).toEqual(compactBrowserSession(closed.session));
    expect(restored.stateHistory).toHaveLength(2);
  });
  it('normalizes codes and rejects over-limit streams and corrupt gzip', async () => {
    const code = '0123456789ABCDEFGHJK';
    expect(formatSaveCode(code)).toBe('BS-0123-4567-89AB-CDEF-GHJK');
    expect(normalizeSaveCode('bs-0123-4567-89ab-cdef-ghjk')).toBe(code);
    expect(normalizeSaveCode('BS-123')).toBeNull();
    await expect(readSaveBytes(new Blob(['too much']).stream(), 3)).rejects.toThrow(/size limit/);
    await expect(expandGameSave(new Uint8Array([1, 2, 3]).buffer)).rejects.toBeTruthy();
  });
});
