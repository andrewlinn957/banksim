import { describe, expect, it } from 'vitest';
import { baseConfig as config } from '../config/baseConfig';
import { initialState } from '../config/initialState';
import { AssetProductType as Asset } from '../domain/enums';
import { cloneBankState } from './clone';
import { remainingMortgageFixMonths, stepLoanCohorts, upsertOriginationCohort } from './loanCohorts';

const mortgage = Asset.Mortgages;
const service = (state: typeof initialState, dtMonths = 1) =>
  stepLoanCohorts({ state, config, dtMonths, pdMultiplier: 0, lgdMultiplier: 1 });

describe('Loan contract identity and coupon resets', () => {
  it('retains the opening book and older renewals when new draws request their IDs', () => {
    const state = cloneBankState(initialState);
    const opening = state.loanCohorts[mortgage]!.find(c => c.cohortId === 0)!;
    const original = structuredClone(opening);
    const loan = { state, config, productType: mortgage, principal: 2e6,
      annualInterestRate: .055, annualPd: .005, lgd: .25, maxLtv: .95, fixedPeriodMonths: 60 };
    upsertOriginationCohort({ ...loan, cohortId: 0 });
    expect(opening).toEqual(original);
    const draw = state.loanCohorts[mortgage]!.at(-1)!;
    expect(draw).toMatchObject({ originationStep: 1, ageMonths: 0, fixedPeriodMonths: 60, ltv: .95 });
    expect(draw.lgd).toBeCloseTo(.41);
    expect(draw.annualPd).toBeCloseTo(.0066);

    service(state, 2);
    state.time.step += 2;
    const consumer = state.loanCohorts[Asset.ConsumerLoans]!;
    const renewal = consumer.find(c => c.renewalCount && c.ageMonths > 0)!;
    const previous = structuredClone(renewal);
    upsertOriginationCohort({ ...loan, productType: Asset.ConsumerLoans, cohortId: renewal.cohortId });
    expect(renewal).toEqual(previous);
    expect(consumer.at(-1)).toMatchObject({ originationStep: 3, ageMonths: 0, annualInterestRate: .055 });
    expect(new Set(consumer.map(c => c.cohortId)).size).toBe(consumer.length);
  });

  it('pays the last fixed coupon then tracks the market while a longer fix stays locked', () => {
    const state = cloneBankState(initialState);
    state.loanCohorts = { [mortgage]: [] };
    const book = state.loanCohorts[mortgage]!;
    const loan = { state, config, productType: mortgage, principal: 1e6,
      annualInterestRate: .05, annualPd: .005, lgd: .25 };
    for (const fixedPeriodMonths of [24, 60]) upsertOriginationCohort({ ...loan, fixedPeriodMonths });
    expect(book).toHaveLength(2);
    state.market.competitorMortgageRate = .065;
    service(state, 23);
    const [short, long] = book;
    expect(remainingMortgageFixMonths(short)).toBe(1);
    const lastFixedInterest = (short.outstandingPrincipal + long.outstandingPrincipal) * .05 / 12;
    expect(service(state).loanInterestIncome).toBeCloseTo(lastFixedInterest, 6);
    expect(remainingMortgageFixMonths(short)).toBe(0);
    const firstVariableInterest = (short.outstandingPrincipal * .065 + long.outstandingPrincipal * .05) / 12;
    expect(service(state).loanInterestIncome).toBeCloseTo(firstVariableInterest, 6);
    state.market.competitorMortgageRate = .042;
    service(state);
    expect(short.annualInterestRate).toBe(.042);
    expect(long.annualInterestRate).toBe(.05);
  });

  it('staggers opening expiries and derives the same dates for legacy loans', () => {
    const opening = initialState.loanCohorts[mortgage]!;
    expect(new Set(opening.map(remainingMortgageFixMonths)).size).toBe(24);
    for (const c of opening) {
      expect(c.ltv).toBe(.85);
      const afterYear = { ...c, ageMonths: c.ageMonths + 12 };
      expect(remainingMortgageFixMonths({ ...afterYear, fixedPeriodMonths: undefined }))
        .toBe(Math.max(0, remainingMortgageFixMonths(c) - 12));
    }
  });
});
