// Compare the auction engine with published current-regime results. Run with node --import tsx.
import { initialState } from '../src/config/initialState';
import { clearIltrAuction, competitorBids, type IltrTotals } from '../src/engine/iltrAuction';

const weekly: number[][] = [];
let atFloor = 0;
let filled = 0;
for (let seed = 1; seed <= 20; seed++) {
  const awards: IltrTotals[] = [];
  for (let week = 0; week < 520; week++) {
    const bids = competitorBids(seed, week, initialState.market, awards[week - 26]);
    const { totals, spreads, allocations } = clearIltrAuction(bids);
    awards.push(totals);
    if (spreads.A === 3 && spreads.B === 5 && spreads.C === 15) atFloor++;
    if (allocations.every((amount, i) => amount === bids[i].amount)) filled++;
    const demand = { A: 0, B: 0, C: 0 };
    for (const bid of bids) demand[bid.set ?? 'A'] += bid.amount / 1e6;
    weekly.push([demand.A, demand.B, demand.C, demand.A + demand.B + demand.C]);
  }
}
console.table(['A', 'B', 'C', 'Total'].map((set, i) => {
  const mean = weekly.reduce((sum, row) => sum + row[i], 0) / weekly.length;
  const variance = weekly.reduce((sum, row) => sum + (row[i] - mean) ** 2, 0) / weekly.length;
  return { set, meanGBPmn: mean.toFixed(1), sdGBPmn: Math.sqrt(variance).toFixed(1) };
}));
console.log({ auctions: weekly.length, atFloor, filled });
