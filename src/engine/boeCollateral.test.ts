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

it('keeps a £500m ILTR covered across gilt redemptions until the sixth close', () => {
  const engine = createSimulationEngine();
  let state = start();
  for (let month = 1; month <= 6; month++) {
    state = engine.step({ state, config: baseConfig, actions: month === 1 ? [draw(500e6)] : [], shocks: [] }).nextState;
    const collateral = position(state, gilts).encumbrance;
    const debt = position(state, funding).balance;
    expect(debt).toBeCloseTo(month < 6 ? 500e6 : 0, 2);
    expect(collateral.encumberedAmount).toBeCloseTo(debt / .97, 2);
    expect(collateral.remainingMonths ?? 0).toBe(6 - month);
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
  expect(calculateCor011(second, baseConfig).c76.level1Collateral30dInflows).toBeCloseTo(200e6, 2);
  expect(prudentialLiquidityLines(second, baseConfig).find(i => i.productType === gilts)!.rsf).toBeCloseTo(150e6, 2);
  const third = engine.step({ state: second, config: baseConfig, actions: [], shocks: [] }).nextState;
  expect(position(third, gilts).encumbrance.encumberedAmount).toBeCloseTo(300e6, 2);
  expect(position(third, gilts).encumbrance.remainingMonths).toBe(6);
  expect(position(third, funding).balance).toBeCloseTo(240e6, 2);
});

it('repays the uncovered amount when a full draw leaves no replacement gilts', () => {
  const result = createSimulationEngine().step({
    state: start(), config: baseConfig, actions: [draw(1.164e9)], shocks: [],
  });
  const state = result.nextState;
  const book = position(state, gilts);
  expect(book.encumbrance.encumberedAmount).toBeCloseTo(book.balance, 2);
  expect(position(state, funding).balance).toBeCloseTo(book.balance * .97, 2);
  expect(state.fundingLadders[funding]![0].notional).toBeCloseTo(position(state, funding).balance, 2);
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
  expect(position(after, gilts).encumbrance.remainingMonths).toBe(4);
});
