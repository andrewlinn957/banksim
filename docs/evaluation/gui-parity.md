# BankSim GUI parity inventory

Audit basis: `main` revision `2e51380cd11e0f95a4d5143d42dfcb08cbca6729` merged into the evaluation branch at `74cf7872d8f39f63549026f8a6a675df9388d51f` on 10 November 2026, then reviewed against the shared session and presentation changes on the evaluation branch. No repository-local `AGENTS.md` was present. The supplied implementation brief governs this work.

This inventory covers gameplay options and information reachable in the current React game. `src/domain/actions.ts` is an engine action union, not the player interface: servicing, accounting, borrower-loan and cohort operations without GUI controls are not player powers. The machine-readable inventory in [`gui-parity.json`](./gui-parity.json) is checked against the control and report registries.

Both interfaces use shared application controls, validation, transaction drafts, session close, scenario triggers, report builders, help and player export. The API returns curated presentation results; routes do not call `engine.step` directly. The next-close forecast calculation remains internal and is not rendered or exposed to player/Eval clients.

## Player controls

The table below is generated from the machine-readable inventory. That inventory records exact IDs, GUI locations, fields, units, choices, limits, current/default value sources, validation, availability and operation. API rate values are annual rate ratios from 0 to 1. GUI parsing also accepts percent, pct, basis-point and formatted money strings.

| Stable ID | GUI location | Fields and constraints | Lifecycle | Agent operation |
|---|---|---|---|---|
| `policy.deposit.retail_current` | Deposits / Retail current accounts | annual rate, ratio from 0 to 1; 0–1 | Standing policy; persists | `update_decisions` |
| `policy.deposit.term_rate` | Deposits / Fixed-term savings | annual rate, ratio from 0 to 1; 0–1 | Standing policy; persists | `update_decisions` |
| `policy.deposit.term_tenor` | Deposits / Fixed-term savings / Term | months; choices: 12, 24, 36 | Standing policy; persists | `update_decisions` |
| `policy.deposit.corporate_rate` | Deposits / Business deposits | annual rate, ratio from 0 to 1; 0–1 | Standing policy; persists | `update_decisions` |
| `policy.loan.mortgage_rate` | Lending / Mortgages / New rate | annual rate, ratio from 0 to 1; 0–1 | Standing policy; persists | `update_decisions` |
| `policy.loan.mortgage_selectivity` | Lending / Mortgages / New lending selectivity | ratio; 0–1; slider step 0.05; typed intermediate values allowed | Standing policy; persists | `update_decisions` |
| `policy.loan.mortgage_ltv` | Lending / Mortgages / Maximum LTV | ratio; choices: 0.6, 0.75, 0.85, 0.9, 0.95 | Standing policy; persists | `update_decisions` |
| `policy.loan.mortgage_fixed_period` | Lending / Mortgages / Initial fixed period | months; choices: 24, 36, 60 | Standing policy; persists | `update_decisions` |
| `policy.loan.consumer_rate` | Lending / Personal credit / New rate | annual rate, ratio from 0 to 1; 0–1 | Standing policy; persists | `update_decisions` |
| `policy.loan.consumer_selectivity` | Lending / Personal credit / New lending selectivity | ratio; 0–1; slider step 0.05; typed intermediate values allowed | Standing policy; persists | `update_decisions` |
| `policy.loan.corporate_rate` | Lending / SME and business / New rate | annual rate, ratio from 0 to 1; 0–1 | Standing policy; persists | `update_decisions` |
| `policy.loan.corporate_selectivity` | Lending / SME and business / New lending selectivity | ratio; 0–1; slider step 0.05; typed intermediate values allowed | Standing policy; persists | `update_decisions` |
| `policy.capital.dividend_payout` | Finance & Capital / Share of profit paid out | ratio from 0 to 1; 0–1 | Standing policy; persists | `update_decisions` |
| `policy.capital.risk_appetite` | Finance & Capital / Board risk appetite; Risk & Regulatory | ratios and GBP EVE limit | Standing policy; persists | `set_risk_appetite` |
| `transaction.capital_markets` | Finance & Capital / Raise capital; Treasury & Funding / Wholesale funding markets | GBP, discount ratio, spread basis points, tenor months; Capital: cet1, at1, tier2; Treasury: senior | Editable form draft; explicit queue submission clears the draft; queued item executes at close; cancel removes queued item | `update_decisions, queue_transaction, cancel_transaction` |
| `transaction.gilt` | Treasury & Funding / Gilt transaction | GBP and tenor years; giltTradeDirection: buy, sell; giltDurationYears: 2, 5, 10 | Editable form draft; explicit queue submission clears the draft; queued item executes at close; cancel removes queued item | `update_decisions, queue_transaction, cancel_transaction` |
| `transaction.boe_funding` | Treasury & Funding / Central-bank funding | STR in GBP or ILTR in £1m increments with whole bp limits | Bid for up to three tranches. Queueing reserves capacity for the total. Results and maturities appear in `report.department.treasury.iltr` | `update_decisions, queue_transaction, cancel_transaction` |
| `transaction.hedge` | Treasury & Funding / Interest-rate hedging | GBP notional and months; 0–…; hedgeDirection: payFixedReceiveFloat, receiveFixedPayFloat; hedgeMaturityMonths: 12, 24, 60 | Editable form draft; explicit queue submission clears the draft; queued item executes at close; cancel removes queued item | `update_decisions, queue_transaction, cancel_transaction` |
| `time.advance` | Time console / month, quarter, year, continuous, pause | months per command; 1 to configured maximum (default 12); choices: month, quarter, year, continuous | Player setting / bounded time command | `advance_time, set_safety_pause` |
| `mode.scenario` | Scenarios / select and start | null = sandbox; `supervisory-review`, `wholesale-funding-reliance`, `corporate-credit-boom` | Assigned before the player starts | `admin_create_run` |
| `mode.three_year_plan` | Settings / three-year plan mode | false (default) or true; sandbox only | Assigned before the player starts | `admin_create_run` |

### Shared validation and lifecycle rules

- `update_decisions` accepts only registered standing-policy IDs. Transactions use typed `queue_transaction` requests; raw form field names and raw engine actions are rejected. `policy.deposit.corporate_rate` applies one offer to both corporate operating and non-operating deposits, matching the GUI grouping.
- The GUI underwriting sliders use a 0.05 range step, while adjacent number inputs accept intermediate values in 0–1. The API accepts the same intermediate values. The step is presentation guidance, not a validation increment.
- One queued item of each transaction kind is allowed at a time. `update_decisions` edits the GUI-shaped form draft; queue submission validates the draft, creates a queued item and clears that form. A valid monthly close executes queued items; closing clears remaining one-off form drafts/queue entries and pending risk appetite while standing policies persist. Cancellation removes only the selected queued item. Since its submitted form was cleared at queue time, the player must re-enter fields to submit it again.
- Capital/debt eligibility and tenor come from the current capital-market catalogue. Capital area permits CET1, AT1 and Tier 2; Treasury permits senior debt. Gilt sales are bounded by unencumbered gilts. BoE drawings are bounded by GUI collateral/funding headroom. The shared GUI action builder sets hedge fixed rate from the current market rate; the API does not accept a hidden fixed-rate field.
- Treasury ticket limits are extracted to `src/presentation/treasuryLimits.ts` and used by both interfaces. The existing GUI passes `baseConfig` for haircut/headroom even in scenarios; the API mirrors that behaviour. This is recorded as existing GUI behaviour and a possible game bug, not corrected only for the API.
- Risk-appetite targets are validated against current prudential floors, queued for the next close and then persist. `targets: null` restores automatic targets. The controls response supplies current targets, floors and ceilings.
- Monthly closes are the only simulation transitions. `advance_time` accepts a finite month count (API maximum 12 by default, configurable lower). The controls response gives months to the next quarter/year boundary. Horizon, bank failure and safety pause stop advancement. A remote client can pause between closes; browser-tab visibility pause has no remote equivalent. Invalid commands do not close a month.

### ILTR auction instructions

In `update_decisions`, set `drafts.boeFunding` to a monthly instruction such as the following.

```json
{"facility":"ILTR","strategy":"even","amountGbp":50000000,"spreadBps":20,"amountGbp2":30000000,"spreadBps2":10,"amountGbp3":20000000,"spreadBps3":5}
```

Submit with `queue_transaction` and kind `boeFunding`. Each additional amount increases the target. The example requests £100m in total. Each maximum spread over Bank Rate is an integer between 3 and 1000 bp. Defaults are 10, 6 and 3 bp. Leave additional amounts empty to skip them. Scheduling options are `even` (default), `frontLoaded` and `refinance`. The Treasury report returns the weekly results, allocation weighted spread and maturity schedule under `data.iltr`. An accepted ticket can receive a partial allocation or none.

## Player information surfaces

Every report registered in `src/presentation/reportRegistry.ts` has a shared builder consumed by the GUI and API. `GET /reports` discovers the reports, availability and report-specific query schemas; `GET /reports/{reportId}` returns the builder output with the current revision. Query schemas provide only the bounded pagination and history/portfolio choices exposed by that report.

| Stable ID | GUI location | Availability | API operation | Shared-source notes |
|---|---|---|---|---|
| `report.overview` | Bank / Boardroom | always | `GET /api/v1/runs/{runId}/reports/{reportId}` | Use the shared presentation builder; preserve GUI labels, units, history and displayed precision.; source: src/presentation/reports/overview.ts |
| `report.department.customers` | Deposits management | always | `GET /api/v1/runs/{runId}/reports/{reportId}` | Use the shared presentation builder; preserve GUI labels, units, history and displayed precision.; source: src/game/departments.ts, src/presentation/playerPreviews.ts |
| `report.department.lending` | Lending management | always | `GET /api/v1/runs/{runId}/reports/{reportId}` | Use the shared presentation builder; preserve GUI labels, units, history and displayed precision.; source: src/game/departments.ts, src/presentation/playerPreviews.ts |
| `report.department.treasury` | Treasury & Funding management | always | `GET /api/v1/runs/{runId}/reports/{reportId}` | Use the shared presentation builder; preserve GUI labels, units, history and displayed precision.; source: src/game/departments.ts, src/presentation/quotes.ts, src/presentation/playerPreviews.ts |
| `report.department.capital` | Finance & Capital management | always | `GET /api/v1/runs/{runId}/reports/{reportId}` | Use the shared presentation builder; preserve GUI labels, units, history and displayed precision.; source: src/game/departments.ts, src/presentation/quotes.ts, src/presentation/playerPreviews.ts |
| `report.dashboard.risk` | Risk & Regulatory / Risk overview | always | `GET /api/v1/runs/{runId}/reports/{reportId}` | Use the shared presentation builder; preserve GUI labels, units, history and displayed precision.; source: src/presentation/reports/risk.ts |
| `report.regulatory.capital` | Risk & Regulatory / Capital | always | `GET /api/v1/runs/{runId}/reports/{reportId}` | Use the shared presentation builder; preserve GUI labels, units, history and displayed precision.; source: src/presentation/reports/capital.ts, src/presentation/reports/regulatory.ts |
| `report.regulatory.rwa` | Risk & Regulatory / RWA | always | `GET /api/v1/runs/{runId}/reports/{reportId}` | Use the shared presentation builder; preserve GUI labels, units, history and displayed precision.; source: src/presentation/reports/rwa.ts |
| `report.regulatory.leverage` | Risk & Regulatory / Leverage | always | `GET /api/v1/runs/{runId}/reports/{reportId}` | Use the shared presentation builder; preserve GUI labels, units, history and displayed precision.; source: src/presentation/reports/leverage.ts |
| `report.regulatory.lcr` | Risk & Regulatory / LCR | always | `GET /api/v1/runs/{runId}/reports/{reportId}` | Use the shared presentation builder; preserve GUI labels, units, history and displayed precision.; source: src/presentation/reports/lcr.ts |
| `report.regulatory.nsfr` | Risk & Regulatory / NSFR | always | `GET /api/v1/runs/{runId}/reports/{reportId}` | Use the shared presentation builder; preserve GUI labels, units, history and displayed precision.; source: src/presentation/reports/nsfr.ts |
| `report.capital_history` | Risk & Regulatory / Capital history | history | `GET /api/v1/runs/{runId}/reports/{reportId}` | Use the shared presentation builder; preserve GUI labels, units, history and displayed precision.; query: unit, selected, years; source: src/presentation/reports/capitalHistory.ts |
| `report.performance` | Performance | history | `GET /api/v1/runs/{runId}/reports/{reportId}` | Use the shared presentation builder; preserve GUI labels, units, history and displayed precision.; query: periodMonths; source: src/presentation/reports/performance.ts |
| `report.accounts` | Accounts | always | `GET /api/v1/runs/{runId}/reports/{reportId}` | Use the shared presentation builder; preserve GUI labels, units, history and displayed precision.; source: src/presentation/reports/accounts.ts |
| `report.share_price` | Share Price | history | `GET /api/v1/runs/{runId}/reports/{reportId}` | Use the shared presentation builder; preserve GUI labels, units, history and displayed precision.; source: src/presentation/reports/sharePrice.ts |
| `report.loans` | Lending / Loan portfolio | always | `GET /api/v1/runs/{runId}/reports/{reportId}` | All displayed cohort/product details are returned; GUI sorting/filtering changes visible row selection only.; query: portfolio; source: src/presentation/reports/loans.ts |
| `report.credit_losses` | Lending / Credit losses | history | `GET /api/v1/runs/{runId}/reports/{reportId}` | Use the shared presentation builder; preserve GUI labels, units, history and displayed precision.; source: src/presentation/reports/creditLosses.ts |
| `report.costs` | Finance & Capital / Costs | always | `GET /api/v1/runs/{runId}/reports/{reportId}` | Use the shared presentation builder; preserve GUI labels, units, history and displayed precision.; source: src/presentation/reports/costs.ts |
| `report.events` | Settings / Event log | active-run | `GET /api/v1/runs/{runId}/reports/{reportId}` | Use the shared presentation builder; preserve GUI labels, units, history and displayed precision.; query: offset, limit; source: src/components/EventLog.tsx, src/application/playerSession.ts |
| `report.reconciliations` | Settings / Reconciliations | always | `GET /api/v1/runs/{runId}/reports/{reportId}` | Use the shared presentation builder; preserve GUI labels, units, history and displayed precision.; source: src/presentation/reports/reconciliations.ts |
| `report.scenario` | Scenarios | scenario | `GET /api/v1/runs/{runId}/reports/{reportId}` | Use the shared presentation builder; preserve GUI labels, units, history and displayed precision.; source: src/presentation/reports/scenario.ts, src/game/scenarioBriefing.ts, src/game/scenarioDebrief.ts |
| `report.three_year_plan` | Boardroom / Three-Year Plan | three-year-plan | `GET /api/v1/runs/{runId}/reports/{reportId}` | Conditional shared display builder returns the Boardroom's score, Board Confidence, targets, milestone, progress, review and drivers at rendered precision; unavailable unless mode was assigned.; source: src/presentation/reports/threeYearPlan.ts, src/components/ThreeYearPlanPanel.tsx |
| `report.help` | Help | always | `GET /api/v1/runs/{runId}/reports/{reportId}` | Use the shared presentation builder; preserve GUI labels, units, history and displayed precision.; source: src/presentation/help.ts |
| `report.player_export` | Masthead / Export run | active-run | `GET /api/v1/runs/{runId}/export` | Use the shared presentation builder; preserve GUI labels, units, history and displayed precision.; source: src/application/playerExport.ts |
| `report.past_games` | Past games | history | `GET /api/v1/runs/{runId}/reports/{reportId}` | Use the shared presentation builder; preserve GUI labels, units, history and displayed precision.; query: offset, limit; source: src/ui/useRunSession.ts |
| `report.quote` | Finance & Capital / Treasury ticket | valid-draft | `GET /api/v1/runs/{runId}/reports/{reportId}` | Use the shared presentation builder; preserve GUI labels, units, history and displayed precision.; source: src/presentation/quotes.ts |
| `report.validation` | Management controls | always | `GET /api/v1/runs/{runId}/reports/{reportId}` | Use the shared presentation builder; preserve GUI labels, units, history and displayed precision.; source: src/application/playerControls.ts |

### Information parity decisions

- Dashboards, statement tables, history series, hover values, units, labels and precision use the same presentation builders as React. Graphs are represented as labelled series and annotations. The registry test verifies every registered report has a builder; rendered component tests confirm representative GUI screens consume shared builders. These checks cannot discover future screens that have not been registered.
- `report.regulatory.capital` returns the Capital Dashboard's formatted cards, position, requirement composition, axis labels, legends and hover titles together with the shared Pillar 2A and capital-buffer assessment displays. It excludes raw numeric geometry helpers that React uses only to position graphics. The rendered dashboard and API report are compared in `capitalReportParity.test.tsx`.
- `report.three_year_plan` returns exactly the Boardroom panel's displayed Board Confidence, mandate score, milestone, progress or final result, FY1/FY2/FY3 targets, and latest formal review/drivers. The React panel consumes the same display builder, tested for opening, review and completed states.
- `report.validation` is always discoverable and reports the current draft parse state. Rejected mutations return structured player-safe issues and make no partial session change. `report.quote` is available only when a valid capital-markets draft selects an instrument.
- `report.loans` returns the GUI-visible portfolio categories and supports portfolio selection. Sorting/filtering changes visible rows; the API returns complete data rather than separate sort/filter query operations.
- `report.past_games` returns only the assigned run's decision timeline and summary snapshots. It cannot list other runs or restore/rewind state. Browser-local Past games may include attempts from that browser profile.
- `GET /export` reuses the GUI player extract builder. The shared export excludes seed/RNG fields, future scheduled shocks and non-displayed IFRS 9/share-price configuration snapshots. Hidden-marker checks cover player routes. Historical shocks, intentional briefings, forecasts and player-visible diagnostics remain available. The administrator audit bundle is separate and is not exposed to model tools.
- Theme, animation speed, chart-series selection, table sort/filter and browser visibility pause are presentation-only. Meaningful safety-pause and time-boundary behaviour remains represented; see `presentationOnlyExclusions` in the JSON inventory.

## Scenario, seed and privacy boundaries

- Run creation fixes scenario, mode, seed, engine release, start date and finite horizon before issuing a player token. Players cannot create/reset runs, change seeds/configuration, inject shocks or request counterfactual runs. A restart is a new run ID and logged attempt.
- The Pages build imports the public `src/config/scenarios.ts` catalogue. The server may extend it with owner-mounted private definitions; `GET /admin/v1/scenarios` is admin-only and omits shock schedules. Runs persist their selected definition and the manifest hashes it. The player receives only the shared GUI briefing and scenario progress projection; full definitions are in administrator audit data only. The private loader is excluded from the Vite graph.
- Full session state, configuration, seed/RNG state, other-run data and audit exports remain admin-side. Player routes are token-scoped to one run; identifiers alone grant no access.
- Simulation event IDs and timestamps derive from run ID, close step, logical event order and simulation date. Request timestamps remain operational audit metadata and are excluded from canonical state hashes.

The administrator supplies the required `engineVersion`, `scenarioId`, `seed` and `horizonMonths` through `POST /admin/v1/runs`. Scenario IDs are selected from the admin scenario list, which includes the public catalogue and any mounted private definitions. `startDate` is optional and the shared scenario factory supplies it when omitted. Three-year-plan mode defaults to off and is available only for a sandbox. The default client budgets are 1,000 model turns and 5,000 tool calls; these limits belong to the evaluation harness and do not change game rules. The full machine-readable setup schema is under `episodeAdministration` in `gui-parity.json`.

## Current acceptance evidence and unresolved work

The HTTP suite covers player/admin separation and run isolation, hidden-field rejection, grouped corporate deposits, transaction draft/queue/cancel/close, matching GUI/API opening and close hashes, concurrent revisions, idempotency, restart after a committed monthly checkpoint, replay hashes and build pinning. `src/application/playerParityInventory.test.ts` checks registry coverage and report builders. Rendered GUI tests compare control option lists, capital report precision and Three-Year Plan values with their shared report builders. The complete run and remaining gaps are recorded in [`implementation-status.md`](./implementation-status.md).

Remaining operational and presentation limits are listed in `knownUnresolved` in [`gui-parity.json`](./gui-parity.json): table sort/filter interactions do not have separate API operations, Past games is scoped to one assigned run, container/VPS checks remain undone, a real provider smoke test is unverified, and new UI surfaces still require parity review. The private-scenario loader config override schema is based on `baseConfig` and shipped scenario override examples; new optional config paths require a matching runtime validation-shape update. These limits do not replace the acceptance evidence or status in [`implementation-status.md`](./implementation-status.md).
