# ILTR calibration

## Evidence

The Bank of England's [auction guide](https://www.bankofengland.co.uk/markets/using-the-iltr-guide-for-participants) describes the supply limits and pricing rules. The calibration uses the [Indexed Long-Term Repo OMOs by operation workbook](https://www.bankofengland.co.uk/-/media/boe/files/markets/sterling-monetary-framework/indexed-long-term-repo-omos-by-operation.xlsx) from the [Bank's results page](https://www.bankofengland.co.uk/markets/bank-of-england-market-operations-guide/results-and-usage-data). Source data © Governor and Company of the Bank of England. The derived scenarios and modelling choices are BankSim's.

The sample covers all 54 auctions from 18 November 2025, the first auction with a 3 bp Level A floor, to 8 December 2026 inclusive. Weekly bids ranged from £597m to £7,362m. In every auction, all bids were satisfied and A, B and C cleared at 3, 5 and 15 bp respectively. The observations identify demand volumes under normal conditions. They cannot identify individual reservation spreads or the slope of supply above £8bn.

## Fitting the demand distribution

The importer groups auctions into 18 equally weighted scenarios. For each group it takes the largest remaining week and the two weeks closest to it in Euclidean distance across A, B and C bid amounts, in £m. Averaging each group preserves the overall means to rounding and keeps the three amounts together. This loses some variation, particularly for Level B. The simulator samples a scenario using a separate seeded stream, adjusts for market conditions and refinancing, then divides it among synthetic bidders.

The table compares weekly bid amounts in £m with 10,400 simulated auctions using seeds 1–20, 520 weeks per seed, the opening market held constant, no player bids and a 26-week refinancing lag. SD uses the population formula. This is an in-sample calibration diagnostic.

| Set | Historical mean | Simulated mean | Historical SD | Simulated SD |
| --- | ---: | ---: | ---: | ---: |
| A | 1,977.4 | 1,931.5 | 1,477.0 | 1,503.2 |
| B | 307.9 | 305.2 | 305.1 | 247.8 |
| C | 806.9 | 826.8 | 573.6 | 579.1 |
| Total | 3,092.2 | 3,063.5 | 1,643.9 | 1,653.7 |

All 10,400 simulated auctions cleared at the floors with full allocation. The game assumes a 20% response to deviations in refinancing volumes, heterogeneous willingness to pay and stress sensitivity to wholesale spreads and repo haircuts. For competitive auctions, the aggregate curve interpolates from £8bn at zero premium through £15bn at 5 bp and £25bn at 15 bp to £35bn at 35 bp. Additional premiums apply to B plus C above £4bn and C above £3.2bn. These curves are scenario assumptions. The Bank publishes a ceiling on volume, so market clearing prices can rise further at the cap.

## Reproduce

Run the simulation diagnostic from the repository root with `node --import tsx scripts/calibrate-iltr.ts`. To rebuild the input scenarios, download the workbook linked above and run `python scripts/import-iltr.py path/to/workbook.xlsx` with Python 3 and openpyxl. The importer checks the dates, spreads and allocations before writing `src/config/iltrSample.ts`. No workbook or Python dependency is required for gameplay.

The source workbook is updated over time. The 14 December 2026 download had SHA-256 `a04b4d19efa0cfecc9465efc857e4c2509f69321bab8c5f9bd0cfcb076df3c61`. A future sample with rationing or elevated clearing spreads will require revisiting the fit before extending the date range.

## Player and balance sheet integration

The Treasury ticket defaults to a 10 bp limit. Each tranche is incremental. Unfilled amounts can be offered again within the turn, subject to whole £1m lots. The engine records up to 104 weekly results. The player can use the Level A collateral pool named by the catalogue funding capability. The other collateral sets compete in the same auction through peer bids.

Each turn covers Thursday settlements after the opening date through the closing date. A Tuesday auction before the turn opens is available only to peers. This simplification can leave fewer bidding opportunities across a month boundary. Holidays are omitted and weekend maturities roll to Monday. Refinance schedules bids ahead of maturities where capacity permits. Cash is required to bridge any maturity before a new settlement. Only simultaneous repayment and settlement can use the same capacity at once.

The engine books a dated bucket for each successful weekly award on the existing secured liability. The matching pledge retains its own haircut. Bank Rate resets each simulation turn. The award spread is fixed and interest uses actual days over 365. Other cash flows retain monthly timing. The existing product rules consume these positions for capital, leverage, LCR, NSFR and interest rate risk. The 30-day collateral unwind and the six-month stable funding boundary use dates. Older undated buckets continue to use monthly maturities.

## Ten-year growth playtest

Run `node --import tsx scripts/iltr-growth.ts` to reproduce the growth strategy with seed 123456789, starting 14 December 2026. The bank bids each month from turn 116 to 120 using even execution. Orders then stop. Requested totals count monthly targets once, including replacement orders placed in later months.

| Bid limit | Requested | Awarded | Weighted spread | Assets at month 120 | Failure month |
| --- | ---: | ---: | ---: | ---: | ---: |
| 3 bp | £187.139bn | £30.026bn | 3.00 bp | £87.40bn | 123 |
| 10 bp | £125.874bn | £118.519bn | 9.17 bp | £176.20bn | 124 |
| 50 bp | £125.582bn | £125.582bn | 10.71 bp | £183.31bn | 124 |

With the prior funding changes and a guaranteed 3 bp drawing, the same strategy reached £183.29bn. A high enough bid still permits comparable expansion on this seed. These are gameplay stress tests, with no claim that real banks would follow this strategy.
