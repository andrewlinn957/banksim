import type { BankState } from '../domain/bankState';
import type { SimulationConfig } from '../domain/config';
import { LiabilityProductType } from '../domain/enums';

export const boeHaircut = (state: BankState, config: SimulationConfig) =>
  Math.min(0.25, Math.max(0, config.behaviour.boeFunding?.levelAHaircut ?? 0.03, state.market.giltRepoHaircut));

// Older saves did not record the contractual haircut. Estimate their cover
// from the saved market before any new orders or market shocks are applied.
export const requiredBoePledge = (state: BankState, config: SimulationConfig) =>
  state.fundingLadders[LiabilityProductType.BankOfEnglandFunding]?.reduce(
    (sum, loan) => sum + (loan.pledgedGilts ?? loan.notional / (1 - boeHaircut(state, config))), 0,
  ) ?? 0;
