import { expect, it } from 'vitest';
import { initialState } from '../config/initialState';
import { clearIltrAuction, competitorBids, type IltrSet } from './iltrAuction';

const bid = (bn: number, spreadBps: number, set: IltrSet = 'A') => ({ amount: bn * 1e9, spreadBps, set });

it('protects less liquid bids at the minimum and cascades unused shares only towards A', () => {
  const a = bid(9, 3), b = bid(6, 5, 'B'), c = bid(6, 15, 'C');
  expect(clearIltrAuction([a, b, c]).totals).toEqual({ A: 4e9, B: 0.8e9, C: 3.2e9 });
  expect(clearIltrAuction([a, b]).allocations).toEqual([4e9, 4e9]);
  expect(clearIltrAuction([a]).allocations).toEqual([8e9]);
  expect(clearIltrAuction([b, c]).allocations).toEqual([0.8e9, 3.2e9]);
});

it('charges a uniform price, scales tied marginal bids and rejects bids below clearing', () => {
  const book = [bid(8, 20), bid(2, 4), bid(3, 4), bid(1, 3)];
  const result = clearIltrAuction(book);
  expect(result.spreads.A).toBe(4);
  expect(result.allocations).toEqual([8e9, 800e6, 1200e6, 0]);
  expect(clearIltrAuction(book.reverse()).allocations.reverse()).toEqual(result.allocations);
});

it('expands supply across sets and lets borrowers move each other’s prices', () => {
  const a = bid(8, 40);
  const c = bid(8, 60, 'C');
  const both = clearIltrAuction([a, c]);
  expect(both.allocations).toEqual([8e9, 8e9]);
  expect(both.spreads.A).toBeGreaterThan(clearIltrAuction([a]).spreads.A);
  expect(both.spreads.C).toBeGreaterThan(clearIltrAuction([c]).spreads.C);
  expect(both.spreads.C - both.spreads.A).toBeGreaterThan(15 - 3);
});

it('rations at the shared ceiling even if bidders offer more than the top supply premium', () => {
  const result = clearIltrAuction([bid(50, 100), bid(10, 200, 'C')]);
  expect(result.allocations).toEqual([25e9, 10e9]);
  expect(result.spreads.A).toBe(100);
});

it('replays peer bids and responds to refinancing and private market stress', () => {
  const { market } = initialState;
  const bids = competitorBids(123, 40, market);
  const total = (book: typeof bids) => book.reduce((sum, bid) => sum + bid.amount, 0);
  expect(competitorBids(123, 40, market)).toEqual(bids);
  expect(competitorBids(123, 41, market)).not.toEqual(bids);
  expect(total(competitorBids(123, 40, market, { A: 9e9, B: 1e9, C: 2e9 }))).toBeGreaterThan(total(bids));
  expect(total(competitorBids(123, 40, { ...market, wholesaleFundingSpread: 0.03 }))).toBeGreaterThan(total(bids));
});
