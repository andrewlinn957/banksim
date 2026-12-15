import { describe, expect, it } from 'vitest';
import { replayScore } from './leaderboardReplay';
import { prepareScenarioSession } from '../src/application/scenarioSession';
import { SimulationController } from '../src/application/simulationController';
import { createPlayerSessionState, closePlayerSessionMonth } from '../src/application/playerSession';
import { queuePlayerSessionTransaction } from '../src/application/playerSessionCommands';
import { captureSparseMonth, REPLAY_ENGINE_VERSION } from '../src/application/replaySavePrototype';
import { canonicalBankStateHash } from '../src/application/sessionCodec';

describe('leaderboard replay', () => {
  it('replays a queued ticket and calculates total and average net income from the closing states', async () => {
    const prepared = prepareScenarioSession(null);
    const controller = new SimulationController(prepared.config);
    const initial = createPlayerSessionState({ prepared, controller, scenarioId:null, runId:'browser-unittest-100' });
    const queued = queuePlayerSessionTransaction({ ...initial, capitalMarketsDraftArea:'Capital',
      actionForm:{ ...initial.actionForm, capitalMarketsInstrument:'cet1', capitalMarketsTargetAmount:'100m' },
    }, 'capitalMarkets');
    if (!queued.accepted) throw new Error('test ticket rejected');
    const first = closePlayerSessionMonth(queued.session,controller);
    if (!first.accepted) throw new Error('first close rejected');
    const second = closePlayerSessionMonth(first.session,controller);
    if (!second.accepted) throw new Error('second close rejected');
    const journal = JSON.parse(JSON.stringify([captureSparseMonth(initial,queued.session),{}]));
    const input = {
      runId: initial.runId, engine: REPLAY_ENGINE_VERSION, scenarioId: null, plan:false, cause:'retired',
      journal, finalHash: await canonicalBankStateHash(second.session.bankState),
    };
    const profit = first.session.bankState.financial.incomeStatement.netIncome + second.session.bankState.financial.incomeStatement.netIncome;
    const risk=second.session.bankState.risk.riskMetrics;
    expect(await replayScore(input)).toMatchObject({months:2,totalProfit:profit,averageMonthlyProfit:profit/2,
      totalCapitalHeadroom:risk.capitalReconciliation!.totalCapital-risk.totalCapitalRequirement!*risk.rwa,
      leverageHeadroom:risk.capitalReconciliation!.tier1-risk.leverageApplicableThresholdRate!*risk.leverageExposure,
      lcr:risk.lcr, nsfr:risk.nsfr,
    });
    journal[0].queue[0].action.targetAmount *= 2;
    await expect(replayScore(input)).rejects.toThrow();
  });
  it('accepts a failed run only when the simulation reaches bank failure', async () => {
    const prepared = prepareScenarioSession(null);
    const controller = new SimulationController(prepared.config);
    const initial = createPlayerSessionState({ prepared, controller, scenarioId:null, runId:'browser-unittest-200' });
    let session = initial;
    const journal = [];
    for (let month=0; month<24 && !session.bankState.status.hasFailed; month++) {
      const proposed = { ...session, actionForm: { ...session.actionForm,
        retailCurrentAccountRate:'90%', termDepositRate:'90%', corporateDepositRate:'90%' } };
      journal.push(captureSparseMonth(session,proposed));
      const close = closePlayerSessionMonth(proposed,controller);
      if (!close.accepted) throw new Error('test close rejected');
      session = close.session;
    }
    expect(session.bankState.status.hasFailed).toBe(true);
    const input = {
      runId: initial.runId, engine: REPLAY_ENGINE_VERSION, scenarioId: null, plan:false, cause:'bank_failure',
      journal, finalHash: await canonicalBankStateHash(session.bankState),
    };
    expect(await replayScore(input)).toMatchObject({months:journal.length,cause:'bank_failure'});
    await expect(replayScore({...input,cause:'retired'})).rejects.toThrow();
    await expect(replayScore({...input,journal:[...journal,{}]})).rejects.toThrow();
  }, 20000);
});

it('rebuilds a custom ILTR ladder and rejects changes inside nested bids', async () => {
  const prepared = prepareScenarioSession(null);
  const controller = new SimulationController(prepared.config);
  const initial = createPlayerSessionState({prepared, controller, scenarioId:null, runId:'browser-auction-12345'});
  const queued = queuePlayerSessionTransaction({...initial, actionForm:{
    ...initial.actionForm, boeFacility:'ILTR', iltrStrategy:'frontLoaded',
    boeFundingAmount:'60m', iltrSpreadBps:'25', iltrAmount2:'30m', iltrSpreadBps2:'12',
    iltrAmount3:'10m', iltrSpreadBps3:'4',
  }}, 'boeFunding');
  if (!queued.accepted) throw new Error('auction rejected');
  const close = closePlayerSessionMonth(queued.session,controller);
  if (!close.accepted) throw new Error('close rejected');
  const journal = JSON.parse(JSON.stringify([captureSparseMonth(initial,queued.session)]));
  const input = {
    runId:initial.runId, engine:REPLAY_ENGINE_VERSION, scenarioId:null, plan:false, cause:'retired',
    journal, finalHash:await canonicalBankStateHash(close.session.bankState),
  };
  expect(await replayScore(input)).toMatchObject({months:1, cause:'retired'});
  journal[0].queue[0].action.bids[1].extra = true;
  await expect(replayScore(input)).rejects.toThrow();
});
