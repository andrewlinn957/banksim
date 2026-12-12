import { describe, expect, it } from 'vitest';
import { baseConfig } from '../config/baseConfig';
import { initialState } from '../config/initialState';
import { getScenarioInitialState, getScenarioStepPayload } from '../config/scenarios';
import { AssetProductType, LiabilityProductType } from '../domain/enums';
import { cloneBankState } from './clone';
import { prudentialLiquidityLines } from './prudential';
import { applyShocks, createSimulationEngine } from './simulation';

const term = LiabilityProductType.RetailTermDeposits;
const termBalance = (state: typeof initialState) =>
  state.financial.balanceSheet.items.find(item => item.productType === term)!.balance;

describe('Fixed-term savings during deposit runs', () => {
  it('settles only surviving contracts through the Wholesale Funding Reliance refinancing cliff', () => {
    const scenarioId = 'wholesale-funding-reliance';
    let state = getScenarioInitialState(scenarioId, baseConfig, { seed: 42 });
    const engine = createSimulationEngine();

    for (let stepNumber = 0; stepNumber < 6; stepNumber++) {
      const actions = stepNumber === 5
        ? [{ type: 'buySellAsset' as const, productType: AssetProductType.Gilts, amountDelta: -180e6 }]
        : [];
      const { shocks } = getScenarioStepPayload({ scenarioId, stepNumber, state, actions });
      // Isolate the original deposit test from the separate month-six refinancing shock.
      const baseline = engine.step({ state, config: baseConfig, actions,
        shocks: shocks.filter(shock => shock.type !== 'rolloverStress') }).nextState;
      if (stepNumber === 5) {
        expect(shocks.some(shock => shock.type === 'rolloverStress')).toBe(true);
        const stressed = engine.step({ state, config: baseConfig, actions, shocks }).nextState;
        const rollover = (bank: typeof state) => bank.fundingLadders[LiabilityProductType.WholesaleFundingST]!
          .find(bucket => bucket.tenorMonths === 6)!;
        expect(rollover(stressed).notional).toBeLessThan(rollover(baseline).notional);
        expect(rollover(stressed).rate).toBeGreaterThan(rollover(baseline).rate);
        expect(stressed.status.hasFailed).toBe(true);
      } else {
        expect(shocks.some(shock => shock.type === 'rolloverStress')).toBe(false);
      }
      state = baseline;
      const contracts = state.fundingLadders[term]!;
      expect(contracts.reduce((sum, bucket) => sum + bucket.notional, 0)).toBeCloseTo(termBalance(state), 2);

      if (stepNumber === 0) {
        // The run withdraws 18% of each £125m vintage before the first one matures.
        const nextMaturity = contracts.find(bucket => bucket.monthsToMaturity === 1)!;
        expect(nextMaturity.notional).toBeCloseTo(102.5e6, 2);
        const savings = prudentialLiquidityLines(state, baseConfig).find(line => line.productType === term)!;
        expect(savings.asf).toBeLessThanOrEqual(termBalance(state));
      }
      expect(state.status.hasFailed).toBe(false);
    }
  });

  it('retires only the amount actually paid when withdrawal requests exceed cash', () => {
    const state = cloneBankState(initialState);
    const cash = state.financial.balanceSheet.items.find(item => item.productType === AssetProductType.CashReserves)!;
    // £590m covers 5% of opening deposits, against a run demanding 18%.
    cash.balance = 590e6;
    state.fundingLadders[term] = [
      { tenorMonths: 12, monthsToMaturity: 2, notional: 500e6, rate: 0.03 },
      { tenorMonths: 24, monthsToMaturity: 15, notional: 1e9, rate: 0.04 },
    ];

    applyShocks(state, baseConfig, [{ type: 'idiosyncraticRun', outflowRateMultiplier: 1.8 }], []);

    expect(state.status.hasFailed).toBe(true);
    expect(cash.balance).toBe(0);
    expect(termBalance(state)).toBeCloseTo(1425e6, 2);
    expect(state.fundingLadders[term]).toEqual([
      { tenorMonths: 12, monthsToMaturity: 2, notional: 475e6, rate: 0.03 },
      { tenorMonths: 24, monthsToMaturity: 15, notional: 950e6, rate: 0.04 },
    ]);
  });
});
