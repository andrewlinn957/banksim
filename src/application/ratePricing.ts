import type { BankState } from '../domain/bankState';
import { parseRateInput } from '../utils/parsers';

export const RATE_PRICING_FIELDS = [
  'retailCurrentAccountRate', 'termDepositRate', 'corporateDepositRate',
  'mortgageRate', 'consumerLoanRate', 'corporateLoanRate',
] as const;
export type RatePricingField = typeof RATE_PRICING_FIELDS[number];

export const isRatePricingField = (field: string): field is RatePricingField =>
  (RATE_PRICING_FIELDS as readonly string[]).includes(field);

export const marketRateFor = (field: RatePricingField, state: BankState): number => {
  const market = state.market;
  switch (field) {
    case 'retailCurrentAccountRate': return market.competitorRetailCurrentAccountRate;
    case 'termDepositRate': return market.competitorTermDepositRate;
    case 'corporateDepositRate': return market.competitorCorporateDepositRate ?? market.competitorRetailCurrentAccountRate;
    case 'mortgageRate': return market.competitorMortgageRate;
    case 'consumerLoanRate': return market.competitorConsumerLoanRate;
    case 'corporateLoanRate': return market.riskFreeLong + market.corporateLoanSpread;
  }
};

// Encode relative instructions in the existing string-valued form fields. Legacy
// absolute strings, numeric API inputs and version-one saved sessions remain valid.
export const SPREAD_PREFIX = 'spread:';
export const isSpreadRate = (raw: string): boolean => raw.startsWith(SPREAD_PREFIX);
export const spreadText = (raw: string): string => raw.slice(SPREAD_PREFIX.length);

export const parseSpreadBps = (raw: string): number | undefined => {
  const text = spreadText(raw).trim();
  if (!/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)$/.test(text)) return undefined;
  const value = Number(text);
  return Number.isFinite(value) && Math.abs(value) <= 10000 ? value : undefined;
};

export const resolveRatePricing = (raw: string, marketRate?: number) => {
  if (!isSpreadRate(raw)) {
    const parsed = parseRateInput(raw);
    return { mode: 'absolute' as const, effectiveRate: parsed.value, marketRate,
      spreadBps: parsed.value !== undefined && marketRate !== undefined ? (parsed.value - marketRate) * 10000 : undefined,
      capped: false, error: parsed.error };
  }
  const spreadBps = parseSpreadBps(raw);
  const requested = spreadBps !== undefined && marketRate !== undefined ? marketRate + spreadBps / 10000 : undefined;
  const effectiveRate = requested === undefined ? undefined : Math.min(1, Math.max(0, requested));
  return { mode: 'spread' as const, marketRate, spreadBps, effectiveRate,
    capped: requested !== effectiveRate,
    error: spreadBps === undefined ? 'Enter a signed spread between -10000 and 10000 bps' : undefined };
};

export const toggleRatePricing = (raw: string, marketRate: number, mode: 'absolute' | 'spread'): string => {
  const pricing = resolveRatePricing(raw, marketRate);
  if (pricing.mode === mode || pricing.effectiveRate === undefined) return raw;
  return mode === 'spread'
    ? SPREAD_PREFIX + String(Number(((pricing.effectiveRate - marketRate) * 10000).toFixed(8)))
    : String(Number((pricing.effectiveRate * 100).toFixed(10))) + '%';
};
