import { baseConfig } from '../src/config/baseConfig';
import { scenarios } from '../src/config/scenarios';
import { createDefaultThreeYearPlan } from '../src/config/threeYearPlan';
import { BalanceSheetSide } from '../src/domain/enums';
import { prepareScenarioSession } from '../src/application/scenarioSession';
import { SimulationController } from '../src/application/simulationController';
import { createPlayerSessionState, closePlayerSessionMonth, type PlayerSessionState } from '../src/application/playerSession';
import { queuePlayerSessionTransaction } from '../src/application/playerSessionCommands';
import { REPLAY_ENGINE_VERSION } from '../src/application/replaySavePrototype';
import { canonicalBankStateHash } from '../src/application/sessionCodec';
import { LEADERBOARD_MONTH_LIMIT, type RankedRun, type LeaderboardEntry } from '../src/application/leaderboard';
import { isDeepStrictEqual } from 'node:util';
import { iltrRows, ILTR_DEFAULTS, type ActionFormState } from '../src/application/playerControls';
import type { PlayerTransactionKind } from '../src/application/playerTransactions';

const object = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
const demand: (v: unknown) => asserts v = v => { if (!v) throw new Error('Invalid leaderboard replay'); };
const knownKeys = (obj: Record<string, unknown>, keys: readonly string[]) => Object.keys(obj).every(k => keys.includes(k));
const scalar = (v: unknown) => {
  demand(typeof v === 'number' && Number.isFinite(v));
  return String(v);
};

// Recreate queued tickets through the actual player controls. Never feed an
// arbitrary client-supplied engine action, shock, amount override or fixed rate.
function verifiedQueue(session: PlayerSessionState, proposed: unknown[]) {
  let scratch: PlayerSessionState = { ...session, queuedTransactions: [], nextTransactionId: 1 };
  for (const ticket of proposed) {
    demand(object(ticket) && object(ticket.action));
    const a = ticket.action;
    let patch: Partial<ActionFormState>;
    let area: PlayerSessionState['capitalMarketsDraftArea'] = null;
    let kind: PlayerTransactionKind;
    switch (a.type) {
      case 'buySellAsset':
        kind = 'giltTrade';
        demand(typeof a.amountDelta === 'number' && Number.isFinite(a.amountDelta) && a.amountDelta !== 0);
        patch = { giltTradeDirection: a.amountDelta > 0 ? 'buy' : 'sell', giltTradeAmount: String(Math.abs(a.amountDelta)) };
        if (a.tenorMonths !== undefined) patch.giltDurationYears = String(Number(scalar(a.tenorMonths)) / 12) as ActionFormState['giltDurationYears'];
        break;
      case 'launchCapitalMarketsTransaction':
        kind = 'capitalMarkets';
        demand(typeof a.instrument === 'string' && ['cet1','at1','tier2','senior'].includes(a.instrument));
        area = a.instrument === 'senior' ? 'Treasury' : 'Capital';
        patch = { capitalMarketsInstrument: a.instrument as ActionFormState['capitalMarketsInstrument'], capitalMarketsTargetAmount: scalar(a.targetAmount) };
        if (a.maxDiscount !== undefined) patch.capitalMarketsMaxDiscount = String(Number(a.maxDiscount) * 100) + '%';
        if (a.maxSpreadBps !== undefined) patch.capitalMarketsMaxSpreadBps = scalar(a.maxSpreadBps);
        if (a.tenorMonths !== undefined) patch.capitalMarketsTenorMonths = scalar(a.tenorMonths);
        break;
      case 'drawBoeFunding':
        kind = 'boeFunding';
        demand(a.facility === 'STR' || a.facility === 'ILTR');
        patch = { boeFacility: a.facility, boeFundingAmount: scalar(a.amount) };
        if (a.facility === 'ILTR') {
          demand(Array.isArray(a.bids) && a.bids.length >= 1 && a.bids.length <= iltrRows.length);
          demand(a.strategy === 'even' || a.strategy === 'frontLoaded' || a.strategy === 'refinance');
          patch = { ...ILTR_DEFAULTS, boeFacility: 'ILTR', iltrStrategy: a.strategy };
          for (const [index, bid] of a.bids.entries()) {
            demand(object(bid));
            const [amount, spread] = iltrRows[index];
            patch[amount] = scalar(bid.amount);
            patch[spread] = scalar(bid.spreadBps);
          }
        }
        break;
      case 'enterHedge':
        kind = 'hedge';
        demand(a.direction === 'payFixedReceiveFloat' || a.direction === 'receiveFixedPayFloat');
        patch = { hedgeDirection: a.direction, hedgeNotional: scalar(a.notional), hedgeMaturityMonths: scalar(a.maturityMonths) };
        break;
      default: throw new Error('Unsupported leaderboard ticket');
    }
    const next = queuePlayerSessionTransaction({ ...scratch, actionForm: { ...session.actionForm, ...patch }, capitalMarketsDraftArea: area }, kind);
    demand(next.accepted);
    // Compare canonical JSON (object ordering and omitted optional fields don't matter).
    const rebuilt = JSON.parse(JSON.stringify(next.session.queuedTransactions.at(-1)!.action));
    demand(isDeepStrictEqual(rebuilt, a));
    scratch = next.session;
  }
  return scratch.queuedTransactions;
}

export async function replayScore(input: unknown): Promise<Omit<LeaderboardEntry, 'username'>> {
  demand(object(input) && knownKeys(input, ['runId','engine','scenarioId','plan','cause','journal','finalHash']));
  const {runId, engine, scenarioId, plan, cause, journal, finalHash} = input;
  demand(typeof runId === 'string' && /^browser-[a-zA-Z0-9-]{10,64}$/.test(runId));
  demand(engine === REPLAY_ENGINE_VERSION && typeof plan === 'boolean');
  demand(scenarioId === null || typeof scenarioId === 'string');
  demand(scenarioId === null || (!plan && scenarios.some(s => s.id === scenarioId)));
  demand(cause === 'retired' || cause === 'bank_failure');
  demand(Array.isArray(journal) && journal.length >= 1 && journal.length <= LEADERBOARD_MONTH_LIMIT);
  demand(typeof finalHash === 'string' && /^[0-9a-f]{64}$/.test(finalHash));
  const prepared = prepareScenarioSession(typeof scenarioId === 'string' ? scenarioId : null, {seed: baseConfig.global.initialPortfolioSeed ?? 123456789});
  if (plan) {
    prepared.config = { ...prepared.config, featureFlags: { ...prepared.config.featureFlags, threeYearPlan: true } };
    prepared.state = { ...prepared.state, threeYearPlan: createDefaultThreeYearPlan(prepared.state) };
  }
  const controller = new SimulationController(prepared.config);
  let session = createPlayerSessionState({ prepared, controller, runId, scenarioId: typeof scenarioId === 'string' ? scenarioId : null, safetyPause: false });
  let profit = 0;
  for (const row of journal) {
    demand(object(row) && knownKeys(row,['form','queue','area','targets']));
    if (row.form !== undefined) {
      demand(object(row.form) && Object.entries(row.form).every(([k,v]) => Object.hasOwn(session.actionForm,k) && typeof v === 'string' && v.length <= 80));
    }
    demand(row.area === undefined || row.area === 'Capital' || row.area === 'Treasury');
    demand(row.queue === undefined || (Array.isArray(row.queue) && row.queue.length <= 4));
    demand(row.targets === undefined || row.targets === null ||
      (object(row.targets) && knownKeys(row.targets,['cet1','leverage','lcr','nsfr','irrbbEveLimit']) &&
       Object.values(row.targets).every(v => typeof v === 'number' && Number.isFinite(v))));
    const policy = row as RankedRun['journal'][number];
    const actionForm = { ...session.actionForm, ...policy.form };
    const close = closePlayerSessionMonth({ ...session, actionForm,
      queuedTransactions: verifiedQueue(session, policy.queue ?? []), capitalMarketsDraftArea: policy.area ?? null,
      pendingRiskAppetite: policy.targets,
    }, controller);
    demand(close.accepted);
    profit += close.session.bankState.financial.incomeStatement.netIncome;
    // Keep only the closing state for the next month; don't accrue full ledgers.
    session = { ...close.session, stateHistory: [close.session.bankState], snapshots: [], timeline: [], eventLog: [] };
  }
  demand(await canonicalBankStateHash(session.bankState) === finalHash);
  demand(session.bankState.status.hasFailed === (cause === 'bank_failure'));
  const assets = session.bankState.financial.balanceSheet.items
    .filter(x => x.side === BalanceSheetSide.Asset).reduce((sum,x) => sum + x.balance, 0);
  demand(Number.isFinite(assets) && Number.isFinite(profit));
  const risk = session.bankState.risk.riskMetrics;
  const rec = risk.capitalReconciliation;
  const finite = (n: number) => Number.isFinite(n) ? n : null;
  const leverageLimit = risk.leverageApplicableThresholdRate ?? session.config.riskLimits.minLeverageRatio;
  return {cause, months: journal.length, totalAssets: assets, totalProfit: profit, averageMonthlyProfit: profit / journal.length,
    totalCapitalHeadroom: rec && risk.totalCapitalRequirement !== undefined
      ? finite(rec.totalCapital - risk.totalCapitalRequirement * risk.rwa) : null,
    leverageHeadroom: rec ? finite(rec.tier1 - leverageLimit * risk.leverageExposure) : null,
    lcr: finite(risk.lcr), nsfr: finite(risk.nsfr),
  };
}
