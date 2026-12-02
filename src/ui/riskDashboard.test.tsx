import { describe, expect, it } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import RiskDashboard from '../components/RiskDashboard';
import PerformanceReport from '../components/PerformanceReport';
import TopMetricsPanel from '../components/TopMetricsPanel';
import { initialState } from '../config/initialState';
import { baseConfig } from '../config/baseConfig';
import { buildRiskDashboardData } from '../presentation/reports/risk';

describe('risk reporting UI', () => {
  it('renders a dense risk dashboard with structural, macro and curve intelligence', () => {
    const html = renderToStaticMarkup(
      <RiskDashboard state={initialState} config={baseConfig} attribution={null} />
    );

    expect(html).toContain('Bank risk position');
    expect(html).toContain('Capital &amp; liquidity');
    expect(html).toContain('Balance-sheet risk');
    expect(html).toContain('Structural indicators');
    expect(html).toContain('Earnings &amp; franchise');
    expect(html).toContain('Macro model');
    expect(html).toContain('Gilt curve');
    expect(html).toContain('CET1');
    expect(html).toContain('LCR');
    const shared = buildRiskDashboardData(initialState, baseConfig);
    expect(html).toContain(shared.status);
    expect(html).toContain(shared.macroModel.find((item) => item.label === 'R* real')!.value);
    expect(html).toContain(shared.curve.diagnostics.find((item) => item.label === '10Y')!.value);

    expect(html).toContain('Loan / deposit');
    expect(html).toContain('Liquid assets / assets');
    expect(html).toContain('RWA density');
    expect(html).toContain('Stage 2 + 3 loans');
    expect(html).toContain('Provision / Stage 3');
    expect(html).toContain('Largest depositor');

    expect(html).toContain('Regime');
    expect(html).toContain('Normal');
    expect(html).toContain('R* real');
    expect(html).toContain('1.25%');
    expect(html).toContain('Neutral nominal');
    expect(html).toContain('3.25%');
    expect(html).toContain('Policy target');
    expect(html).toContain('Term premium');
    expect(html).toContain('Demand (D)');
    expect(html).toContain('Financial stress (F)');

    expect(html).toContain('aria-label="Current gilt yield curve line chart"');
    expect(html).toContain('<path class="gilt-curve-line"');
    expect(html).toContain('1Y');
    expect(html).toContain('30Y');
    expect(html).toContain('2s10s');
    expect(html).toContain('NS level β0');
    expect(html).not.toContain('aria-label="Gilt curve yields"');
    expect(html).not.toContain('stable funding confidence');
    expect(html).not.toContain('aria-label="Risk dashboard sections"');

    expect(html).not.toContain('Prudential dashboard');
    expect(html).not.toContain('Open help');
    expect(html).not.toContain('Mechanics references');
  });

  it('shows the funding-access state without exposing the underlying confidence score', () => {
    const state = structuredClone(initialState);
    state.risk.riskMetrics.fundingConfidenceScore = 0.123456;

    const data = buildRiskDashboardData(state, baseConfig);
    const accessMetric = data.balanceSheet.find((item) => item.label === 'Funding access');

    expect(accessMetric?.value).toBe('Stable');
    expect(JSON.stringify(data)).not.toContain('12.35%');
    expect(JSON.stringify(data)).not.toContain('Funding confidence');

    const panel = renderToStaticMarkup(
      <TopMetricsPanel
        riskMetrics={state.risk.riskMetrics}
        config={baseConfig}
        gdpGrowthMoM={state.market.gdpGrowthMoM}
        inflationRate={state.market.inflationRate}
        unemploymentRate={state.market.unemploymentRate}
        baseRate={state.market.baseRate}
        creditSpread={state.market.creditSpread}
        equity={state.financial.capital.cet1}
        assets={state.financial.balanceSheet.items.reduce((sum, item) => sum + item.balance, 0)}
        sharePrice={state.equityMarket.sharePrice}
        marketCap={state.equityMarket.marketCap}
        epsTtm={state.equityMarket.epsTtm}
        peMultiple={state.equityMarket.peMultiple}
        roe={0}
        nim={0}
      />
    );
    expect(panel).toContain('Confidence State');
    expect(panel).not.toContain('Funding Confidence');
    expect(panel).not.toContain('12.35%');
  });

  it('does not render the removed first-year board challenges', () => {
    const html = renderToStaticMarkup(<PerformanceReport history={[initialState]} />);
    expect(html).not.toContain('board challenges');
    expect(html).not.toContain('/3 stars');
  });
});
