import type { BrowserPlayerSession } from './playerSession';
import type { ActionTimelineEntry } from '../domain/runHistory';
import type { SimulationEvent } from '../engine/simulationEvents';
import { getScenarioStepPayload } from '../config/scenarios';
import { cloneBankState } from '../engine/clone';
import { createMonthlyReportingRecord } from '../presentation/monthlyReporting';
import { SimulationController } from './simulationController';
import { createActionFormState, clearOneOffTransactions } from './actionFormState';
import { closePlayerSessionMonth } from './playerSession';
import { createReplaySave, compressReplaySave, restoreReplaySave, REPLAY_ENGINE_VERSION, type SparseMonth, type ReplaySave } from './replaySavePrototype';
import { canonicalBankStateHash, encodeReplayValue, decodeReplayValue } from './sessionCodec';
import { compressGameSave, decodeBrowserSession, readSaveBytes, validateBrowserSession, MAX_COMPRESSED_SAVE_BYTES, MAX_EXPANDED_SAVE_BYTES } from './publicSaveFormat';

export type LoadedBrowserSession = BrowserPlayerSession & { replayPolicy?: SparseMonth[] };
const equal = (a: unknown, b: unknown) => encodeReplayValue(a) === encodeReplayValue(b);
const derived = (event: SimulationEvent, runId: string) =>
  event.id.startsWith('evt-' + encodeURIComponent(runId) + '-') || event.id.startsWith(runId + '-step-');
const prefix = <T>(old: readonly T[], next: readonly T[]) =>
  old.length <= next.length && old.every((value, index) => value === next[index]);

type Verified = {
  source: BrowserPlayerSession;
  sparse?: SparseMonth[];
  hashes: string[];
  events: SimulationEvent[];
  form: BrowserPlayerSession['actionForm'];
};

/** Verify only new months on sequential saves. Never discard the source snapshot if
 * the original opening, timeline, reports, events or live state cannot be reproduced. */
export class ReplaySaveBuilder {
  private verified?: Verified;
  async build(session: BrowserPlayerSession, sparse?: SparseMonth[]): Promise<ReplaySave | undefined> {
    if (session.timeline.length > 1200) return undefined;
    if (sparse?.length !== session.timeline.length) sparse = undefined;
    try {
      return await this.verify(session, sparse);
    } catch (cause) {
      console.debug('Replay save verification used fallback:', cause instanceof Error ? cause.message : 'Unknown mismatch');
      // A legacy journal, changed engine or unavailable sparse history must not
      // make a previously valid game unsavable. Try exact actions before snapshots.
      if (sparse) {
        try { return await this.verify(session, undefined); } catch { /* fall back */ }
      }
      this.verified = undefined;
      return undefined;
    }
  }

  private async verify(session: BrowserPlayerSession, sparse?: SparseMonth[]): Promise<ReplaySave> {
    const old = this.verified;
    const incremental = old && old.source.runId === session.runId &&
      old.source.openingState === session.openingState && old.source.config === session.config &&
      old.source.scenarioDefinition === session.scenarioDefinition &&
      prefix(old.source.timeline, session.timeline) && prefix(old.source.stateHistory, session.stateHistory) &&
      prefix(old.source.snapshots, session.snapshots) &&
      ((old.sparse === undefined && sparse === undefined) || (old.sparse && sparse && prefix(old.sparse, sparse)));
    const start = incremental ? old.source.timeline.length : 0;
    const controller = new SimulationController(session.config);
    let state = incremental ? old.source.bankState : session.openingState;
    let form = incremental ? old.form : createActionFormState(session.openingState, session.config);
    const hashes = incremental ? [...old.hashes] : [await canonicalBankStateHash(state)];
    const events = incremental ? [...old.events] : [];
    let attribution = incremental ? old.source.lastAttribution : null;
    if (!incremental && (!equal(createMonthlyReportingRecord(state), session.stateHistory[0]) ||
      !equal(controller.createSnapshot(state), session.snapshots[0]))) throw new Error('Opening report differs');
    for (let i = start; i < session.timeline.length; i++) {
      const entry: ActionTimelineEntry = session.timeline[i];
      if (state.status.hasFailed || entry.step !== state.time.step + 1) throw new Error('Invalid replay timeline');
      const scenario = getScenarioStepPayload({ scenarioId: session.scenarioId, scenario: session.scenarioDefinition,
        stepNumber: state.time.step, state, actions: entry.actions });
      if (sparse) {
        const row = sparse[i];
        // Reuse the real player close to check spread-based pricing, queue order,
        // scenario triggers and exact accepted actions; no approximation of rates.
        const candidate = closePlayerSessionMonth({ ...session, bankState: state,
          stateHistory: [createMonthlyReportingRecord(state)], timeline: [], snapshots: [controller.createSnapshot(state)],
          eventLog: [], actionForm: { ...form, ...row.form }, queuedTransactions: row.queue ?? [],
          capitalMarketsDraftArea: row.area ?? null, pendingRiskAppetite: row.targets,
          status: 'active', safetyPause: false,
        }, controller);
        if (!candidate.accepted || !equal(candidate.actions, entry.actions) || !equal(candidate.shocks, entry.shocks)) {
          throw new Error('Sparse policy does not reproduce accepted actions');
        }
        state = candidate.session.bankState;
        attribution = candidate.attribution;
        events.push(...candidate.events);
        form = candidate.session.actionForm;
      } else {
        const result = controller.step(state, entry.actions, entry.shocks, session.runId);
        state = cloneBankState(result.nextState);
        attribution = result.diagnostics.attribution;
        events.push(...result.events, ...scenario.milestones.map(m => ({
          id: session.runId + '-step-' + state.time.step + '-milestone-' + m.id,
          severity: m.severity, message: m.message, timestamp: state.time.date.getTime(),
        })));
      }
      if (!equal(createMonthlyReportingRecord(state), session.stateHistory[i + 1]) ||
        !equal(controller.createSnapshot(state), session.snapshots[i + 1])) throw new Error('Historical report differs');
      hashes.push(await canonicalBankStateHash(state));
    }
    if (!equal(events, session.eventLog.filter(e => derived(e, session.runId))) ||
      !equal(attribution, session.lastAttribution) ||
      (state !== session.bankState && hashes.at(-1) !== await canonicalBankStateHash(session.bankState))) {
      throw new Error('Replay differs from live game');
    }
    const save = await createReplaySave(session, hashes, sparse);
    this.verified = { source: session, sparse, hashes, events, form };
    return save;
  }
}

export const encodeProductionSave = async (session: BrowserPlayerSession, sparse?: SparseMonth[], builder = new ReplaySaveBuilder()): Promise<ArrayBuffer> => {
  const replay = await builder.build(session, sparse);
  return replay ? compressReplaySave(replay) : compressGameSave(session);
};

const tailFields = new Set([
  'runId', 'revision', 'seed', 'seedSchemeVersion', 'scenarioId', 'actionForm',
  'capitalMarketsDraftArea', 'queuedTransactions', 'nextTransactionId', 'pendingRiskAppetite',
  'safetyPause', 'safetyPauseDisableArmed', 'horizonMonths', 'status', 'stopReason',
]);
const actionTypes = new Set(['setRiskAppetite','adjustRate','buySellAsset','launchCapitalMarketsTransaction',
  'drawBoeFunding','setUnderwriting','setMortgagePolicy','setTermDepositPolicy','enterHedge','setCapitalPolicy']);
const shockTypes = new Set(['depositCompetition','marketSpreadShock','idiosyncraticRun','macroDownturn','counterpartyDefault','rolloverStress']);
const object = (value: unknown): value is Record<string, unknown> => Boolean(value) && typeof value === 'object' && !Array.isArray(value);
const validateReplay = (value: unknown): ReplaySave => {
  if (!object(value) || value.version !== 1 || typeof value.engine !== 'string' ||
    !object(value.tail) || Object.keys(value.tail).some(k => !tailFields.has(k)) ||
    typeof value.tail.runId !== 'string' || value.tail.runId.length > 256 ||
    !Number.isSafeInteger(value.tail.seed) || Number(value.tail.seed) < 0 ||
    !(value.tail.scenarioId === null || typeof value.tail.scenarioId === 'string') ||
    value.tail.horizonMonths !== undefined ||
    !['active','bank_failure'].includes(String(value.tail.status)) ||
    typeof value.startDate !== 'string' || typeof value.plan !== 'boolean' ||
    !Array.isArray(value.extraEvents) || value.extraEvents.length > 100000 ||
    !object(value.journal) || !['actions','policy'].includes(String(value.journal.kind)) ||
    !Array.isArray(value.journal.months) || value.journal.months.length > 1200 ||
    !Array.isArray(value.hashes) || value.hashes.length !== value.journal.months.length + 1 ||
    value.hashes.some(h => typeof h !== 'string' || !/^[0-9a-f]{64}$/.test(h))) throw new Error('Invalid replay save');
  for (const row of value.journal.months) {
    if (!object(row)) throw new Error('Invalid replay month');
    if (value.journal.kind === 'actions') {
      if (!Number.isSafeInteger(row.step) || !Array.isArray(row.actions) || row.actions.length > 32 ||
        row.actions.some(a => !object(a) || !actionTypes.has(String(a.type))) ||
        !Array.isArray(row.shocks) || row.shocks.length > 32 ||
        row.shocks.some(s => !object(s) || !shockTypes.has(String(s.type)))) throw new Error('Invalid replay actions');
    } else if (Object.keys(row).some(k => !['form','queue','area','targets'].includes(k)) ||
      (row.form !== undefined && (!object(row.form) || Object.keys(row.form).length > 40 ||
        Object.values(row.form).some(v => typeof v !== 'string' || v.length > 256))) ||
      (row.queue !== undefined && (!Array.isArray(row.queue) || row.queue.length > 4 ||
        row.queue.some(q => !object(q) || !object(q.action) || !actionTypes.has(String(q.action.type)))))) {
      throw new Error('Invalid replay policies');
    }
  }
  return value as unknown as ReplaySave;
};

// Only registered, immutable same-origin modules may be loaded. Never construct
// an executable URL from an untrusted save. In development the equivalent
// checked-out engine is used; the production build verifies that it matches.
import { REPLAY_ENGINE_ARCHIVES } from './replayEngineArchives';
async function restoreRegistered(save: ReplaySave): Promise<BrowserPlayerSession> {
  const file = REPLAY_ENGINE_ARCHIVES[save.engine];
  if (!file || !Object.hasOwn(REPLAY_ENGINE_ARCHIVES, save.engine)) throw new Error('This game requires an unavailable simulation version.');
  if (!import.meta.env.PROD && save.engine === REPLAY_ENGINE_VERSION) return restoreReplaySave(save);
  const url = new URL(import.meta.env.BASE_URL + 'replay-engines/' + file.file, globalThis.location.origin);
  const archived = await import(/* @vite-ignore */ url.href) as { restoreReplaySave: typeof restoreReplaySave };
  return archived.restoreReplaySave(save);
}

export async function decodeProductionSave(bytes: ArrayBuffer): Promise<LoadedBrowserSession> {
  if (bytes.byteLength > MAX_COMPRESSED_SAVE_BYTES) throw new Error('Game save exceeds the size limit.');
  const expanded = await readSaveBytes(new Blob([bytes]).stream().pipeThrough(new DecompressionStream('gzip')), MAX_EXPANDED_SAVE_BYTES);
  const text = new TextDecoder('utf-8', { fatal: true }).decode(expanded);
  const envelope = JSON.parse(text);
  if (!object(envelope) || !Object.hasOwn(envelope, 'engine')) return decodeBrowserSession(text);
  const save = validateReplay(decodeReplayValue(text));
  const session = validateBrowserSession(await restoreRegistered(save));
  // Continue the sparse diary only when using the same simulation version.
  return save.engine === REPLAY_ENGINE_VERSION && save.journal.kind === 'policy'
    ? { ...session, replayPolicy: save.journal.months } : session;
}

export function postClosePolicy(session: BrowserPlayerSession, sparse: SparseMonth[] | undefined) {
  let form = createActionFormState(session.openingState, session.config);
  for (const row of sparse ?? []) form = clearOneOffTransactions({ ...form, ...row.form });
  return form;
}
