import type { BankState } from '../domain/bankState';
import type { SimulationConfig } from '../domain/config';
import { AssetProductType } from '../domain/enums';
import type { RiskMetrics } from '../domain/risks';

type CapitalInputs = Pick<RiskMetrics, 'rwa' | 'internalCet1TargetRatio' | 'leverageExposure' | 'mdaTriggered'>;
export type PayoutDecision = Pick<RiskMetrics, 'maxPayoutRatio' | 'payoutBlockedByInternalTarget' | 'payoutConstraint'>;

// The internal CET1 target is a floor. Only the surplus can be distributed,
// with dividends taking priority over discretionary AT1 coupons.
export const distributionLimit = (state: BankState, config: SimulationConfig, metrics: CapitalInputs) => {
  const { cet1, accumulatedOCI, at1 } = state.financial.capital;
  const inclusion = Math.max(0, Math.min(1, config.behaviour.securitiesAccounting?.fvociCet1InclusionRate ?? 1));
  const capital = cet1 + accumulatedOCI * inclusion;
  const cash = state.financial.balanceSheet.items.find(item => item.productType === AssetProductType.CashReserves);
  const limits: [string, number][] = [
    ['internal target for CET1', capital - metrics.internalCet1TargetRatio * metrics.rwa],
    ['minimum CET1 ratio', capital - config.riskLimits.minCet1Ratio * metrics.rwa],
    ['minimum leverage ratio', capital + at1 - config.riskLimits.minLeverageRatio * metrics.leverageExposure],
    ['available cash', cash?.balance ?? 0],
  ];
  const [binding, surplus] = limits.reduce((a, b) => a[1] <= b[1] ? a : b);
  const block = metrics.mdaTriggered ? 'MDA restrictions' : state.status.hasFailed ? 'bank failure' : undefined;
  const capacity = block ? 0 : Math.max(0, surplus);
  const income = state.financial.incomeStatement.netIncome;
  // A policy cap still describes hypothetical positive earnings at opening.
  const maxPayoutRatio = capacity === 0 ? 0 : income > 0 ? Math.min(1, capacity / income) : 1;
  const payoutConstraint = maxPayoutRatio < 1 ? block ?? binding : undefined;
  const decision: PayoutDecision = {
    maxPayoutRatio,
    payoutConstraint,
    payoutBlockedByInternalTarget: payoutConstraint === 'internal target for CET1',
  };
  return { capacity, decision };
};
