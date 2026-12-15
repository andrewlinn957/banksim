// Run with node --import tsx scripts/iltr-growth.ts [bid spread in bp ...].
// Reproduce the December growth playtest using the same decision interface as a player.
import { prepareScenarioSession } from '../src/application/scenarioSession';
import { SimulationController } from '../src/application/simulationController';
import { createPlayerSessionState, closePlayerSessionMonth } from '../src/application/playerSession';
import {
  updatePlayerSessionDecisions, queuePlayerSessionTransaction, type PlayerTransactionDraftUpdates,
} from '../src/application/playerSessionCommands';
import { buildIltrReport } from '../src/presentation/reports/iltr';
import { buildTreasuryTransactionLimits } from '../src/presentation/treasuryLimits';
import { AssetProductType, LiabilityProductType, BalanceSheetSide, type ProductType } from '../src/domain/enums';

const million = 1e6;
const bn = (amount: number) => Number((amount / 1e9).toFixed(4));
const nearestMillion = (amount: number) => Math.round(amount / million) * million;
const floorMillion = (amount: number) => Math.floor(amount / million) * million;

function play(spreadBps: number) {
  const prepared = prepareScenarioSession(null, { seed: 123456789, startDate: '2026-12-14' });
  const controller = new SimulationController(prepared.config);
  let session = createPlayerSessionState({ prepared, controller, runId: 'growth', scenarioId: null, horizonMonths: 132 });
  const balance = (product: ProductType) => session.bankState.financial.balanceSheet.items
    .filter(item => item.productType === product).reduce((sum, item) => sum + item.balance, 0);
  function queue(draft: PlayerTransactionDraftUpdates) {
    const updated = updatePlayerSessionDecisions(session, {}, draft);
    if (updated.accepted === false) throw Error(JSON.stringify(updated.issues));
    const kind = draft.gilt ? 'giltTrade' : draft.boeFunding ? 'boeFunding' : 'capitalMarkets';
    const queued = queuePlayerSessionTransaction(updated.session, kind);
    if (queued.accepted === false) throw Error(JSON.stringify(queued.issues));
    session = queued.session;
  }

  let requested = 0;
  let allocated = 0;
  let weightedSpread = 0;
  for (let month = 1; month <= 132 && session.status === 'active'; month++) {
    const bank = session.bankState;
    // Stop submitting new orders after scoring to observe runoff and refinancing risk.
    if (month <= 120) {
      const deposits = (normal: number) => 'spread:' + (month >= 119 ? 0 : month >= 109 ? 1275 : normal);
      const loan = month >= 95 ? 'spread:600' : 'spread:50';
      const policy = updatePlayerSessionDecisions(session, {
        'policy.capital.dividend_payout': 0,
        'policy.deposit.retail_current': deposits(15),
        'policy.deposit.corporate_rate': deposits(150),
        'policy.deposit.term_rate': month >= 99 ? 'spread:560' : 'spread:0',
        'policy.loan.mortgage_rate': loan,
        'policy.loan.corporate_rate': loan,
        'policy.loan.consumer_rate': loan,
      });
      if (policy.accepted === false) throw Error(JSON.stringify(policy.issues));
      session = policy.session;

      const { cet1, at1 } = bank.financial.capital;
      queue({ capitalMarkets: month >= 95 ? {
        area: 'Capital', instrument: 'tier2', targetAmountGbp: floorMillion((cet1 + at1) * 0.65),
        maxSpreadBps: 4000, tenorMonths: 84,
      } : month >= 84 ? {
        area: 'Capital', instrument: 'at1', targetAmountGbp: floorMillion(cet1 * 0.33), maxSpreadBps: 4000,
      } : {
        area: 'Capital', instrument: 'cet1', targetAmountGbp: nearestMillion(bank.equityMarket.sharePrice * 120e6),
        maxDiscountRatio: 0.5,
      } });

      if (month >= 116) {
        const limits = buildTreasuryTransactionLimits(bank, session.config, session.actionForm, session.queuedTransactions);
        const amountGbp = floorMillion(limits.maxBoeFundingAmount);
        if (amountGbp > 0) {
          queue({ boeFunding: { facility: 'ILTR', amountGbp, spreadBps, strategy: 'even' } });
          requested += amountGbp;
        }
      }
      const cash = balance(AssetProductType.CashReserves);
      if (month >= 115 && month < 120 && cash > 1e9) {
        queue({ gilt: { direction: 'buy', amountGbp: floorMillion(cash * 0.999), tenorMonths: 24 } });
      }
    }
    const closed = closePlayerSessionMonth(session, controller);
    if (closed.accepted === false) throw Error(JSON.stringify(closed.issues));
    session = closed.session;
    if (month >= 116 && month <= 120) {
      const { received, averageSpreadBps } = buildIltrReport(session.bankState);
      allocated += received;
      weightedSpread += received * (averageSpreadBps ?? 0);
    }
    if (month === 120) {
      const assets = session.bankState.financial.balanceSheet.items
        .filter(item => item.side === BalanceSheetSide.Asset).reduce((sum, item) => sum + item.balance, 0);
      console.log({ spreadBps, assetsBn: bn(assets), requestedBn: bn(requested),
        allocatedBn: bn(allocated), averageSpreadBps: allocated ? Number((weightedSpread / allocated).toFixed(2)) : null,
        boeFundingBn: bn(balance(LiabilityProductType.BankOfEnglandFunding)) });
    }
  }
  console.log({ spreadBps, month: session.bankState.time.step, status: session.status });
}

for (const spread of process.argv.length > 2 ? process.argv.slice(2).map(Number) : [3, 10, 50]) play(spread);
