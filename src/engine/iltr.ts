import type { DrawBoeFundingAction } from '../domain/actions';
import type { BankState, ContractualMaturityBucket, IltrResult } from '../domain/bankState';
import type { SimulationConfig } from '../domain/config';
import { AssetProductType } from '../domain/enums';
import { boeHaircut, boeProduct, levelACollateral } from './boeCollateral';
import { debtFundingHeadroom } from './fundingHeadroom';
import { clearIltrAuction, competitorBids } from './iltrAuction';
import { createSimulationEvent as event, type SimulationEvent } from './simulationEvents';
import { advanceDateByMonths } from './simulationStatements';

const day = 86400000;
const iso = (date: Date) => date.toISOString().slice(0, 10);
const days = (from: string, to: string) => (Date.parse(to) - Date.parse(from)) / day;
const million = 1e6;
const rate = (state: BankState, spread: number) => Math.max(0, state.market.baseRate + spread / 10000);
const line = (state: BankState) => state.financial.balanceSheet.items.find(item => item.productType === boeProduct);
const drawings = (state: BankState) => state.fundingLadders[boeProduct] ?? [];

export function resetIltrRates(state: BankState) {
  const funding = line(state);
  if (!funding?.balance) return;
  let interest = 0;
  for (const loan of drawings(state)) {
    if (loan.facility === 'ILTR' && loan.spreadBps !== undefined) loan.rate = rate(state, loan.spreadBps);
    interest += loan.notional * loan.rate;
  }
  if (drawings(state).length) funding.interestRate = interest / funding.balance;
}

// Turns are settlement windows (open, close]. Tuesday auctions settle on
// Thursday. Weekends roll forward at maturity. There is no holiday calendar.
function schedule(start: string, close: string) {
  const first = Date.parse(start);
  const offset = (4 - new Date(first).getUTCDay() + 7) % 7 || 7;
  const dates: string[] = [];
  for (let t = first + offset * day; t <= Date.parse(close); t += 7 * day) dates.push(iso(new Date(t)));
  return dates;
}

function maturity(date: string, tenor: number) {
  const due = advanceDateByMonths(new Date(date), tenor);
  while ([0, 6].includes(due.getUTCDay())) due.setUTCDate(due.getUTCDate() + 1);
  return iso(due);
}

function peerMaturities(history: IltrResult[], date: string) {
  const previous = iso(new Date(Date.parse(date) - 7 * day));
  if (!history.length || history[0].maturityDate > date) return undefined;
  const totals = { A: 0, B: 0, C: 0 };
  for (const row of history) {
    if (row.maturityDate <= previous || row.maturityDate > date) continue;
    for (const set of ['A','B','C'] as const) totals[set] += row.peerAwards[set];
  }
  return totals;
}

export function runIltr(
  state: BankState, config: SimulationConfig, instruction: DrawBoeFundingAction | undefined,
  events: SimulationEvent[], book: (award: IltrResult) => void, pay: (amount: number) => number,
) {
  const start = iso(state.time.date);
  const close = iso(advanceDateByMonths(state.time.date, state.time.stepLengthMonths));
  const dates = schedule(start, close);
  const tenor = config.behaviour.boeFunding?.iltrTenorMonths ?? 6;
  const market = state.iltr ??= { seed: state.market.macroModel.rngSeed, history: [] as IltrResult[] };
  const gilts = state.financial.balanceSheet.items.find(item => item.productType === levelACollateral);
  const cash = state.financial.balanceSheet.items.find(item => item.productType === AssetProductType.CashReserves);
  const advance = 1 - boeHaircut(state, config);
  const order = instruction?.bids ?? (instruction ? [{ amount: instruction.amount, spreadBps: config.behaviour.boeFunding?.iltrSpreadBps ?? 3 }] : []);
  const valid = order.length <= 3 && order.every(bid => Number.isSafeInteger(bid.amount) && bid.amount > 0 &&
    bid.amount % million === 0 && Number.isInteger(bid.spreadBps) && bid.spreadBps >= 3 && bid.spreadBps <= 1000)
    && order.reduce((sum, bid) => sum + bid.amount, 0) === (instruction?.amount ?? 0);
  if (!valid) events.push(event('warning', 'Invalid ILTR bid ladder. Order rejected.'));
  const bids = valid ? order.map(b => ({ amount: b.amount, spreadBps: b.spreadBps, filled: 0 })).sort((a,b) => b.spreadBps - a.spreadBps) : [];
  const target = valid ? instruction?.amount ?? 0 : 0;
  const due = drawings(state).filter(b => b.maturityDate && b.maturityDate <= close).map(b => ({ ...b }));
  const dueTotal = due.reduce((sum, b) => sum + b.notional, 0);
  let filled = 0;
  let clipped = false;
  resetIltrRates(state);

  // The generic ledger accrues a full turn on closing principal. Correct
  // both legs for time outstanding, including positions paid during the turn.
  const timing = { reserveIncome: 0, fundingExpense: 0 };
  const period = state.time.stepLengthMonths / 12;
  const adjust = (amount: number, annualRate: number, years: number) => {
    timing.reserveIncome += amount * (cash?.interestRate ?? 0) * years;
    timing.fundingExpense += amount * annualRate * years;
  };
  for (const loan of drawings(state)) {
    if (!loan.maturityDate) continue;
    const until = loan.maturityDate < close ? loan.maturityDate : close;
    adjust(loan.notional, loan.rate, Math.max(0, days(start, until)) / 365 - period);
  }
  const attempted = new Set<ContractualMaturityBucket>();
  function repay(until: string) {
    for (const loan of drawings(state)) {
      if (!loan.maturityDate || loan.maturityDate > until || !loan.notional) continue;
      if (attempted.has(loan)) continue;
      attempted.add(loan);
      const paid = pay(loan.notional);
      adjust(paid, loan.rate, period);
      const released = loan.pledgedGilts! * (paid / loan.notional);
      loan.pledgedGilts! -= released;
      loan.notional -= paid;
      const funding = line(state)!;
      funding.balance = Math.max(0, funding.balance - paid);
      if (gilts) {
        const remaining = gilts.encumbrance.encumberedAmount - released;
        if (remaining < 1e-6) gilts.encumbrance = { encumberedAmount: 0 };
        else gilts.encumbrance.encumberedAmount = remaining;
      }
      events.push(event('info', 'ILTR matured £' + (paid / million).toFixed(2) + 'm', ['funding']));
    }
    if (state.fundingLadders[boeProduct]) state.fundingLadders[boeProduct] = drawings(state).filter(b => b.notional > 0);
  }

  // Do not let a new order enter a Tuesday auction which has already
  // happened. Peer settlements still feed the weekly market history.
  const firstBid = dates.findIndex(date => days(start, date) >= 2);
  for (const [index, date] of dates.entries()) {
    const auction = Date.parse(date) - 2 * day;
    repay(iso(new Date(Date.parse(date) - day)));
    const peers = competitorBids(market.seed, Math.floor(Date.parse(date) / (7 * day)), state.market, peerMaturities(market.history, date));
    const next = dates[index + 1];
    const refinance = instruction?.strategy === 'refinance' && dueTotal > 0;
    // Prefund before the next maturity, retry any unfilled volume and
    // spread any additional growth across all the auctions in this turn.
    const dueSoon = due.reduce((sum, b) => sum + (!next || b.maturityDate! < next ? b.notional : 0), 0);
    const fraction = (index + 1 - firstBid) / (dates.length - firstBid);
    const cumulative = instruction?.strategy === 'frontLoaded' ? target : refinance
      ? Math.min(target, dueSoon) + fraction * Math.max(0, target - dueTotal) : fraction * target;
    const share = target ? cumulative / target : 0;
    let capacity = 0;
    if (firstBid >= 0 && index >= firstBid && target > filled && gilts && cash && !state.status.hasFailed) {
      // Same-day maturities settle net. Earlier loans must already have been paid.
      const sameDay = drawings(state).filter(b => b.maturityDate === date);
      const released = sameDay.reduce((sum, b) => sum + b.pledgedGilts!, 0);
      const repaid = sameDay.reduce((sum, b) => sum + b.notional, 0);
      const collateral = Math.max(0, gilts.balance - gilts.encumbrance.encumberedAmount + released) * advance;
      const headroom = debtFundingHeadroom(state, config) + repaid;
      capacity = Math.floor((Math.min(collateral, headroom) + 1e-6) / million) * million;
      if (!clipped && target - filled > capacity && !dueTotal) {
        events.push(event('warning', 'ILTR drawing clipped by ' + (collateral < headroom ? 'eligible gilt collateral' : 'internal leverage headroom'), ['funding']));
        clipped = true;
      }
    }
    const orders = bids.map(bid => {
      const wanted = Math.ceil(bid.amount * share / million - 1e-10) * million - bid.filled;
      const amount = Math.min(capacity, Math.max(0, Math.floor(wanted / million) * million));
      capacity -= amount;
      return { amount, spreadBps: bid.spreadBps };
    });
    const result = clearIltrAuction([...orders, ...peers]);
    let allocated = 0;
    bids.forEach((bid, i) => {
      bid.filled += result.allocations[i];
      allocated += result.allocations[i];
    });
    filled += allocated;
    const { A, B, C } = result.totals;
    const row: IltrResult = {
      month: state.time.step + 1, monthTarget: target, auctionDate: iso(new Date(auction)),
      settlementDate: date, maturityDate: maturity(date, tenor),
      requested: orders.reduce((sum, bid) => sum + bid.amount, 0), allocated,
      spreadBps: result.spreads.A, marginal: result.marginal.A, total: A + B + C,
      peerAwards: { A: A - allocated, B, C },
    };
    market.history.push(row);
    if (allocated) {
      book(row);
      const until = row.maturityDate < close ? row.maturityDate : close;
      adjust(allocated, rate(state, row.spreadBps), days(date, until) / 365 - period);
    }
    repay(date);
  }
  repay(close);
  market.history = market.history.slice(-104);
  for (const loan of drawings(state)) {
    if (!loan.maturityDate) continue;
    loan.daysToMaturity = Math.max(0, days(close, loan.maturityDate));
    // A short February can move later simulation closes to the 28th.
    let cursor = new Date(close);
    let months = 0;
    while (cursor.getTime() < Date.parse(loan.maturityDate)) {
      cursor = advanceDateByMonths(cursor, 1);
      months++;
    }
    loan.monthsToMaturity = months;
  }
  resetIltrRates(state);
  if (target) events.push(event(filled < target ? 'warning' : 'info',
    'ILTR allocated £' + (filled / million).toFixed(1) + 'm of £' + (target / million).toFixed(1) + 'm requested.', ['funding']));
  return timing;
}
