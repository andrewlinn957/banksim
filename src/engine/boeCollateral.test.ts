import { createActionFormState } from '../application/actionFormState';
import { buildTreasuryTransactionLimits } from '../presentation/treasuryLimits';
import { expect, it } from 'vitest';
import { baseConfig } from '../config/baseConfig';
import { getScenarioInitialState } from '../config/scenarios';
import { AssetProductType, LiabilityProductType } from '../domain/enums';
import { calculateCor011 } from './cor011';
import { prudentialLiquidityLines } from './prudential';
import { createSimulationEngine } from './simulation';

const funding = LiabilityProductType.BankOfEnglandFunding;
const gilts = AssetProductType.Gilts;
const start = () => getScenarioInitialState(null, baseConfig, { seed: 42 });
const position = (state: ReturnType<typeof start>, product: typeof gilts | typeof funding) =>
  state.financial.balanceSheet.items.find(item => item.productType === product)!;
const draw = (amount: number) => ({ type: 'drawBoeFunding', facility: 'ILTR', amount } as const);

it('keeps a £500m ILTR covered across gilt redemptions until each settlement reaches six months', () => {
  const engine = createSimulationEngine();
  let state = start();
  for (let month = 1; month <= 8; month++) {
    state = engine.step({ state, config: baseConfig, actions: month === 1 ? [draw(500e6)] : [], shocks: [] }).nextState;
    const collateral = position(state, gilts).encumbrance;
    const debt = position(state, funding).balance;
    expect(debt).toBeCloseTo(month <= 6 ? 500e6 : month === 7 ? 125e6 : 0, 2);
    expect(collateral.encumberedAmount).toBeCloseTo(debt / .97, 2);
    expect(collateral.remainingMonths ?? 0).toBe(8 - month);
    expect(prudentialLiquidityLines(state, baseConfig).find(i => i.productType === gilts)!.rsf).toBe(0);
    expect(state.status.hasFailed).toBe(false);
  }
});

it('releases only the maturing drawing, using each haircut and term for LCR and NSFR', () => {
  const engine = createSimulationEngine();
  const issue = (state: ReturnType<typeof start>, amount: number, tenor: number, haircut: number) =>
    engine.step({
      state, actions: [draw(amount)], shocks: [],
      config: { ...baseConfig, behaviour: { ...baseConfig.behaviour,
        boeFunding: { ...baseConfig.behaviour.boeFunding!, iltrTenorMonths: tenor, levelAHaircut: haircut },
      } },
    }).nextState;
  const first = issue(start(), 180e6, 3, .10);
  const second = issue(first, 240e6, 8, .20);
  expect(calculateCor011(second, baseConfig).c76.level1Collateral30dInflows).toBe(0);
  expect(prudentialLiquidityLines(second, baseConfig).find(i => i.productType === gilts)!.rsf).toBeCloseTo(150e6, 2);
  const third = engine.step({ state: second, config: baseConfig, actions: [], shocks: [] }).nextState;
  // On 28 March three April maturities fall within 30 days. The fourth
  // remains pledged until 29 April, beyond the 28 April close.
  expect(calculateCor011(third, baseConfig).c76.level1Collateral30dInflows).toBeCloseTo(150e6, 2);
  const fourth = engine.step({ state: third, config: baseConfig, actions: [], shocks: [] }).nextState;
  expect(position(fourth, gilts).encumbrance.encumberedAmount).toBeCloseTo(350e6, 2);
  expect(calculateCor011(fourth, baseConfig).c76.level1Collateral30dInflows).toBeCloseTo(50e6, 2);
  const fifth = engine.step({ state: fourth, config: baseConfig, actions: [], shocks: [] }).nextState;
  expect(position(fifth, gilts).encumbrance.encumberedAmount).toBeCloseTo(300e6, 2);
  expect(position(fifth, gilts).encumbrance.remainingMonths).toBe(5);
  expect(position(fifth, funding).balance).toBeCloseTo(240e6, 2);
});

it('repays the uncovered amount when a full draw leaves no replacement gilts', () => {
  const result = createSimulationEngine().step({
    state: start(), config: baseConfig, actions: [draw(1.164e9)], shocks: [],
  });
  const state = result.nextState;
  const book = position(state, gilts);
  expect(book.encumbrance.encumberedAmount).toBeCloseTo(book.balance, 2);
  expect(position(state, funding).balance).toBeCloseTo(book.balance * .97, 2);
  expect(state.fundingLadders[funding]!.reduce((sum, b) => sum + b.notional, 0)).toBeCloseTo(position(state, funding).balance, 2);
  expect(result.events.some(event => event.message.includes('BoE collateral shortfall'))).toBe(true);
  expect(state.status.hasFailed).toBe(false);
});

it('restores missing legacy cover in the ticket and the next close', () => {
  const engine = createSimulationEngine();
  const state = engine.step({ state: start(), config: baseConfig, actions: [draw(500e6)], shocks: [] }).nextState;
  delete state.fundingLadders[funding]![0].pledgedGilts;
  const book = position(state, gilts);
  book.encumbrance = { encumberedAmount: 494e6, remainingMonths: 6 };
  const pledge = 500e6 / (1 - Math.max(.03, state.market.giltRepoHaircut));
  const limits = buildTreasuryTransactionLimits(state, baseConfig, createActionFormState(state, baseConfig));
  expect(limits.maxGiltSaleAmount).toBeCloseTo(book.balance - pledge, 2);
  const after = engine.step({ state, config: baseConfig, actions: [], shocks: [] }).nextState;
  expect(position(after, gilts).encumbrance.encumberedAmount).toBeCloseTo(pledge, 2);
  expect(position(after, gilts).encumbrance.remainingMonths).toBe(6);
});

it('charges only from settlement, resets at Bank Rate and preserves the original spread', () => {
  const engine = createSimulationEngine();
  const state = start();
  const advance = (actions: ReturnType<typeof draw>[]) => engine.step({ state, config: baseConfig, actions, shocks: [] }).nextState;
  const control = advance([]);
  const next = advance([draw(400e6)]);
  const positions = next.fundingLadders[funding]!;
  expect(positions.map(p => p.settlementDate)).toEqual(['2026-01-08', '2026-01-15', '2026-01-22', '2026-01-29']);
  expect(positions.every(p => p.spreadBps === 3)).toBe(true);
  const expense = next.financial.incomeStatement.interestExpense - control.financial.incomeStatement.interestExpense;
  expect(expense).toBeCloseTo(100e6 * (state.market.baseRate + .0003) * (23 + 16 + 9 + 2) / 365, 2);
  next.market.baseRate = .08;
  const after = engine.step({ state: next, config: baseConfig, actions: [], shocks: [] }).nextState;
  expect(after.periodFlows!.fundingCostByProduct[funding]).toBeCloseTo(400e6 * .0803 * 28 / 365, 2);
  expect(after.fundingLadders[funding]![0].rate).toBeCloseTo(after.market.baseRate + .0003);
  expect(next.iltr!.history).toHaveLength(5);
});

it('can refinance a maturity with the released collateral and cannot double count principal', () => {
  const engine = createSimulationEngine();
  let state = start();
  for (let m = 0; m < 6; m++) {
    state = engine.step({ state, config: baseConfig, actions: m ? [] : [draw(800e6)], shocks: [] }).nextState;
  }
  const form = createActionFormState(state, baseConfig);
  const limit = buildTreasuryTransactionLimits(state, baseConfig, { ...form, boeFacility: 'ILTR' });
  expect(limit.unencumberedGilts).toBeLessThan(600e6);
  expect(limit.maxBoeFundingAmount).toBeGreaterThanOrEqual(600e6);
  const next = engine.step({ state, config: baseConfig, actions: [{ ...draw(600e6), strategy: 'refinance' }], shocks: [] }).nextState;
  expect(next.iltr!.history.filter(row => row.month === 7).reduce((sum, row) => sum + row.allocated, 0)).toBe(600e6);
  expect(position(next, funding).balance).toBeCloseTo(800e6, 2);
  expect(position(next, gilts).encumbrance.encumberedAmount).toBeCloseTo(200e6 / .97 + 600e6 / (1 - Math.max(.03, state.market.giltRepoHaircut)), 2);
});
