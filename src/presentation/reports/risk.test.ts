import { describe, expect, it } from 'vitest';
import { initialState } from '../../config/initialState';
import { baseConfig } from '../../config/baseConfig';
import { AssetProductType } from '../../domain/enums';
import { cloneBankState } from '../../engine/clone';
import { buildCapitalMarketsBook } from '../../engine/capitalMarkets';
import { formatPct } from '../../utils/formatters';
import { buildRiskDashboardData } from './risk';

describe('risk dashboard presentation data', () => {
  it('preserves dashboard signals, macro outputs, curve points and displayed precision', () => {
    const report = buildRiskDashboardData(initialState, baseConfig);

    expect(report.signals.map((signal) => signal.label)).toEqual(['CET1', 'Leverage', 'LCR', 'NSFR']);
    expect(report.signals[0].value).toBe(initialState.risk.riskMetrics.cet1Ratio);
    expect(report.signals[0].barWidthPct).toBeGreaterThanOrEqual(0);
    expect(report.macroObserved.find((item) => item.label === 'Regime')?.value).toBe('Normal');
    expect(report.macroModel.find((item) => item.label === 'R* real')?.value).toBe('1.25%');
    expect(report.curve.series.map((point) => point.label)).toEqual(Object.keys(initialState.market.giltCurve.yields));
    expect(report.curve.diagnostics.find((item) => item.label === '10Y')?.value).toBe(formatPct(initialState.market.giltCurve.yields.y10));
  });

  it('uses the same gross late arrears and workout balances for Risk and senior pricing', () => {
    const state = cloneBankState(initialState);
    const product = AssetProductType.CorporateLoans;
    const loan = state.loanCohorts[product]![0];
    state.loanCohorts = { [product]: [{
      ...loan, stage: 'stage1', outstandingPrincipal: 90e6,
      arrears: { days1to30: 2e6, days31to60: 3e6, days61to89: 1e6 },
    }] };
    state.workoutPipelines = { [product]: [{
      productType: product, sourceCohortId: loan.cohortId, stageAtDefault: 'stage2',
      defaultedPrincipal: 11e6, modificationAdjustment: -1e6, monthsToResolution: 6, expectedRecoveryRate: .5,
    }] };
    state.financial.provisionStock.total = 6e6;
    const metrics = buildRiskDashboardData(state, baseConfig).structural;
    const value = (label: string) => metrics.find(metric => metric.label === label)?.value;
    expect(value('Stage 2 + 3 loans')).toBe('14.00%');
    expect(value('Stage 3 loans')).toBe('10.00%');
    expect(value('Provision / Stage 3')).toBe('60.00%');
    const { fundingMarketAssessment } = buildCapitalMarketsBook(state, baseConfig, {
      instrument: 'senior', targetAmount: 100e6, tenorMonths: 36,
    });
    expect(fundingMarketAssessment?.fundamentals).toMatchObject({ stage2Share: .04, stage3Share: .1 });
    expect(fundingMarketAssessment?.drivers.find(d => d.key === 'assetQuality')?.spreadBps).toBeGreaterThan(0);
  });
});
