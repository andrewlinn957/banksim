import { expect, it } from 'vitest';
import { baseConfig } from '../config/baseConfig';
import { initialState } from '../config/initialState';
import { AssetProductType, MaturityBucket } from '../domain/enums';
import { createPosition } from '../products/factory';
import { boeProduct, levelACollateral } from './boeCollateral';
import { cloneBankState } from './clone';
import { calculateCor011 } from './cor011';
import { calculateRiskMetrics } from './metrics';
import { prudentialLiquidityLines } from './prudential';

it('applies the 30-day and six-month boundaries separately to each draw and its pledge', () => {
  const state = cloneBankState(initialState);
  state.time.date = new Date('2027-01-01');
  const items = state.financial.balanceSheet.items;
  const gilts = items.find(i => i.productType === levelACollateral)!;
  const reserves = items.find(i => i.productType === AssetProductType.CashReserves)!;
  const before = calculateRiskMetrics({ state, config: baseConfig });
  items.push(createPosition(baseConfig, {
    productType: boeProduct, balance: 400e6, interestRate: .04, maturityBucket: MaturityBucket.LessThan1Y,
  }));
  reserves.balance += 400e6;
  gilts.encumbrance = { encumberedAmount: 420e6, remainingMonths: 6 };
  state.fundingLadders[boeProduct] = [30, 31, 180, 181].map(days => ({
    facility: 'ILTR', tenorMonths: 6, notional: 100e6, rate: .04, spreadBps: 3,
    pledgedGilts: 105e6, monthsToMaturity: days <= 31 ? 1 : 6,
    daysToMaturity: days, maturityDate: new Date(state.time.date.getTime() + days * 86400000).toISOString().slice(0, 10),
  }));

  const lines = prudentialLiquidityLines(state, baseConfig);
  const funding = lines.find(l => l.productType === boeProduct)!;
  expect(funding.lcrOutflowContributions).toMatchObject([{ amount: 100e6, factor: 0 }]);
  expect(calculateCor011(state, baseConfig).c76.level1Collateral30dInflows).toBe(105e6);
  expect(funding.asf).toBe(50e6);
  expect(lines.find(l => l.productType === levelACollateral)!.rsf).toBeCloseTo(52.5e6, 2);

  // Retaining all proceeds in reserves matches both sides' Bank Rate exposure.
  const after = calculateRiskMetrics({ state, config: baseConfig });
  expect(after.niiSensitivity100bp).toBeCloseTo(before.niiSensitivity100bp!, 2);
  expect(after.eveSensitivity100bp).toBeCloseTo(before.eveSensitivity100bp!, 2);
});
