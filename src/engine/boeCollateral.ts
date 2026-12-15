import type { BankState } from '../domain/bankState';
import type { SimulationConfig } from '../domain/config';
import { getCapability, productTypesWithCapability } from '../products/capabilities';

// The single player facility ledger has one collateral pool. Never silently
// choose the first asset or count the same pledge against two products.
const singleProduct = <T>(matches: T[], role: string): T => {
  if (matches.length !== 1) throw new Error(`Expected one ${role} product, found ${matches.length}`);
  return matches[0];
};
export const boeProduct = singleProduct(productTypesWithCapability('boeFunding').filter(
  product => getCapability(product, 'boeFunding')?.collateralSet === 'A',
), 'Level A secured funding');
// The liability names its collateral pool. Registering another eligible
// asset does not silently pledge it or duplicate the regulatory unwind.
const facility = getCapability(boeProduct, 'boeFunding')!;
export const levelACollateral = singleProduct(productTypesWithCapability('boeCollateral').filter(
  product => product === facility.collateralProduct && getCapability(product, 'boeCollateral')?.set === facility.collateralSet,
), 'Level A collateral');

export const boeHaircut = (state: BankState, config: SimulationConfig) =>
  Math.min(0.25, Math.max(0, config.behaviour.boeFunding?.levelAHaircut ?? 0.03, state.market.giltRepoHaircut));

// Older saves did not record the contractual haircut. Estimate their cover
// from the saved market before any new orders or market shocks are applied.
export const requiredBoePledge = (state: BankState, config: SimulationConfig) =>
  state.fundingLadders[boeProduct]?.reduce(
    (sum, loan) => sum + (loan.pledgedGilts ?? loan.notional / (1 - boeHaircut(state, config))), 0,
  ) ?? 0;
