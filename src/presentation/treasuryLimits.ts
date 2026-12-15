import type { BankState } from '../domain/bankState';
import type { SimulationConfig } from '../domain/config';
import type { ActionFormState } from '../application/playerControls';
import { parseMoneyInput } from '../utils/parsers';
import type { QueuedPlayerTransaction } from '../application/playerTransactions';
import { boeHaircut, requiredBoePledge, boeProduct, levelACollateral } from '../engine/boeCollateral';
import { debtFundingHeadroom } from '../engine/fundingHeadroom';

export interface TreasuryTransactionLimits {
  unencumberedGilts: number;
  collateralAfterHaircut: number;
  maxGiltSaleAmount: number;
  maxBoeFundingAmount: number;
}

/** Dynamic gilt-sale and secured-funding limits used by both React and the player API. */
export const buildTreasuryTransactionLimits = (
  state: BankState,
  config: SimulationConfig,
  form: ActionFormState,
  queue: readonly QueuedPlayerTransaction[] = [],
): TreasuryTransactionLimits => {
  const gilts = state.financial.balanceSheet.items.find((item) => item.productType === levelACollateral);
  const pledged = Math.max(gilts?.encumbrance?.encumberedAmount ?? 0, requiredBoePledge(state, config));
  const unencumberedGilts = Math.max(0, (gilts?.balance ?? 0) - pledged);
  // Only reserve collateral. An unsettled purchase can be clipped or cancelled,
  // so no drawing can depend on it. Removing any order releases its reservation.
  let sale = 0;
  let drawing = 0;
  for (const { action } of queue) {
    if (action.type === 'buySellAsset' && action.productType === levelACollateral) {
      sale += Math.max(0, -action.amountDelta);
    }
    if (action.type === 'drawBoeFunding') drawing += action.amount;
  }
  const draftSale = form.giltTradeDirection === 'sell'
    ? Math.max(0, parseMoneyInput(form.giltTradeAmount).value ?? 0)
    : 0;
  const advanceRate = 1 - boeHaircut(state, config);
  const due = form.boeFacility === 'ILTR'
    ? (state.fundingLadders[boeProduct] ?? []).filter(b => b.maturityDate && b.monthsToMaturity <= 1) : [];
  const released = due.reduce((sum, b) => sum + (b.pledgedGilts ?? 0), 0);
  const repaid = due.reduce((sum, b) => sum + b.notional, 0);
  const free = Math.max(0, unencumberedGilts - sale);
  return {
    unencumberedGilts,
    collateralAfterHaircut: Math.max(0, (free - draftSale) * advanceRate - drawing),
    maxGiltSaleAmount: Math.max(0, free - drawing / advanceRate),
    maxBoeFundingAmount: Math.max(0, Math.min(
      (free - draftSale + released) * advanceRate,
      debtFundingHeadroom(state, config) + repaid,
    ) - drawing),
  };
};
