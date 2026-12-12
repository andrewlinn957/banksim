/**
 * Beyond the old 20% capture floor, continue the product's linear demand
 * curve down to zero. Offers that attract no customers cannot move the
 * competitor benchmark or secure renewals either.
 */
export const extremePriceTakeUp = (offeredRate: number, benchmarkRate: number, pricingSensitivity: number): number =>
  Math.max(0, Math.min(1, (1 - pricingSensitivity * (offeredRate - benchmarkRate)) / 0.2));

export const mortgageOriginationRisk = (annualPd: number, lgd: number, maxLtv: number) => {
  const excess = Math.max(0, maxLtv - 0.75);
  return {
    annualPd: Math.min(0.999999, Math.max(0, annualPd * (1 + excess * 1.6))),
    lgd: Math.min(0.95, Math.max(0, lgd + excess * 0.8)),
  };
};
