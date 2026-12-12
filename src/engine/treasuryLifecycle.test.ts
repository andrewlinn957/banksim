import { describe, expect, it } from 'vitest';
import { baseConfig } from '../config/baseConfig';
import { initialState } from '../config/initialState';
import { AssetProductType } from '../domain/enums';
import { cloneBankState } from './clone';
import { nelsonSiegelYield } from './ukMarketModel';
import { createSimulationEngine } from './simulation';
import { checkInvariants } from './invariants';
import { securityEcl } from './securityImpairment';

const item = (state: typeof initialState, product: AssetProductType) =>
  state.financial.balanceSheet.items.find((row) => row.productType === product)!;

describe('Contractual treasury asset lifecycle', () => {
  it('reprices the settlement asset to Bank Rate without making an investment decision', () => {
    const state = cloneBankState(initialState);
    state.market.baseRate = 0.031;
    item(state, AssetProductType.CashReserves).interestRate = 0.09;
    const { nextState, events } = createSimulationEngine().step({ state, config: baseConfig, actions: [], shocks: [] });
    expect(item(nextState, AssetProductType.CashReserves).interestRate).toBeCloseTo(nextState.market.baseRate, 12);
    expect(events.some((event) => /^Bought Gilts:|^Sold Gilts:/i.test(event.message))).toBe(false);
  });

  it('matures an opening gilt vintage into reserves inside the authoritative close', () => {
    const state = cloneBankState(initialState);
    const openingGilts = item(state, AssetProductType.Gilts).balance;
    const { nextState, events } = createSimulationEngine().step({ state, config: baseConfig, actions: [], shocks: [] });
    const giltBuckets = nextState.assetMaturityLadders?.[AssetProductType.Gilts] ?? [];
    expect(giltBuckets).toHaveLength(119);
    expect(giltBuckets.every((bucket) => bucket.monthsToMaturity > 0)).toBe(true);
    expect(nextState.fundingLadders[AssetProductType.Gilts]).toBeUndefined();
    const gilts = item(nextState, AssetProductType.Gilts);
    expect(gilts.balance).toBeCloseTo(openingGilts - 10e6, 2);
    expect(nextState.financial.cashFlowStatement.investingCashFlow).toBeCloseTo(10e6, 2);
    expect(gilts.security!.lossAllowance).toBeCloseTo(securityEcl(gilts, baseConfig), 6);
    expect(nextState.financial.incomeStatement.fvociOciMovement).toBeCloseTo(
      gilts.security!.lossAllowance! - item(state, AssetProductType.Gilts).security!.lossAllowance!, 5
    );
    expect(events.some((event) => event.message.includes('principal matured into Cash & Reserves'))).toBe(true);
    expect(nextState.financial.cashFlowStatement.cashEnd).toBeCloseTo(item(nextState, AssetProductType.CashReserves).balance, 2);
  });

  it('preserves actual yield moves when continuing an old month-zero save', () => {
    const state = cloneBankState(initialState);
    const opening = item(state, AssetProductType.Gilts);
    opening.security!.valuationReferenceYield = state.market.giltCurve.yields.y5;
    state.market.riskFreeLong += .01;
    const { nextState } = createSimulationEngine().step({ state, config: baseConfig, actions: [], shocks: [] });
    expect(item(nextState, AssetProductType.Gilts).balance).toBeCloseTo(
      (opening.balance - 10e6) * (1 - opening.security!.effectiveDurationYears * .01), 2
    );
  });

  it('records an explicit gilt purchase at its selected curve tenor', () => {
    const state = cloneBankState(initialState);
    const expectedYield = nelsonSiegelYield(state.market.giltCurve.nelsonSiegel, 2);
    const { nextState, executions } = createSimulationEngine().step({
      state,
      config: baseConfig,
      actions: [{ type: 'buySellAsset', productType: AssetProductType.Gilts, amountDelta: 100e6, tenorMonths: 24 }],
      shocks: [],
    });
    const execution = executions.assetTrades.find((trade) => trade.productType === AssetProductType.Gilts);
    const purchased = (nextState.assetMaturityLadders?.[AssetProductType.Gilts] ?? []).find((bucket) => bucket.tenorMonths === 24);
    expect(execution?.executedAmount).toBeCloseTo(100e6, 2);
    expect(purchased).toBeDefined();
    expect(purchased?.notional).toBeCloseTo(execution!.executedAmount, 2);
    expect(purchased?.rate).toBeCloseTo(expectedYield, 10);
    expect(nextState.periodFlows!.interestIncomeByProduct.Gilts).toBeCloseTo(
      (1.2e9 * .041 + 100e6 * expectedYield) / 12, 2
    );
  });

  it('earns the first coupon on a purchase after selling the entire portfolio', () => {
    const engine = createSimulationEngine();
    const trade = (amountDelta: number) => ({
      type: 'buySellAsset' as const, productType: AssetProductType.Gilts, amountDelta, tenorMonths: 24,
    });
    const sold = engine.step({ state: initialState, config: baseConfig, actions: [trade(-1.2e9)], shocks: [] }).nextState;
    expect(item(sold, AssetProductType.Gilts).balance).toBe(0);
    const purchased = engine.step({ state: sold, config: baseConfig, actions: [trade(100e6)], shocks: [] }).nextState;
    const rate = nelsonSiegelYield(sold.market.giltCurve.nelsonSiegel, 2);
    expect(purchased.periodFlows!.interestIncomeByProduct.Gilts).toBeCloseTo(100e6 * rate / 12, 2);
    expect(purchased.assetMaturityLadders!.Gilts![0].monthsToMaturity).toBe(23);
  });

  it.each([.01, -.01])('settles at par through final maturity after a yield move of %s', (shock) => {
    const engine = createSimulationEngine();
    let state = cloneBankState(initialState);
    const opening = item(state, AssetProductType.Gilts);
    const unrelatedOCI = state.financial.capital.accumulatedOCI - opening.security!.lossAllowance!;
    state.assetMaturityLadders!.Gilts = [1, 2].map(monthsToMaturity => ({
      tenorMonths: 24, monthsToMaturity, notional: opening.balance / 2, rate: opening.interestRate,
    }));
    state.market.riskFreeLong += shock;
    for (const monthsLeft of [1, 0]) {
      state = engine.step({ state, config: baseConfig, actions: [], shocks: [] }).nextState;
      const gilts = item(state, AssetProductType.Gilts);
      const par = monthsLeft * 600e6;
      expect(gilts.security!.amortisedCost).toBeCloseTo(par, 2);
      expect(gilts.security!.lossAllowance).toBeCloseTo(securityEcl(gilts, baseConfig), 6);
      expect(state.financial.capital.accumulatedOCI - unrelatedOCI).toBeCloseTo(
        gilts.balance - par + gilts.security!.lossAllowance!, 2
      );
      expect(checkInvariants(state)).toEqual([]);
      const cf = state.financial.cashFlowStatement;
      expect(cf.investingCashFlow).toBeCloseTo(600e6, 2);
      expect(cf.operatingCashFlow + cf.investingCashFlow + cf.financingCashFlow).toBeCloseTo(cf.netChange, 2);
    }
    expect(item(state, AssetProductType.Gilts).balance).toBeCloseTo(0, 2);
    expect(state.financial.capital.accumulatedOCI).toBeCloseTo(unrelatedOCI, 2);
  });

  it('uses the structured settlement amount when a purchase is clipped by reserves', () => {
    const state = cloneBankState(initialState);
    const { nextState, executions, events } = createSimulationEngine().step({
      state,
      config: baseConfig,
      actions: [{ type: 'buySellAsset', productType: AssetProductType.Gilts, amountDelta: 10e9, tenorMonths: 60 }],
      shocks: [],
    });
    const execution = executions.assetTrades.find((trade) => trade.productType === AssetProductType.Gilts);
    const purchased = (nextState.assetMaturityLadders?.[AssetProductType.Gilts] ?? []).find((bucket) => bucket.tenorMonths === 60);
    expect(events.some((event) => event.message.includes('Insufficient cash to buy Gilts'))).toBe(true);
    expect(execution?.requestedAmount).toBe(10e9);
    expect(execution?.executedAmount ?? 0).toBeGreaterThan(0);
    expect(execution?.executedAmount ?? 0).toBeLessThan(10e9);
    expect(purchased?.notional).toBeCloseTo(execution!.executedAmount, 2);
  });
});
