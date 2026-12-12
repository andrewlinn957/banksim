import type { BankState, ContractualMaturityBucket } from '../domain/bankState';
import type { ProductType } from '../domain/enums';
import type { AssetTradeExecution } from '../domain/execution';
import { PRODUCTS } from '../products/catalogue';
import { getCapability, productsWithCapability } from '../products/capabilities';
import { nelsonSiegelYield } from './ukMarketModel';
import type { SecuritiesValuationResult, SimulationEvent } from './simulation';

const EPS = 1e-9;
const clamp = (value: number, min: number, max: number): number => Math.min(Math.max(value, min), max);

const findPosition = (state: BankState, productType: ProductType) =>
  state.financial.balanceSheet.items.find((item) => item.productType === productType);

const settlementAssetType = (): ProductType | undefined =>
  productsWithCapability('treasuryAsset').find(
    (product) => product.capabilities.treasuryAsset?.settlementAsset
  )?.productType;

export const syncFloatingTreasuryAssetRates = (state: BankState): void => {
  productsWithCapability('treasuryAsset').forEach((product) => {
    const capability = product.capabilities.treasuryAsset;
    if (capability?.rateSource !== 'bankRate') return;
    const position = findPosition(state, product.productType);
    if (position) position.interestRate = Math.max(0, state.market.baseRate);
  });
};

const quotedRate = (state: BankState, productType: ProductType, tenorMonths: number): number => {
  const capability = getCapability(productType, 'treasuryAsset');
  if (capability?.rateSource === 'bankRate') return Math.max(0, state.market.baseRate);
  if (capability?.rateSource === 'giltCurve') {
    return Math.max(0, nelsonSiegelYield(state.market.giltCurve.nelsonSiegel, clamp(tenorMonths / 12, 0.25, 30)));
  }
  return Math.max(0, findPosition(state, productType)?.interestRate ?? 0);
};

const openingBuckets = (state: BankState, productType: ProductType): ContractualMaturityBucket[] => {
  const modern = state.assetMaturityLadders?.[productType];
  if (modern) return modern.map((bucket) => ({ ...bucket }));
  // Existing Phase-1 saves briefly stored asset maturities in fundingLadders.
  return (state.fundingLadders?.[productType] ?? []).map((bucket) => ({ ...bucket }));
};

const scaleBuckets = (buckets: ContractualMaturityBucket[], factor: number): ContractualMaturityBucket[] =>
  buckets
    .map((bucket) => ({ ...bucket, notional: Math.max(0, bucket.notional * factor) }))
    .filter((bucket) => bucket.notional > EPS);

const weightedRate = (buckets: readonly ContractualMaturityBucket[], fallback: number): number => {
  const total = buckets.reduce((sum, bucket) => sum + Math.max(0, bucket.notional), 0);
  return total > 0
    ? buckets.reduce((sum, bucket) => sum + Math.max(0, bucket.notional) * Math.max(0, bucket.rate), 0) / total
    : fallback;
};

const weightedRemainingYears = (buckets: readonly ContractualMaturityBucket[], fallback: number): number => {
  const total = buckets.reduce((sum, bucket) => sum + Math.max(0, bucket.notional), 0);
  return total > 0
    ? buckets.reduce((sum, bucket) => sum + Math.max(0, bucket.notional) * Math.max(1, bucket.monthsToMaturity), 0) / total / 12
    : fallback;
};

const lifecycleEvent = (productType: ProductType, message: string, step: number): SimulationEvent => ({
  id: `pending-asset-maturity-${productType}-${step}`,
  severity: 'info',
  message,
  timestamp: 0,
  tags: ['market', 'liquidity'],
});

/** Set the coupon on the executed book before interest accrues. Both purchases
 * and sales use settlement amounts, including any clipping by available cash. */
export const applyContractualAssetTrades = (
  openingState: BankState,
  closingState: BankState,
  executions: readonly AssetTradeExecution[],
): void => {
  for (const product of productsWithCapability('treasuryAsset')) {
    const capability = product.capabilities.treasuryAsset;
    if (!capability?.contractualMaturity) continue;
    const productType = product.productType;
    const closingPosition = findPosition(closingState, productType);
    if (!closingPosition) continue;

    let buckets = openingBuckets(openingState, productType);
    const trades = executions.filter(
      (execution) => execution.productType === productType && execution.executedAmount > EPS
    );
    const netTrade = trades.reduce(
      (sum, trade) => sum + (trade.side === 'buy' ? trade.executedAmount : -trade.executedAmount),
      0
    );
    let carryingCursor = Math.max(0, closingPosition.balance - netTrade);
    const fallbackTenor = Math.max(3, Math.round(capability.permittedTenorMonths?.[0] ?? 60));

    for (const trade of trades) {
      if (trade.side === 'buy') {
        const requestedTenor = Math.max(3, Math.round(trade.tenorMonths ?? fallbackTenor));
        const permitted = capability.permittedTenorMonths;
        const tenorMonths = permitted?.length && !permitted.includes(requestedTenor)
          ? permitted.reduce(
              (best, tenor) => Math.abs(tenor - requestedTenor) < Math.abs(best - requestedTenor) ? tenor : best,
              permitted[0]
            )
          : requestedTenor;
        trade.executionRate ??= quotedRate(openingState, productType, tenorMonths);
        trade.tenorMonths = tenorMonths;
        buckets.push({
          tenorMonths,
          monthsToMaturity: tenorMonths,
          notional: trade.executedAmount,
          rate: trade.executionRate,
        });
        carryingCursor += trade.executedAmount;
      } else {
        const saleFraction = carryingCursor > EPS ? clamp(trade.executedAmount / carryingCursor, 0, 1) : 1;
        buckets = scaleBuckets(buckets, 1 - saleFraction);
        carryingCursor = Math.max(0, carryingCursor - trade.executedAmount);
      }
    }

    closingState.assetMaturityLadders ??= {};
    closingState.assetMaturityLadders[productType] = buckets;
    if (closingState.fundingLadders?.[productType]) delete closingState.fundingLadders[productType];
    closingPosition.interestRate = weightedRate(buckets, closingPosition.interestRate);
  }
};

/** Accrue the final coupon first, then remove the maturing principal from the
 * impairment base. Keep proceeds in the asset until funding has settled. */
export const prepareContractualAssetMaturities = (
  state: BankState,
  elapsedMonths: number,
  valuation: SecuritiesValuationResult,
): ((events: SimulationEvent[]) => void) => {
  const dtMonths = Math.max(1, Math.round(elapsedMonths));
  const settlementType = settlementAssetType();
  const cash = settlementType && findPosition(state, settlementType);
  const settlements: Array<(events: SimulationEvent[]) => void> = [];
  if (!cash || !settlementType) return () => {};

  for (const product of productsWithCapability('treasuryAsset')) {
    if (!product.capabilities.treasuryAsset?.contractualMaturity) continue;
    const productType = product.productType;
    const position = findPosition(state, productType);
    const buckets = state.assetMaturityLadders?.[productType];
    if (!position || !buckets) continue;
    const aged = buckets.map((bucket) => ({
      ...bucket,
      monthsToMaturity: bucket.monthsToMaturity - dtMonths,
    }));
    const matured = aged.filter((bucket) => bucket.monthsToMaturity <= 0);
    const survivors = aged.filter((bucket) => bucket.monthsToMaturity > 0);
    const maturedNotional = matured.reduce((sum, bucket) => sum + Math.max(0, bucket.notional), 0);
    const totalNotionalBeforeMaturity = aged.reduce((sum, bucket) => sum + Math.max(0, bucket.notional), 0);
    const maturityFraction = totalNotionalBeforeMaturity > EPS
      ? clamp(maturedNotional / totalNotionalBeforeMaturity, 0, 1)
      : 0;
    state.assetMaturityLadders![productType] = survivors;
    const security = position.security;
    if (survivors.length > 0) {
      position.interestRate = weightedRate(survivors, position.interestRate);
      if (security) security.effectiveDurationYears = weightedRemainingYears(survivors, security.effectiveDurationYears);
    } else {
      position.interestRate = 0;
      if (security) security.effectiveDurationYears = 0.25;
    }
    if (maturedNotional <= 0) continue;

    if (security) {
      const cost = security.amortisedCost ?? totalNotionalBeforeMaturity;
      // The whole opening allowance remains until recogniseSecurityImpairment
      // releases the expired portion through P&L and (for FVOCI) OCI.
      security.amortisedCost = Math.max(0, cost - maturedNotional);
      if (security.classification !== 'HTM') {
        // Only the surviving portion can retain a fair value mark.
        const reversal = (cost - position.balance) * maturityFraction;
        position.balance += reversal;
        if (security.classification === 'FVOCI') valuation.fvociOciMovement += reversal;
        else valuation.fvtplValuationImpact += reversal;
        const adjustments = valuation.nonCashAdjustmentsByProduct;
        adjustments[productType] = (adjustments[productType] ?? 0) - reversal;
      }
    }

    settlements.push((events) => {
      position.balance = Math.max(0, position.balance - maturedNotional);
      cash.balance += maturedNotional;
      if (position.encumbrance?.encumberedAmount) {
        position.encumbrance.encumberedAmount *= 1 - maturityFraction;
      }
      events.push(lifecycleEvent(
        productType,
        `${product.label} principal matured into ${PRODUCTS[settlementType].label}: £${(maturedNotional / 1e6).toFixed(1)}m; proceeds left uninvested`,
        state.time.step
      ));
    });
  }
  return events => settlements.forEach(settle => settle(events));
};
