import { describe, expect, it } from 'vitest';
import { baseConfig } from '../config/baseConfig';
import { initialState } from '../config/initialState';
import { AssetProductType } from '../domain/enums';
import { cloneBankState } from './clone';
import { calculateRiskMetrics } from './metrics';
import { createSimulationEngine } from './simulation';

describe('IRRBB and hedges', () => {
  it('limits a longer mortgage offer to loans actually booked, even on a review date', () => {
    const engine = createSimulationEngine();
    const state = cloneBankState(initialState);
    state.time.step = 23;
    const close = (fixedPeriodMonths: number) => engine.step({
      state, config: baseConfig, shocks: [],
      actions: [{ type: 'setMortgagePolicy', maxLtv: .85, fixedPeriodMonths }],
    }).nextState;
    const short = close(24), long = close(60);
    const draw = long.periodFlows!.newLendingByProduct.Mortgages!;
    expect(draw).toBeGreaterThan(0);
    // An extra three years of exposure to a 100 bp shift cannot cost more
    // than 3% of the amount fixed on these terms.
    const loss = short.risk.riskMetrics.eveSensitivity100bp - long.risk.riskMetrics.eveSensitivity100bp;
    expect(loss).toBeGreaterThan(0);
    expect(loss).toBeLessThan(draw * .03);
    expect(long.risk.pillar2A!.assessmentStep).toBe(24);
    expect(Math.abs(long.risk.pillar2A!.assessedRate - short.risk.pillar2A!.assessedRate)).toBeLessThan(.0001);
    long.behaviour.mortgagePolicy = { ...short.behaviour.mortgagePolicy! };
    const refreshed = calculateRiskMetrics({ state: long, config: baseConfig });
    expect(refreshed.eveSensitivity100bp).toBe(long.risk.riskMetrics.eveSensitivity100bp);
    expect(refreshed.niiSensitivity100bp).toBe(long.risk.riskMetrics.niiSensitivity100bp);
  });

  it('weights remaining mortgage fixes by outstanding principal and recognises expiry', () => {
    const state = cloneBankState(initialState);
    const template = state.loanCohorts.Mortgages![0];
    const sensitivities = (ageMonths: number, share: number) => {
      state.loanCohorts.Mortgages = [
        { ...template, ageMonths: 24, termMonths: 300, fixedPeriodMonths: 24, outstandingPrincipal: (1 - share) * 7.2e9 },
        { ...template, ageMonths, termMonths: 300, fixedPeriodMonths: 24, outstandingPrincipal: share * 7.2e9 },
      ];
      return calculateRiskMetrics({ state, config: baseConfig });
    };
    const floating = sensitivities(24, 1);
    const fixed = sensitivities(0, 1);
    const mixed = sensitivities(0, .25);
    const seasoned = sensitivities(12, 1);
    for (const key of ['eveSensitivity100bp', 'niiSensitivity100bp'] as const) {
      expect(fixed[key]).toBeLessThan(seasoned[key]);
      expect(seasoned[key]).toBeLessThan(floating[key]);
      expect(mixed[key]).toBeCloseTo(.75 * floating[key] + .25 * fixed[key], 4);
    }
  });

  it('distinguishes two and ten year gilt purchases of equal size', () => {
    const engine = createSimulationEngine();
    const buy = (tenorMonths: number) => engine.step({
      state: initialState, config: baseConfig, shocks: [],
      actions: [{ type: 'buySellAsset', productType: AssetProductType.Gilts, amountDelta: 500e6, tenorMonths }],
    }).nextState.risk.riskMetrics;
    const short = buy(24), long = buy(120);
    // Eight more years on £500m means about £40m more EVE risk per 100bp.
    expect(short.eveSensitivity100bp - long.eveSensitivity100bp).toBeGreaterThan(35e6);
    expect(long.niiSensitivity100bp).toBeLessThan(short.niiSensitivity100bp);
  });

  it('a directional hedge reduces absolute NII sensitivity with carry tradeoff', () => {
    const engine = createSimulationEngine();
    const baseline = engine.step({
      state: cloneBankState(initialState),
      config: baseConfig,
      actions: [],
      shocks: [],
    }).nextState;

    const direction =
      baseline.risk.riskMetrics.niiSensitivity100bp > 0
        ? 'receiveFixedPayFloat'
        : 'payFixedReceiveFloat';

    const hedged = engine.step({
      state: cloneBankState(initialState),
      config: baseConfig,
      actions: [
        {
          type: 'enterHedge',
          direction,
          notional: 2e9,
          fixedRate: 0.02,
          maturityMonths: 36,
        },
      ],
      shocks: [],
    }).nextState;

    expect(Math.abs(hedged.risk.riskMetrics.niiSensitivity100bp)).toBeLessThan(
      Math.abs(baseline.risk.riskMetrics.niiSensitivity100bp)
    );
    expect(Number.isFinite(hedged.financial.incomeStatement.hedgeCarry)).toBe(true);
  });
});
