import { describe, expect, it } from 'vitest';
import { baseConfig } from '../config/baseConfig';
import { initialState } from '../config/initialState';
import { AssetProductType } from '../domain/enums';
import { cloneBankState } from './clone';
import { applyLoanBehaviour, createSimulationEngine } from './simulation';
import { commitmentEcl } from './impairment';

const getBalance = (state: typeof initialState, productType: AssetProductType): number =>
  state.financial.balanceSheet.items.find((item) => item.productType === productType)?.balance ?? 0;

describe('Loan origination pipeline', () => {
  it('cheaper mortgage pricing increases pipeline demand and approvals', () => {
    const engine = createSimulationEngine();

    const baseline = engine.step({
      state: cloneBankState(initialState),
      config: baseConfig,
      actions: [],
      shocks: [],
    }).nextState;

    const priced = engine.step({
      state: cloneBankState(initialState),
      config: baseConfig,
      actions: [
        {
          type: 'adjustRate',
          productType: AssetProductType.Mortgages,
          newRate: initialState.market.competitorMortgageRate - 0.01,
        },
      ],
      shocks: [],
    }).nextState;

    const baselinePipeline = baseline.loanPipelines[AssetProductType.Mortgages];
    const pricedPipeline = priced.loanPipelines[AssetProductType.Mortgages];
    expect(pricedPipeline).toBeTruthy();
    expect(baselinePipeline).toBeTruthy();

    expect((pricedPipeline?.demandNotional ?? 0)).toBeGreaterThan(baselinePipeline?.demandNotional ?? 0);
    expect((pricedPipeline?.approvedNotional ?? 0)).toBeGreaterThan(baselinePipeline?.approvedNotional ?? 0);
  });

  it('underwriting tightening reduces approvals before balances fully react', () => {
    const engine = createSimulationEngine();

    const queuedStateLoose = cloneBankState(initialState);
    queuedStateLoose.loanPipelines[AssetProductType.Mortgages] = {
      demandNotional: 0,
      approvedNotional: 0,
      committedNotional: 20e9,
    };
    const loose = engine.step({
      state: queuedStateLoose,
      config: baseConfig,
      actions: [],
      shocks: [],
    }).nextState;

    const queuedStateTight = cloneBankState(initialState);
    queuedStateTight.loanPipelines[AssetProductType.Mortgages] = {
      demandNotional: 0,
      approvedNotional: 0,
      committedNotional: 20e9,
    };
    const tight = engine.step({
      state: queuedStateTight,
      config: baseConfig,
      actions: [
        {
          type: 'setUnderwriting',
          productType: AssetProductType.Mortgages,
          tightness: 1,
        },
      ],
      shocks: [],
    }).nextState;

    const loosePipeline = loose.loanPipelines[AssetProductType.Mortgages];
    const tightPipeline = tight.loanPipelines[AssetProductType.Mortgages];
    expect((tightPipeline?.approvedNotional ?? 0)).toBeLessThan(loosePipeline?.approvedNotional ?? 0);

    const beforeBalance = getBalance(initialState, AssetProductType.Mortgages);
    const looseBalance = getBalance(loose, AssetProductType.Mortgages);
    const tightBalance = getBalance(tight, AssetProductType.Mortgages);
    expect(looseBalance).toBeGreaterThan(beforeBalance);
    expect(tightBalance).toBeLessThanOrEqual(looseBalance);
  });

  it('applies adverse selection PD uplift when origination pricing is far above benchmark', () => {
    const engine = createSimulationEngine();
    const state = cloneBankState(initialState);
    state.loanCohorts[AssetProductType.Mortgages] = [
      {
        productType: AssetProductType.Mortgages,
        cohortId: 99,
        originalPrincipal: 100e9,
        outstandingPrincipal: 100e9,
        annualInterestRate: state.market.competitorMortgageRate,
        termMonths: 360,
        ageMonths: 12,
        annualPd: baseConfig.productParameters[AssetProductType.Mortgages].baseDefaultRate,
        lgd: baseConfig.productParameters[AssetProductType.Mortgages].lossGivenDefault,
        stage: 'stage1',
      },
    ];

    const nearBenchmark = engine.step({
      state: cloneBankState(state),
      config: baseConfig,
      actions: [
        {
          type: 'adjustRate',
          productType: AssetProductType.Mortgages,
          newRate: state.market.competitorMortgageRate + 0.001,
        },
      ],
      shocks: [],
    }).nextState;

    const highPremium = engine.step({
      state: cloneBankState(state),
      config: baseConfig,
      actions: [
        {
          type: 'adjustRate',
          productType: AssetProductType.Mortgages,
          newRate: state.market.competitorMortgageRate + 0.03,
        },
      ],
      shocks: [],
    }).nextState;

    const nearCohort = nearBenchmark.loanCohorts[AssetProductType.Mortgages]?.find(
      (cohort) => cohort.originationStep === state.time.step + 1
    );
    const highCohort = highPremium.loanCohorts[AssetProductType.Mortgages]?.find(
      (cohort) => cohort.originationStep === state.time.step + 1
    );

    expect(nearCohort).toBeTruthy();
    expect(highCohort).toBeTruthy();
    expect((highCohort?.annualPd ?? 0)).toBeGreaterThan(nearCohort?.annualPd ?? 0);
    expect((highCohort?.annualPd ?? 0)).toBeGreaterThan(
      baseConfig.productParameters[AssetProductType.Mortgages].baseDefaultRate
    );
  });
});

describe('Contract terms between approval and funding', () => {
  const products = [AssetProductType.Mortgages, AssetProductType.ConsumerLoans, AssetProductType.CorporateLoans];
  const engine = createSimulationEngine();
  const rateActions = (newRate: number) => products.map(productType => ({ type: 'adjustRate' as const, productType, newRate }));

  it('honours prior offers without admitting new business or renewals at 100%', () => {
    const cheap = engine.step({ state: initialState, config: baseConfig, shocks: [], actions: [
      ...rateActions(0), { type: 'setMortgagePolicy', maxLtv: .75, fixedPeriodMonths: 60 },
    ] }).nextState;
    const expensive = engine.step({ state: cheap, config: baseConfig, shocks: [], actions: [
      ...rateActions(1), { type: 'setMortgagePolicy', maxLtv: .95, fixedPeriodMonths: 24 },
    ] }).nextState;
    for (const product of products) {
      const pending = cheap.loanPipelines[product]!.committedNotional;
      const { cancellationRateMonthly, drawdownRateMonthly } = baseConfig.behaviour.loanPipelineByProduct![product]!;
      expect(pending).toBeGreaterThan(0);
      const drawn = pending * (1 - cancellationRateMonthly) * drawdownRateMonthly;
      expect(expensive.loanPipelines[product]!.approvedNotional).toBe(0);
      expect(expensive.periodFlows!.renewalsByProduct[product] ?? 0).toBe(0);
      expect(expensive.periodFlows!.newLendingByProduct[product]).toBeCloseTo(drawn, 5);
      const contracts = expensive.loanCohorts[product]!.filter(c => c.originationStep === 2);
      expect(contracts).toHaveLength(1);
      expect(contracts[0].annualInterestRate).toBe(0);
      expect(contracts[0].annualPd).toBe(baseConfig.productParameters[product].baseDefaultRate);
      if (product === AssetProductType.Mortgages) {
        expect(contracts[0].fixedPeriodMonths).toBe(60);
        expect(contracts[0].ltv).toBe(.75);
      }
    }
    expect(expensive.periodFlows!.competitorPricing.mortgage).toBeLessThan(.07);
  });

  it('retains distinct approvals and discounts undrawn exposure using the agreed rate', () => {
    const state = cloneBankState(initialState);
    const mortgage = AssetProductType.Mortgages;
    const line = state.financial.balanceSheet.items.find(i => i.productType === mortgage)!;
    line.interestRate = state.market.competitorMortgageRate + .02;
    applyLoanBehaviour(state, baseConfig, 1, []);
    const [prior] = state.loanPipelines[mortgage]!.offers!;
    const allowance = commitmentEcl(state, baseConfig);
    line.interestRate = .025;
    state.behaviour.underwritingTightness![mortgage] = 1;
    expect(commitmentEcl(state, baseConfig)).toBe(allowance);
    state.time.step++;
    applyLoanBehaviour(state, baseConfig, 1, []);
    const loans = state.loanCohorts[mortgage]!.filter(c => c.originationStep === 2);
    expect(loans.map(c => c.annualInterestRate)).toEqual([prior.annualInterestRate, .025]);
    expect(loans[0].annualPd).toBeGreaterThan(loans[1].annualPd);
  });

  it('expires outstanding commitments when cash is exhausted without losing the undrawn amount early', () => {
    const state = cloneBankState(initialState);
    state.financial.balanceSheet.items.find(i => i.productType === AssetProductType.CashReserves)!.balance = 0;
    let balance = 0;
    for (let month = 0; month < 7; month++) {
      const flows = applyLoanBehaviour(state, baseConfig, 1, []);
      expect(flows.originatedNotional).toBe(0);
      balance += flows.approvedNotional - flows.cancelledNotional;
      const total = Object.values(state.loanPipelines).reduce((n, p) => n + p!.committedNotional, 0);
      expect(total).toBeCloseTo(balance, 5);
      state.time.step++;
    }
    expect(state.loanPipelines[AssetProductType.Mortgages]!.offers).toHaveLength(5);
  });

  it('uses saved opening terms for legacy balances when the next offer changes', () => {
    const state = cloneBankState(initialState);
    const product = AssetProductType.Mortgages;
    const price = state.financial.balanceSheet.items.find(i => i.productType === product)!.interestRate;
    state.loanPipelines[product]!.committedNotional = 1e6;
    const next = engine.step({ state, config: baseConfig, actions: rateActions(1), shocks: [] }).nextState;
    expect(next.loanPipelines[product]!.offers![0].annualInterestRate).toBe(price);
    expect(next.loanCohorts[product]!.find(c => c.originationStep === 1)!.annualInterestRate).toBe(price);
  });
});
