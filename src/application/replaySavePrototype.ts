import type { ReportingState } from '../domain/monthlyReportingRecord';
import type { ActionTimelineEntry } from '../domain/runHistory';
import type { SimulationEvent } from '../engine/simulationEvents';
import { getScenarioStepPayload } from '../config/scenarios';
import { createDefaultThreeYearPlan } from '../config/threeYearPlan';
import { cloneBankState } from '../engine/clone';
import { SEED_SCHEME_VERSION } from '../engine/seedScheme';
import { createMonthlyReportingRecord } from '../presentation/monthlyReporting';
import { prepareScenarioSession } from './scenarioSession';
import { SimulationController } from './simulationController';
import { createPlayerSessionState, closePlayerSessionMonth, type PlayerSessionState, type BrowserPlayerSession } from './playerSession';
import { compactBrowserSession, readSaveBytes } from './publicSaveFormat';
import { canonicalBankStateHash, encodeReplayValue, decodeReplayValue, assertBrowserPlayerSession } from './sessionCodec';

// Prototype only: deliberately reject other engine versions rather than silently
// replaying under changed financial rules. Production requires archived engines.
declare const __BANKSIM_PORTABLE_MATH__: boolean;
export const PUBLIC_REPLAY_ENGINE_VERSION = 'banksim-portable-math-v1';
export const REPLAY_ENGINE_VERSION = typeof __BANKSIM_PORTABLE_MATH__ !== 'undefined' && __BANKSIM_PORTABLE_MATH__
  ? PUBLIC_REPLAY_ENGINE_VERSION : 'banksim-native-replay-test-v1';
const MAX_MONTHS = 1200;
const MAX_BYTES = 8 * 1024 * 1024;
const MAX_RAW = 32 * 1024 * 1024;

type Derived = 'openingState' | 'bankState' | 'stateHistory' | 'config' | 'scenarioDefinition' |
  'eventLog' | 'lastAttribution' | 'timeline' | 'snapshots';
type Tail = Omit<BrowserPlayerSession, Derived>;
type Form = BrowserPlayerSession['actionForm'];
export interface SparseMonth {
  form?: Partial<Form>;
  queue?: BrowserPlayerSession['queuedTransactions'];
  area?: BrowserPlayerSession['capitalMarketsDraftArea'];
  targets?: BrowserPlayerSession['pendingRiskAppetite'];
}
export interface ReplaySave {
  version: 1;
  engine: string;
  startDate: string;
  plan: boolean;
  tail: Tail;
  hashes: string[];
  extraEvents: [number, SimulationEvent][];
  journal: { kind: 'actions'; months: ActionTimelineEntry[] } | { kind: 'policy'; months: SparseMonth[] };
}

const same = (a: unknown, b: unknown): boolean => encodeReplayValue(a) === encodeReplayValue(b);
const check: (condition: unknown, message: string) => asserts condition = (condition, message) => {
  if (!condition) throw new Error(message);
};

const openingFor = (seed: number, scenarioId: string | null, startDate: string, plan: boolean) => {
  const prepared = prepareScenarioSession(scenarioId, { seed, startDate });
  if (plan) {
    check(scenarioId === null, 'Custom scenario plan unsupported by prototype');
    prepared.config = { ...prepared.config, featureFlags: { ...prepared.config.featureFlags, threeYearPlan: true } };
    prepared.state = { ...prepared.state, threeYearPlan: createDefaultThreeYearPlan(prepared.state) };
  }
  return prepared;
};

/** Compare with the previous post-close form, so cleared one-off fields need no extra entry. */
export const captureSparseMonth = (
  previous: PlayerSessionState<ReportingState>,
  before: PlayerSessionState<ReportingState>,
): SparseMonth => {
  const form: Partial<Form> = {};
  for (const key of Object.keys(before.actionForm) as (keyof Form)[]) {
    if (before.actionForm[key] !== previous.actionForm[key]) {
      Object.assign(form, { [key]: before.actionForm[key] });
    }
  }
  return {
    ...(Object.keys(form).length ? { form } : {}),
    ...(before.queuedTransactions.length ? { queue: structuredClone(before.queuedTransactions) } : {}),
    ...(before.capitalMarketsDraftArea != null ? { area: before.capitalMarketsDraftArea } : {}),
    ...(before.pendingRiskAppetite !== undefined ? { targets: structuredClone(before.pendingRiskAppetite) } : {}),
  };
};

const derivedEvent = (event: SimulationEvent, runId: string) =>
  event.id.startsWith('evt-' + encodeURIComponent(runId) + '-') ||
  event.id.startsWith(runId + '-step-');

/** The caller supplies hashes from actual live states at each close, never fabricated from reports. */
export const createReplaySave = async (
  session: PlayerSessionState<ReportingState>, hashes: string[], sparse?: SparseMonth[],
): Promise<ReplaySave> => {
  const { openingState, bankState, stateHistory, config, scenarioDefinition, eventLog,
    lastAttribution, timeline, snapshots, ...tail } = session;
  const startDate = openingState.time.date.toISOString();
  const plan = Boolean(openingState.threeYearPlan?.enabled);
  const prepared = openingFor(session.seed, session.scenarioId, startDate, plan);
  check(session.seedSchemeVersion === SEED_SCHEME_VERSION, 'Unsupported seed scheme');
  check(await canonicalBankStateHash(prepared.state) === hashes[0] &&
    await canonicalBankStateHash(openingState) === hashes[0], 'Opening state cannot be regenerated');
  check(same(prepared.config, config) && same(prepared.scenarioDefinition, scenarioDefinition), 'Custom config or scenario cannot be regenerated');
  check(timeline.length <= MAX_MONTHS && hashes.length === timeline.length + 1 &&
    hashes.at(-1) === await canonicalBankStateHash(bankState), 'Missing or inconsistent close hashes');
  check(!sparse || sparse.length === timeline.length, 'Incomplete sparse journal');
  const extraEvents: ReplaySave['extraEvents'] = [];
  eventLog.forEach((event, index) => { if (!derivedEvent(event, session.runId)) extraEvents.push([index, event]); });
  return { version: 1, engine: REPLAY_ENGINE_VERSION, startDate, plan, tail, hashes, extraEvents,
    journal: sparse ? { kind: 'policy', months: sparse } : { kind: 'actions', months: timeline } };
};

export const encodeReplaySave = (save: ReplaySave) => encodeReplayValue(save);
export const compressReplaySave = async (save: ReplaySave): Promise<ArrayBuffer> => {
  const blob = new Blob([encodeReplaySave(save)]);
  check(blob.size <= MAX_RAW, 'Replay exceeds size limit');
  return readSaveBytes(blob.stream().pipeThrough(new CompressionStream('gzip')), MAX_BYTES);
};

export const decodeReplaySave = async (bytes: ArrayBuffer): Promise<ReplaySave> => {
  check(bytes.byteLength <= MAX_BYTES, 'Replay exceeds size limit');
  const data = await readSaveBytes(new Blob([bytes]).stream().pipeThrough(new DecompressionStream('gzip')), MAX_RAW);
  const save = decodeReplayValue(new TextDecoder('utf-8', { fatal: true }).decode(data)) as ReplaySave;
  check(save && save.version === 1 && save.engine === REPLAY_ENGINE_VERSION, 'Unsupported replay engine or format');
  check(save.tail && save.tail.seedSchemeVersion === SEED_SCHEME_VERSION && typeof save.startDate === 'string' &&
    typeof save.plan === 'boolean' && Array.isArray(save.extraEvents) && save.journal &&
    ['actions', 'policy'].includes(save.journal.kind) && Array.isArray(save.journal.months) &&
    save.journal.months.length <= MAX_MONTHS && Array.isArray(save.hashes) &&
    save.hashes.length === save.journal.months.length + 1 &&
    save.hashes.every(hash => typeof hash === 'string' && /^[0-9a-f]{64}$/.test(hash)), 'Malformed replay journal');
  return save;
};

/** Regenerate one month at a time; only retain compact report records, not full historical ledgers. */
export const restoreReplaySave = async (save: ReplaySave): Promise<BrowserPlayerSession> => {
  check(save.engine === REPLAY_ENGINE_VERSION && save.version === 1, 'Unsupported replay engine or format');
  const prepared = openingFor(save.tail.seed, save.tail.scenarioId, save.startDate, save.plan);
  const controller = new SimulationController(prepared.config);
  let session = compactBrowserSession(createPlayerSessionState({
    runId: save.tail.runId, scenarioId: save.tail.scenarioId, prepared, controller,
    safetyPause: false, horizonMonths: save.tail.horizonMonths,
  }));
  check(await canonicalBankStateHash(session.bankState) === save.hashes[0], 'Opening state hash mismatch');
  for (let i = 0; i < save.journal.months.length; i++) {
    check(session.status === 'active', 'Replay continues after terminal month');
    if (save.journal.kind === 'policy') {
      const row = save.journal.months[i];
      const next = closePlayerSessionMonth({ ...session,
        actionForm: { ...session.actionForm, ...row.form },
        queuedTransactions: row.queue ?? [],
        capitalMarketsDraftArea: row.area ?? null,
        pendingRiskAppetite: row.targets,
      }, controller);
      check(next.accepted, 'Rejected policy journal at month ' + (i + 1));
      session = compactBrowserSession(next.session);
    } else {
      const entry = save.journal.months[i];
      check(entry.step === session.bankState.time.step + 1, 'Non-contiguous replay month');
      const scenario = getScenarioStepPayload({ scenarioId: session.scenarioId, scenario: session.scenarioDefinition,
        stepNumber: session.bankState.time.step, state: session.bankState, actions: entry.actions });
      // Preserve the accepted shocks verbatim. The versioned scenario still generates milestone text.
      const result = controller.step(session.bankState, entry.actions, entry.shocks, session.runId);
      const state = cloneBankState(result.nextState);
      const milestones: SimulationEvent[] = scenario.milestones.map(m => ({
        id: session.runId + '-step-' + state.time.step + '-milestone-' + m.id,
        severity: m.severity, message: m.message, timestamp: state.time.date.getTime(),
      }));
      session = { ...session, bankState: state,
        stateHistory: [...session.stateHistory, createMonthlyReportingRecord(state)],
        timeline: [...session.timeline, entry], snapshots: [...session.snapshots, controller.createSnapshot(state)],
        eventLog: [...session.eventLog, ...result.events, ...milestones], lastAttribution: result.diagnostics.attribution,
        status: state.status.hasFailed ? 'bank_failure' : 'active',
      };
    }
    check(await canonicalBankStateHash(session.bankState) === save.hashes[i + 1], 'State hash mismatch at month ' + (i + 1));
  }
  const eventLog = [...session.eventLog];
  let previousIndex = -1;
  for (const [index, event] of save.extraEvents) {
    check(Number.isSafeInteger(index) && index > previousIndex && index <= eventLog.length, 'Invalid supplemental event position');
    eventLog.splice(index, 0, event);
    previousIndex = index;
  }
  const restored = { ...session, ...save.tail, eventLog };
  assertBrowserPlayerSession(restored);
  return restored;
};
