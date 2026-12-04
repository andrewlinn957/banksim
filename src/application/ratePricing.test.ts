import { describe, expect, it } from 'vitest';
import { initialState } from '../config/initialState';
import { baseConfig } from '../config/baseConfig';
import { AssetProductType, LiabilityProductType } from '../domain/enums';
import { createActionFormState, clearOneOffTransactions } from './actionFormState';
import { buildActionsFromParsed, parseActionFormInputs } from './playerControls';
import { marketRateFor, resolveRatePricing, toggleRatePricing } from './ratePricing';

describe('standing market-relative pricing', () => {
  it('resolves mixed instructions at each opening market without changing the form', () => {
    const form = { ...createActionFormState(initialState, baseConfig),
      retailCurrentAccountRate: 'spread:-50', mortgageRate: 'spread:+125',
      consumerLoanRate: '8%' };
    const next = { ...initialState, market: { ...initialState.market,
      competitorRetailCurrentAccountRate: 0.04, competitorMortgageRate: 0.05 } };
    const later = { ...next, market: { ...next.market, competitorRetailCurrentAccountRate: 0.045, competitorMortgageRate: 0.035 } };
    const check = (state: typeof initialState, deposit: number, mortgage: number) => {
      const parsed = parseActionFormInputs(form, { bankState: state });
      expect(parsed.hasErrors).toBe(false);
      const actions = buildActionsFromParsed(parsed, form, state);
      expect(actions.find(a => a.type === 'adjustRate' && a.productType === LiabilityProductType.RetailCurrentAccounts && Math.abs(a.newRate - deposit) < 1e-10)).toBeDefined();
      expect(actions.find(a => a.type === 'adjustRate' && a.productType === AssetProductType.Mortgages && Math.abs(a.newRate - mortgage) < 1e-10)).toBeDefined();
      expect(actions.find(a => a.type === 'adjustRate' && a.productType === AssetProductType.ConsumerLoans && a.newRate === 0.08)).toBeDefined();
    };
    check(next, 0.035, 0.0625);
    check(later, 0.04, 0.0475);
    expect(clearOneOffTransactions(form).retailCurrentAccountRate).toBe('spread:-50');
  });

  it('preserves effective rates on switching, caps market-driven extremes and rejects invalid spreads', () => {
    expect(toggleRatePricing('3.5%', 0.04, 'spread')).toBe('spread:-50');
    expect(toggleRatePricing('spread:-50', 0.04, 'absolute')).toBe('3.5%');
    expect(resolveRatePricing('spread:-50', 0.002)).toMatchObject({ effectiveRate: 0, spreadBps: -50, capped: true });
    expect(resolveRatePricing('spread:-50', 0.02)).toMatchObject({ effectiveRate: 0.015, capped: false });
    expect(resolveRatePricing('spread:+10000', 0.04)).toMatchObject({ effectiveRate: 1, capped: true });
    expect(resolveRatePricing('spread:', 0.04).error).toBeDefined();
    expect(resolveRatePricing('spread:10001', 0.04).error).toBeDefined();
    expect(marketRateFor('corporateLoanRate', initialState)).toBe(initialState.market.riskFreeLong + initialState.market.corporateLoanSpread);
  });
});
