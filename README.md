# BankSim

BankSim is a browser-based management game about running a small UK retail bank.

You manage the bank month by month. You set deposit prices, lending policy, capital policy and Treasury strategy. The model then updates customer behaviour, loan growth, funding, profit, credit losses, capital, liquidity and market conditions.

The aim is not simply to keep every regulatory ratio as high as possible. A good strategy must balance profitability, franchise growth, funding stability and resilience.

## Evaluate model players

Run `npm run eval:local` after installing dependencies to start a private game API and Eval Studio. The [evaluation quickstart](docs/evaluation/quickstart.md) covers setup, a free mock run, model comparisons and replay.

## The bank

The default bank has about £14 billion of assets. It is funded mainly by customer deposits.

Its main assets are:

- residential mortgages
- personal loans and revolving credit
- SME and business lending
- cash and Bank of England reserves
- UK gilts held for liquidity management

Its main funding sources are:

- retail current accounts
- fixed-term retail savings
- SME and business deposits
- long-term debt

The bank starts with CET1 and AT1 capital. You can issue new CET1 equity or Tier 2 capital during the game.

## What you control

### Customers

Set the rates offered on:

- retail current accounts
- fixed-term savings
- SME and business deposits

For fixed-term savings, you also choose a term of one, two or three years.

Each deposit and lending pricing card has an independent Rate / Spread toggle. Rate mode fixes the absolute annual offer; Spread mode holds a signed basis-point gap to the product's displayed market benchmark across monthly closes. Effective rates are capped at 0–100% without changing the chosen spread. Fixed-term savings use the one-year market benchmark. Existing contracts retain their contractual pricing rules.

For the evaluation API, use the existing pricing control IDs with numeric annual ratios for absolute rates or strings such as `spread:-50` and `spread:+125` for relative pricing. `get_controls` reports the mode, reference rate, spread, effective rate and cap status in `ratePricing`.

Deposit pricing affects balance growth, churn, interest expense, funding stability and confidence. Fixed-term deposits provide more stable funding, but they also create future maturity concentrations.

### Lending

Manage three lending businesses:

- mortgages
- personal credit
- SME and business lending

For each book, you set price and lending selectivity. Mortgage policy also lets you set the maximum LTV and the initial fixed-rate period for new lending.

Loan pricing affects demand and margin. Selectivity affects approvals and credit quality. Mortgage LTV and fixed periods affect loss severity and interest-rate risk.

### Treasury

Manage the liquid-asset and funding position by setting:

- explicit gilt purchases by maturity and proportional sales
- senior debt issuance through wholesale funding markets
- Bank of England secured funding through STR or ILTR
- interest-rate swaps

Treasury decisions affect liquidity, funding cost, collateral encumbrance, refinancing risk and interest-rate risk in the banking book.

### Capital

Set the share of profit paid to shareholders and, when needed, raise:

- CET1 equity
- AT1 capital
- Tier 2 capital

You can also set internal risk-appetite targets for CET1, leverage, LCR, NSFR and the IRRBB EVE loss limit.

Retained profit builds CET1. Dividends reduce CET1 and cash. Tier 2 improves total capital but does not improve CET1 or the leverage ratio.

## The monthly close

Standing policies remain in force until you change them. One-off transactions execute once and then leave the queue.

When you close a month, the simulation broadly does the following:

1. Apply queued actions and standing policies.
2. Update deposit flows and customer behaviour.
3. Update loan demand, approvals, commitments and drawdowns.
4. Process funding maturities and Treasury actions.
5. Calculate income, expenses, provisions and credit losses.
6. Update capital and liquidity measures.
7. Apply market and scenario changes.
8. Run compliance, accounting and cash checks.

This order matters. A decision can improve one measure and weaken another. For example, a higher savings rate can improve funding while reducing net interest income.

## Core mechanics

BankSim includes simplified models of:

- deposit growth, churn and franchise strength
- fixed-term deposit maturity ladders
- loan demand, approvals and adverse selection
- mortgage LTV and fixed-rate structure
- IFRS 9 staging and expected credit loss
- defaults, workouts and recoveries
- CET1, Tier 1, total capital and leverage
- LCR and NSFR
- HQLA and collateral encumbrance
- Bank of England secured funding
- funding confidence and maturity risk
- interest-rate risk in the banking book
- securities valuation and OCI
- dividend policy and capital issuance
- conduct risk
- macroeconomic and market scenarios
- share-price and shareholder-value signals

The model is deliberately inspectable. Important changes should be traceable through Accounts, Loans, Events, attribution views and Reconciliations.

## Help

The in-game **Help** tab is the player manual. Its shared topic registry also powers the evaluation API. Whenever a player control or mechanic changes, update the relevant Help topic in `src/content/mechanicsRegistry.ts` (or its specialist Help module) and maintain the control-to-topic mapping in `src/presentation/help.ts`. CI checks that every registered control points to an existing topic.

It explains the current controls and their consequences in plain English. It uses short sections, bullets and equations where an equation helps explain the mechanic. It does not duplicate live regulatory dashboards.

Examples include:

```text
Deposit price gap = your deposit rate - competitor deposit rate

LTV = mortgage amount / property value

LCR = HQLA / [Outflows - min(Inflows, 75% × Outflows)]

NSFR = ASF / RSF

CET1 ratio = adjusted CET1 / RWA

Leverage ratio = Tier 1 capital / leverage exposure
```

## Scenarios and failure

Sandbox mode lets you manage the bank without a fixed objective. Scenario mode can change the economic path, market conditions, customer behaviour and risk environment.

Scenarios can include changes in:

- Bank Rate and the gilt curve
- unemployment and GDP
- credit spreads
- loan demand and defaults
- deposit behaviour
- funding confidence
- liquidity pressure
- sector stress

The game can end after a capital-minimum breach or an actual cash failure. A liquidity-ratio breach does not automatically end the game, but it can reduce confidence and make later decisions harder.

These are gameplay rules. They are not a legal or supervisory determination that a real bank would fail or enter resolution.

## Technology

BankSim is built with:

- React
- TypeScript
- Vite
- Chart.js
- Vitest

The simulation runs entirely in the browser. The optional leaderboard and online save codes use separate services.

## Run locally

Requirements: Node.js 24.22.x (see `package.json`).

```bash
npm ci
npm run dev
```

For a production build:

```bash
npm run build
npm run preview
```

## Tests

Run the fast test suite:

```bash
npm run test:fast
```

Run the long-horizon regression suite:

```bash
npm run test:regression
```

Run type checking and a production build:

```bash
npm run typecheck
npm run build
```

GitHub Actions runs the fast tests, regression tests, type check and production build. Merges to `main` are deployed through GitHub Pages.

## Saved games

The browser automatically keeps one active game in IndexedDB, including policies, queued transactions, history and the scenario. Reloading restores it paused. The New game button in the main header replaces that save after confirmation. Save run for comparison and Export run remain separate analysis features.

Optional short online save codes require a separate public save service. See [public save service deployment](deploy/public-saves.md). The GitHub Pages build uses the repository Actions variable `BANKSIM_SAVE_API_URL`; without it online code generation/loading displays an unavailable message. Browser autosave requires no server. Never expose the evaluation API or its database for public saves.

## Optional leaderboard

The leaderboard is off by default. It runs separately from the browser game, online save codes and the evaluation API. To try it locally, install the project's Node.js version (see `package.json`) and run `npm ci`. Start the verifier in one terminal:

```bash
npm run leaderboard:build
BANKSIM_LEADERBOARD_DATABASE=./leaderboard.sqlite BANKSIM_LEADERBOARD_ORIGIN=http://127.0.0.1:5173 npm run leaderboard:start
```

In a second terminal, start the frontend with its local leaderboard proxy enabled:

```bash
BANKSIM_LEADERBOARD_DEV=1 VITE_BANKSIM_LEADERBOARD_API_URL=/api/leaderboard npm run dev -- --host 127.0.0.1 --port 5173 --strictPort
```

Open `http://127.0.0.1:5173`. Play at least one month, then choose **New game** to submit a finished run. Runs with a compatible journal of 1–120 months are eligible. The verifier replays the journal and calculates the scores itself. The ranking shows a generated alias, not your player key. Keep the key privately if you want to use the same alias again.

For a hosted build, set `VITE_BANKSIM_LEADERBOARD_API_URL` to a same-origin path such as `/api/leaderboard`. Forward requests under that prefix to the verifier, stripping the prefix so it receives `/v1/results`. Set `BANKSIM_LEADERBOARD_ORIGIN` to the exact public frontend origin, and `BANKSIM_LEADERBOARD_DATABASE` to a dedicated writable SQLite path. The verifier listens on loopback; use matching frontend and verifier versions. A static-only deployment can leave the variable unset. Don't commit the SQLite database or any player keys.

## Project structure

- `src/engine/` — monthly simulation, prudential metrics, loan lifecycle, funding, Treasury and accounting logic
- `src/config/` — starting bank, model parameters and scenarios
- `src/domain/` — core state and product types
- `src/components/` — React interface
- `src/content/` — Help and explanatory content
- `docs/` — design notes, model basis and supporting documentation

Useful entry points:

- `src/engine/simulation.ts` — monthly simulation step
- `src/engine/metrics.ts` — capital, leverage, liquidity and risk measures
- `src/engine/loanCohorts.ts` — loan lifecycle, IFRS 9 migration, defaults and workouts
- `src/config/baseConfig.ts` — model parameters
- `src/config/initialState.ts` — default bank
- `src/config/scenarios.ts` — scenario definitions

## Model scope

BankSim is a management game and learning tool. It is not a regulatory calculator, accounting system or forecasting model for a real bank.

The prudential and accounting mechanics are simplified representations designed to produce understandable management trade-offs. Where the game uses UK regulatory concepts, the implementation is intended to be directionally realistic rather than a substitute for the PRA Rulebook, UK CRR, supervisory guidance or professional advice.
