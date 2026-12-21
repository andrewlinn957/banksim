import { iltrSample, meanIltrSample } from '../config/iltrSample';
import type { MarketState } from '../domain/market';
import { createRng } from './ukMarketModel';

export type IltrSet = 'A' | 'B' | 'C';
export type IltrTotals = Record<IltrSet, number>;
export interface IltrBid {
  amount: number; // pounds
  spreadBps: number;
  set?: IltrSet;
}

const sets = ['A', 'B', 'C'] as const;
const floors: IltrTotals = { A: 3, B: 5, C: 15 };
const lot = 100_000; // marginal allocations round down to £0.1m
const billion = 1e9 / lot;

// Cumulative supply in lots for each whole bp of additional premium. Only
// the minima, initial quantities and aggregate cap are published parameters.
// The intermediate slopes model the response beyond observed normal demand.
function supply(knots: [number, number][]) {
  const capacities: number[] = [];
  for (const [premium, bn] of knots) {
    const start = capacities.length - 1;
    const from = capacities[start] ?? 0;
    for (let bp = start + 1; bp <= premium; bp++) {
      capacities.push(Math.floor(from + (bn * billion - from) * (bp - start) / (premium - start)));
    }
  }
  return capacities;
}

const curves = {
  A: supply([[0, 8], [1, 10], [5, 15], [10, 20], [15, 25], [23, 30], [35, 35]]),
  B: supply([[0, 4], [31, 35]]),
  C: supply([[0, 3.2], [32, 35]]),
};

interface Block { lots: number; price: number; nested: boolean }

// Build a demand curve from C outwards. Each group offers its parent only
// what it can pay *after* meeting its own collateral scarcity premium.
// Quantities are integer lots, so no search over floating point prices.
function netDemand(book: Block[], capacity: number[]) {
  const blocks: Block[] = [];
  let filled = 0;
  let premium = 0;
  for (const bid of book) {
    let remaining = bid.lots;
    while (remaining > 0) {
      if (premium >= capacity.length || premium > bid.price) return blocks;
      const lots = Math.min(remaining, capacity[premium] - filled);
      blocks.push({ lots, price: bid.price - premium, nested: true });
      remaining -= lots;
      filled += lots;
      if (filled === capacity[premium]) premium++;
    }
  }
  return blocks;
}

export function clearIltrAuction(bids: readonly IltrBid[]) {
  const books: Record<IltrSet, Block[]> = { A: [], B: [], C: [] };
  for (const bid of bids) {
    const set = bid.set ?? 'A';
    const price = bid.spreadBps - floors[set];
    const lots = Math.floor(bid.amount / lot);
    if (Number.isSafeInteger(lots) && lots > 0 && Number.isInteger(price) && price >= 0) {
      books[set].push({ lots, price, nested: false });
    }
  }
  let eligible: Block[] = [];
  for (const set of ['C', 'B', 'A'] as const) {
    const book = books[set];
    book.push(...eligible);
    // At equal premiums, preserve the less liquid set's reserved capacity.
    book.sort((a, b) => b.price - a.price || Number(b.nested) - Number(a.nested));
    eligible = netDemand(book, curves[set]);
  }

  // Walk back down, sharing out each group's award. The price must cover
  // marginal supply cost and clear the first unsuccessful bid, even at cap.
  let award = eligible.reduce((total, block) => total + block.lots, 0);
  let premium = 0;
  const spreads = { ...floors };
  const marginal = { A: 1, B: 1, C: 1 };
  const totals = { A: 0, B: 0, C: 0 };
  for (const set of sets) {
    premium += curves[set].findIndex(cap => cap >= award);
    let nested = 0, direct = 0;
    for (const block of books[set]) {
      const taken = Math.min(award, block.lots);
      if (block.nested) nested += taken;
      else direct += taken;
      award -= taken;
      if (taken < block.lots) {
        premium = Math.max(premium, block.price);
        break;
      }
    }
    spreads[set] += premium;

    // Restore equal treatment to all bids tied at this set's clearing spread.
    let atPrice = 0;
    for (const block of books[set]) {
      if (block.nested) continue;
      if (block.price > premium) direct -= block.lots;
      else if (block.price === premium) atPrice += block.lots;
    }
    if (atPrice > 0) marginal[set] = direct / atPrice;
    award = nested;
  }
  const allocations = bids.map(({ amount, spreadBps, set = 'A' }) => {
    const lots = Math.floor(amount / lot);
    if (!Number.isSafeInteger(lots) || lots <= 0 || !Number.isInteger(spreadBps) || spreadBps < spreads[set]) return 0;
    const filled = spreadBps > spreads[set] ? lots : Math.floor(lots * marginal[set] + 1e-9);
    totals[set] += filled * lot;
    return filled * lot;
  });
  return { allocations, spreads, totals, marginal };
}

// Sample joint demand scenarios fitted to historical weeks. Persistent
// counterparties divide the volume into bids at heterogeneous reservation
// spreads. Their private valuations are assumptions, not observable results.
export function competitorBids(seed: number, week: number, market: MarketState, maturing?: IltrTotals): IltrBid[] {
  const firms = createRng(seed ^ 0x58c3ed5b);
  const weekly = createRng(seed ^ Math.imul(week + 1, 0x9e3779b9));
  const sample = iltrSample[Math.floor(weekly.uniform() * iltrSample.length)];
  const stress = Math.max(-0.5, Math.min(5,
    (market.wholesaleFundingSpread - 0.012) * 80 + (market.giltRepoHaircut - 0.02) * 20));
  const bids: IltrBid[] = [];
  sets.forEach((set, i) => {
    const due = maturing ? maturing[set] / 1e6 : meanIltrSample[i];
    const demand = Math.round(Math.max(0, sample[i] + 0.2 * (due - meanIltrSample[i])) * (1 + stress));
    const count = [40, 15, 25][i];
    let weight = 0;
    const participants = Array.from({ length: count }, () => {
      const size = firms.uniform();
      weight += size * size * (0.2 + weekly.uniform());
      const value = (0.5 + firms.uniform()) * weekly.uniform() * [9, 14, 25][i];
      return { weight, spreadBps: floors[set] + Math.max(0, Math.round(value + stress * 8)) };
    });
    let assigned = 0;
    for (const participant of participants) {
      const cumulative = Math.round(demand * participant.weight / weight);
      if (cumulative > assigned) bids.push({ set, amount: (cumulative - assigned) * 1e6, spreadBps: participant.spreadBps });
      assigned = cumulative;
    }
  });
  return bids;
}
