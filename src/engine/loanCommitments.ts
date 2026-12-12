import type { LoanCommitment } from '../domain/bankState';
import type { LoanPipelineParameters } from '../domain/config';

// Include the month of approval. Expiry bounds the number of distinct
// undrawn vintages even when cash is exhausted and prices change each close.
export const OFFER_VALIDITY_MONTHS = 6;

const sameTerms = (a: LoanCommitment, b: LoanCommitment): boolean =>
  a.annualInterestRate === b.annualInterestRate && a.annualPd === b.annualPd &&
  a.lgd === b.lgd && a.maxLtv === b.maxLtv && a.fixedPeriodMonths === b.fixedPeriodMonths;

export const settleLoanCommitments = (
  opening: LoanCommitment[],
  approved: LoanCommitment,
  policy: LoanPipelineParameters,
  months: number,
  cash: number,
  fund: (offer: LoanCommitment, requested: number) => number,
) => {
  const cancellationRate = Math.min(1, Math.max(0, policy.cancellationRateMonthly * months));
  const drawRate = Math.min(1, Math.max(0, policy.drawdownRateMonthly * months));
  let cancelled = 0;
  const eligible = opening.map(offer => {
    const lapse = offer.notional * cancellationRate;
    cancelled += lapse;
    return { ...offer, notional: offer.notional - lapse };
  });
  if (approved.notional > 0) eligible.push(approved);

  // Allocate scarce cash pro rata. Only combine contracts with identical
  // economics drawn on the same date. Undrawn vintages keep their own expiry.
  const groups: LoanCommitment[][] = [];
  let available = 0;
  for (const offer of eligible) {
    available += offer.notional;
    const group = groups.find(g => sameTerms(g[0], offer));
    if (group) group.push(offer);
    else groups.push([offer]);
  }
  const requestedDrawdown = available * drawRate;
  const fundedFraction = available > 0 ? Math.min(drawRate, cash / available) : 0;
  let originated = 0;
  for (const group of groups) {
    const total = group.reduce((sum, offer) => sum + offer.notional, 0);
    if (total <= 0 || fundedFraction <= 0) continue;
    const funded = fund(group[0], total * fundedFraction);
    originated += funded;
    for (const offer of group) offer.notional *= Math.max(0, 1 - funded / total);
  }

  const offers: LoanCommitment[] = [];
  for (const offer of eligible) {
    offer.remainingMonths -= months;
    if (offer.remainingMonths <= 0) cancelled += offer.notional;
    else if (offer.notional > 0) offers.push(offer);
  }
  return { offers, requestedDrawdown, originated, cancelled };
};
