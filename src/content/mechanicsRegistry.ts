import { MechanicsDisplayContext } from './mechanicsContext';

export type MechanicCategory =
  | 'Start Here'
  | 'Customers'
  | 'Lending'
  | 'Treasury'
  | 'Capital'
  | 'Risk Measures'
  | 'Market & Reports';

export interface MechanicEntry {
  id: string;
  category: MechanicCategory;
  title: string;
  plainDescription: string;
  whyItMatters: string;
  driverSummary: string[];
  formula?: string;
  thresholds?: Array<{ label: string; value: string }>;
  relatedMetrics?: string[];
  relatedActions?: string[];
}

const metric = (name: string): string => name;
const action = (name: string): string => name;

export const buildMechanicsRegistry = (ctx: MechanicsDisplayContext): MechanicEntry[] => [
  {
    id: 'core-monthly-loop',
    category: 'Start Here',
    title: 'What happens when you close a month',
    plainDescription:
      'The game applies your queued actions and standing policies. It then updates customers, loans, funding, profit, losses, capital, liquidity, and the market.',
    whyItMatters:
      'One action can change more than one result. For example, a higher savings rate can improve deposit growth and reduce profit at the same time.',
    driverSummary: [
      'Standing policies stay in force until you change them.',
      'One-off transactions execute once and then clear from the queue.',
      'Scenario shocks can change conditions at the start of a close; competitors can react to your pricing during the month. The macro model also updates market conditions for the next month.',
      'The game checks capital, leverage, liquidity, cash, and concentration after each close.',
    ],
    relatedMetrics: [metric('Net income'), metric('CET1 ratio'), metric('LCR'), metric('NSFR')],
  },
  {
    id: 'actions-pricing-and-underwriting',
    category: 'Start Here',
    title: 'How to read a policy control',
    plainDescription:
      'Most controls change one of four things: price, volume, risk, or funding. A change can improve one result and weaken another result.',
    whyItMatters:
      'Do not judge a policy from one metric. Check profit, capital, liquidity, and future maturities together.',
    driverSummary: [
      'A higher deposit rate can attract funding. It also increases interest expense.',
      'A lower loan rate can increase demand. It also reduces margin.',
      'Looser underwriting can increase approvals. It also increases expected credit loss.',
      'More capital increases resilience. It can reduce return on equity or dilute shareholders.',
    ],
  },
  {
    id: 'autopilot-and-run-history',
    category: 'Start Here',
    title: 'Run controls and saved games',
    plainDescription:
      'You can run one month, to quarter end, to year end, or continuously. The game uses your standing policies for each new month.',
    whyItMatters:
      'A policy can look safe for one month and fail after several quarters. Use longer runs to test the full funding and credit cycle.',
    driverSummary: [
      'Safety pauses can stop a run when the bank needs attention.',
      'Browser autosave remembers the active game in this browser, including the current decisions, queued transactions and history. Returning to the game restores it paused. Clearing browser storage removes the local save.',
      'Settings → Generate save code saves an online snapshot, if the save service is configured. Keep the code private: anyone who has it can load the snapshot. Codes expire after 365 days and are not updated when you continue playing.',
      'Settings → Load save code restores the snapshot and replaces the browser autosave after confirmation. New game in the main header starts a fresh bank after confirmation; earlier online codes remain usable.',
      'Save run for comparison adds a run to Past games within the current browser session. Replay checks its recorded actions and shocks against the opening state. Export run copies a JSON record for analysis, not for resuming a game.',
    ],
  },

  {
    id: 'rate-spread-pricing',
    category: 'Start Here',
    title: 'Absolute rates and market spreads',
    plainDescription: 'Each of the three deposit and three lending cards has its own Rate / Spread toggle. Rate is the default: enter the annual offer as a percentage. Spread sets a signed gap to the displayed product market rate in basis points.',
    whyItMatters: 'An absolute offer stays fixed when the market changes. A spread instruction keeps the intended price gap to the opening market quote as the game advances, including automatic runs.',
    driverSummary: [
      '100 basis points (bps) equals one percentage point. A market rate of 4% and a spread of −50 bps produce an offer of 3.5%. If the market rises to 4.5%, the next offer is 4%.',
      'Switching modes converts the current effective rate. You can mix Rate and Spread across different products.',
      'The spread uses the market quote shown before the monthly close. Scenario shocks and competitor reactions during the close can change the actual gap subsequently experienced.',
      'Fixed-term savings use the one-year competitor benchmark, regardless of the chosen term. Business lending uses the long-term risk-free rate plus the corporate loan spread; other products use their competitor rates (business deposits fall back to the retail current account benchmark if needed).',
      'Offers are limited to 0–100%. A spread that would exceed the range is capped without losing the underlying spread instruction. The card shows a warning.',
      'New lending and fixed-term savings offers apply under the existing contractual pricing rules; changing the offer does not instantly reprice every existing fixed-rate contract.',
    ],
    formula: 'Effective annual rate = market annual rate + spread in bps / 10,000 (rates expressed as decimal ratios)',
  },
  {
    id: 'transaction-queue',
    category: 'Start Here',
    title: 'Drafting and queuing transactions',
    plainDescription: 'Standing policies remain in force. Capital or wholesale funding issuance, gilt trades, central-bank funding and swaps are individual transactions that must be queued explicitly.',
    whyItMatters: 'Editing a ticket alone does not execute it. A queued order is an instruction for the next valid monthly close, subject to the available market and balance-sheet capacity.',
    driverSummary: [
      'Enter the instrument, amount and any terms, then choose Queue transaction. Discard draft removes an unqueued instruction.',
      'Review queued orders on the bank overview or management screens. Remove cancels a queued order before the close.',
      'At most one transaction of each type can be queued. Capital and wholesale funding issuance share a transaction type.',
      'The order clears after the close, even if the execution is partial or unsuccessful. Inspect the execution receipt and event log before submitting another.',
      'Board risk appetite is a separate standing policy applied at the next close.',
    ],
  },
  {
    id: 'three-year-plan',
    category: 'Start Here',
    title: 'Three-Year Plan and board confidence',
    plainDescription: 'In a fresh sandbox bank, enable Three-year plan mode in Settings before closing the first month. The board sets a 36-month mandate with targets at months 12, 24 and 36.',
    whyItMatters: 'The mandate tests whether management can deliver sustainable earnings, protect the franchise and maintain capital and liquidity, rather than simply survive.',
    driverSummary: [
      'The default mandate weights EPS (25%), RoTE (20%), customer lending (15%), customer deposits (10%), CET1 (15%), LCR (7.5%) and NSFR (7.5%).',
      'The quarterly review compares actual results with the interpolated target path. Each metric receives a score up to 100; shortfalls reduce it according to the target tolerance.',
      'Board confidence starts at 70 and is updated from the weighted plan score each quarter. It is separate from funding confidence.',
      'The Boardroom Three-Year Plan report shows milestones, progress, scores and review history. The plan is complete after the month-36 review.',
      'The optional plan does not replace the bank’s regulatory requirements or scenario objectives.',
    ],
    formula: 'Plan score = weighted mean of metric scores\nNew board confidence = 75% × previous confidence + 25% × plan score',
  },
  {
    id: 'deposit-behaviour',
    category: 'Customers',
    title: 'Retail current accounts and business deposits',
    plainDescription:
      'You set the rate for retail current accounts and SME or business deposits. The game compares your rate with the market rate.',
    whyItMatters:
      'A higher rate can grow deposits and improve funding. A higher rate also increases interest expense. A low rate can cause customers to leave.',
    driverSummary: [
      'Retail current accounts balances respond to the price gap and customer-retention dynamics.',
      'A negative price gap increases churn if it stays in place for several months.',
      'Deposit mix, customer concentration and the insured share affect funding stability.',
    ],
    formula: 'Deposit price gap = your deposit rate - competitor deposit rate',
    relatedMetrics: [metric('Funding confidence'), metric('LCR'), metric('NSFR')],
    relatedActions: [action('Retail current account rate'), action('SME/business deposit offer')],
  },
  {
    id: 'term-savings',
    category: 'Customers',
    title: 'Fixed-term savings',
    plainDescription:
      'You set a fixed-term savings rate and a term of one, two, or three years. A run can withdraw savings early. The game reduces future repayments across all outstanding maturities in proportion to the amounts paid out.',
    whyItMatters:
      'Fixed-term savings give the bank more stable funding. They also create a future maturity wall and lock in the deposit rate for longer.',
    driverSummary: [
      'A higher fixed-term rate can attract more balances.',
      'A longer term keeps the funding stable for longer.',
      'Maturing balances can leave the bank or roll into new funding.',
      'A larger term-deposit share can improve funding confidence and NSFR.',
    ],
    formula: 'Term deposit share = fixed-term retail deposits / total customer deposits',
    relatedMetrics: [metric('Term deposit share'), metric('Funding <=12m'), metric('NSFR')],
    relatedActions: [action('Fixed-term savings offer'), action('Term')],
  },

  {
    id: 'loan-pipeline',
    category: 'Lending',
    title: 'Loan price, demand, and approvals',
    plainDescription:
      'The game models mortgages, personal credit, and SME or business lending. Each product has its own price and selectivity control.',
    whyItMatters:
      'A lower loan rate can increase demand but reduce margin. Looser selectivity can increase approvals but increase credit risk.',
    driverSummary: [
      'The game compares your loan rate with the market rate.',
      'Selectivity uses a scale from 0 to 1. A value of 0 is loose. A value of 1 is tight.',
      'Demand falls to zero if you price far enough above the market. Such offers also lose renewals.',
      'Customers keep their approved rate and mortgage terms when they draw later. Undrawn offers expire after six monthly closes, including the approval month.',
    ],
    formula: 'Loan price gap = your loan rate - market loan rate',
    relatedMetrics: [metric('Approvals'), metric('Undrawn commitments'), metric('Loan balance'), metric('Net interest income')],
    relatedActions: [action('Loan rate'), action('Selectivity')],
  },
  {
    id: 'mortgage-structure',
    category: 'Lending',
    title: 'Mortgage LTV and fixed period',
    plainDescription:
      'You set the maximum loan-to-value ratio and the initial fixed-rate period for new mortgages.',
    whyItMatters:
      'A higher LTV can increase demand but increases loss severity. A longer fixed period reduces near-term repricing but increases duration risk.',
    driverSummary: [
      'The LTV limit applies to new mortgage business.',
      'Higher LTV loans are more exposed to a fall in house prices.',
      'After the last fixed payment, the remaining mortgage balance tracks the market mortgage rate each month.',
      'Long fixed periods can make EVE more sensitive to a rise in rates.',
    ],
    formula: 'LTV = mortgage amount / property value',
    relatedMetrics: [metric('Mortgage balance'), metric('Credit losses'), metric('EVE +100bp')],
    relatedActions: [action('Maximum LTV'), action('Initial fixed period')],
  },
  {
    id: 'loan-cohorts-and-ifrs9',
    category: 'Lending',
    title: 'Credit losses and IFRS 9 stages',
    plainDescription:
      'The game keeps loan cohorts by age and risk. Loans can prepay, amortize, move between IFRS 9 stages, default, and enter workout.',
    whyItMatters:
      'A bad lending decision can create losses many months after origination. Current profit can therefore hide future credit cost.',
    driverSummary: [
      'Stage 1 uses expected defaults over the next 12 months.',
      'Stage 2 uses expected defaults over the remaining life of the loan.',
      'A large increase in credit risk can move a cohort to Stage 2.',
      'Defaulted loans enter workout. Recoveries arrive later and depend on LGD.',
    ],
    formula: 'Monthly default probability ≈ 1 - (1 - annual PD)^(1/12)',
    relatedMetrics: [metric('Credit losses'), metric('CET1 ratio'), metric('Sector concentration')],
  },

  {
    id: 'treasury-liquidity-portfolio',
    category: 'Treasury',
    title: 'Reserves, gilts, and gilt duration',
    plainDescription:
      'In Treasury & Funding, queue a purchase of gilts at a chosen maturity or a sale of existing gilts. Reserves and gilt holdings also change through ordinary balance-sheet flows.',
    whyItMatters:
      'Reserves give immediate liquidity. Gilts can add yield but create fair-value and interest-rate risk. Long-duration gilts create more EVE risk.',
    driverSummary: [
      'Purchases use a 2-, 5- or 10-year maturity; sales are proportional across holdings and limited by unencumbered gilts. There is no automatic target-share rebalancing.',
      'New gilts earn their own coupon from the purchase month. At maturity you receive the final coupon and the face value in cash. Unencumbered reserves and eligible gilts can count as HQLA.',
      'Encumbered gilts do not count as available HQLA.',
      'Longer gilt duration increases the balance-sheet response to a rate shock.',
    ],
    formula: 'Gilt share = gilts / (reserves + gilts)',
    relatedMetrics: [metric('HQLA'), metric('LCR'), metric('EVE +100bp')],
    relatedActions: [action('Gilt transaction'), action('Gilt trade amount (£)'), action('Maturity')],
  },
  {
    id: 'funding-ladder-and-rollover',
    category: 'Treasury',
    title: 'Long-term debt and funding maturities',
    plainDescription:
      'Use Wholesale funding markets in Treasury & Funding to queue senior debt issuance. The ticket specifies the target amount, maximum acceptable spread and permitted tenor. Executed debt enters the funding maturity ladder.',
    whyItMatters:
      'Long-term debt can support stable funding. It also adds interest expense and a future refinancing need.',
    driverSummary: [
      'Fixed-term savings are the main contractual retail funding tool in this version of the game.',
      'Long-term debt gives another source of stable funding when retail funding is not enough.',
      'The game reports funding that matures within 3 months and 12 months. In Wholesale Funding Reliance, liquidity going into month six determines the refinancing terms on £2.4bn.',
      'Weak funding confidence can reduce investor demand or raise the clearing spread. An issue can execute fully, partially or fail; see the capital market execution topic.',
    ],
    relatedMetrics: [metric('Funding <=3m'), metric('Funding <=12m'), metric('NSFR'), metric('Funding confidence')],
    relatedActions: [action('Wholesale funding markets'), action('Queue transaction')],
  },
  {
    id: 'boe-secured-funding',
    category: 'Treasury',
    title: 'Bank of England secured funding',
    plainDescription:
      'You can draw secured reserves from the Bank of England. The game supports STR and ILTR. The drawing uses eligible gilt collateral.',
    whyItMatters:
      'The drawing increases reserves but encumbers collateral. It can solve a short-term cash need without creating new equity.',
    driverSummary: [
      'STR provides one week of secured funding. ILTR is a weekly auction for six months of funding against Level A gilts.',
      'Enter up to three incremental bids in multiples of £1m. For each bid, choose the highest whole spread you will pay over Bank Rate, from 3 to 1,000bp.',
      'Even spreads bids across the month. Front-loaded bids early. Refinance aims to coincide with maturities. Unfilled amounts can be bid again within the month.',
      'Other banks compete for up to £35bn a week across collateral levels A, B and C. Large orders can raise clearing spreads. Above the Level A clearing spread you win in full, at it you may receive a proportion, and below it you receive nothing.',
      'Every winner against Level A pays the same spread in that auction. The spread stays fixed while Bank Rate floats. A £100m bid at 10bp and another £50m at 5bp would raise £100m at a clearing spread of 7bp.',
      'Check weekly results and the refinancing calendar before you queue a new bid. You must repay maturing amounts even when refinancing fails.',
      'If pledged gilts mature, the bank substitutes other gilts or pays down the uncovered borrowing.',
      'Queued sales and drawings reserve gilts. The bank applies a haircut to the collateral left for borrowing.',
      'Keep your total within the displayed limit and queue the order. Repayment releases collateral.',
    ],
    formula: 'ILTR annual rate = current Bank Rate + auction clearing spread',
    relatedMetrics: [metric('Cash and reserves'), metric('HQLA'), metric('Funding <=12m')],
    relatedActions: [action('Bank of England facility'), action('Queue transaction')],
  },
  {
    id: 'liquidity-ratios',
    category: 'Risk Measures',
    title: 'LCR and NSFR',
    plainDescription:
      'LCR measures 30-day liquidity. NSFR measures structural funding over a longer horizon.',
    whyItMatters:
      'Low liquidity can reduce funding confidence and limit your options. A liquidity-ratio breach does not end the game by itself, but a cash failure can end the game.',
    driverSummary: [
      'LCR increases when HQLA increases or stressed net outflows decrease.',
      'The LCR inflow cap is 75% of outflows.',
      'NSFR increases when available stable funding increases or required stable funding decreases.',
    ],
    formula: 'LCR = HQLA / [Outflows - min(Inflows, 75% × Outflows)]\nNSFR = ASF / RSF',
    thresholds: [
      { label: 'Minimum LCR', value: ctx.formatted.minLcr },
      { label: 'Minimum NSFR', value: ctx.formatted.minNsfr },
      { label: 'Current LCR', value: ctx.formatted.currentLcr ?? 'N/A' },
      { label: 'Current NSFR', value: ctx.formatted.currentNsfr ?? 'N/A' },
    ],
    relatedMetrics: [metric('HQLA'), metric('LCR'), metric('NSFR')],
  },
  {
    id: 'irrbb-and-swaps',
    category: 'Treasury',
    title: 'Interest-rate risk and swaps',
    plainDescription:
      'The game measures the effect of a 1 percentage point rise in rates on net interest income and economic value. You can use swaps to change this exposure.',
    whyItMatters:
      'A bank can have strong capital and liquidity but still have a large interest-rate risk. Mortgage fixes, gilt duration, deposits, debt, and swaps all change this risk.',
    driverSummary: [
      'Pay fixed and receive floating when you want to reduce excess fixed-rate asset duration.',
      'Receive fixed and pay floating when you want the opposite effect.',
      'A swap changes interest-rate exposure. It does not remove credit risk or funding risk.',
      'Choose direction, notional and a 1-, 2- or 5-year term, then queue the transaction. The fixed rate is determined by the market rather than entered by the player.',
    ],
    formula: 'EVE +100bp ≈ -1% × (asset duration value - liability duration value + hedge effect)',
    relatedMetrics: [metric('NII +100bp'), metric('EVE +100bp')],
    relatedActions: [action('Swap direction'), action('Swap notional'), action('Swap term')],
  },

  {
    id: 'capital-policy-and-distributions',
    category: 'Capital',
    title: 'Profit payout and retained earnings',
    plainDescription:
      'You set the share of profit that the bank pays to shareholders. The bank keeps the rest as retained earnings.',
    whyItMatters:
      'A lower payout builds CET1 faster. A higher payout returns more cash to shareholders but leaves less capital for growth and losses.',
    driverSummary: [
      'Paid dividends reduce cash and CET1.',
      'The dividend cap reflects available cash and the surplus over CET1 and leverage floors. Distributions stop inside the combined buffer.',
      'AT1 coupons run automatically in the current game.',
      'Your internal CET1 target can restrict payout before the regulatory minimum is breached.',
    ],
    relatedMetrics: [metric('CET1 ratio'), metric('Internal CET1 headroom'), metric('Max payout ratio')],
    relatedActions: [action('Share of profit paid out')],
  },
  {
    id: 'tier2-and-equity',
    category: 'Capital',
    title: 'CET1 equity, AT1 and Tier 2 issuance',
    plainDescription:
      'Use Raise capital in Finance & Capital to queue CET1 equity, AT1 or Tier 2 issuance. The instrument determines the capital treatment and pricing terms.',
    whyItMatters:
      'Equity improves CET1, Tier 1, total capital and leverage. AT1 improves Tier 1, total capital and leverage but not CET1. Tier 2 improves total capital only. Equity issuance can dilute existing shareholders.',
    driverSummary: [
      'CET1 equity increases common capital and shares outstanding. AT1 introduces discretionary coupon costs.',
      'Tier 2 does not increase CET1.',
      'Tier 2 does not increase the leverage ratio because leverage uses Tier 1 capital.',
      'Capital issuance can give the bank room to absorb losses or grow RWA.',
    ],
    formula: 'Tier 1 capital = CET1 + AT1\nTotal capital = CET1 + AT1 + Tier 2',
    relatedMetrics: [metric('CET1 ratio'), metric('Tier 1 ratio'), metric('Total capital ratio'), metric('Leverage ratio')],
    relatedActions: [action('Raise capital'), action('Instrument'), action('Queue transaction')],
  },
  {
    id: 'capital-market-execution',
    category: 'Capital',
    title: 'Capital market pricing and execution',
    plainDescription: 'The issuance ticket shows indicative terms and investor demand for CET1 equity, AT1, Tier 2 or senior debt. Set a target amount and the maximum discount or spread you are prepared to accept.',
    whyItMatters: 'Issuance is constrained by demand, pricing and the bank’s condition. Raising an ambitious amount can require a larger discount or spread; it can also result in partial or failed execution.',
    driverSummary: [
      'For CET1 equity, the price is the share price less the clearing discount; the issue increases the number of shares. Fees reduce net proceeds.',
      'AT1 is priced against the long-term risk-free benchmark; Tier 2 and senior debt use the relevant gilt yield plus the clearing spread.',
      'Investors consider capital, liquidity, earnings, asset quality and funding conditions. If the market closes for an issue, offering a higher spread cannot restore demand.',
      'Investor demand for AT1 starts falling when outstanding AT1 exceeds 15% of CET1. The market closes at 65%. For Tier 2, demand starts falling above 25% of Tier 1 and the market closes at 100%.',
      'Successful issues during the last 12 monthly closes reduce demand. Issues of the same instrument carry the most weight. This penalty eases as earlier issues leave the window.',
      'If the clearing discount or spread exceeds your limit, the issue fails on price. Insufficient demand can cause a partial or failed issue; selected debt tenors must also be available.',
      'The quote is indicative. Queue the ticket and inspect the latest execution receipt after the close for actual proceeds, terms, fees and status.',
    ],
  },
  {
    id: 'risk-metrics-and-compliance',
    category: 'Risk Measures',
    title: 'CET1, total capital, and leverage',
    plainDescription:
      'The game recalculates capital ratios after each close. Capital protects the bank against losses and supports asset growth.',
    whyItMatters:
      'A capital failure can end the game. Low headroom can also stop distributions and reduce funding confidence before a hard breach occurs.',
    driverSummary: [
      'CET1 can rise through retained profit or new equity.',
      'CET1 can fall through losses, dividends, and some valuation changes.',
      'RWA rises when the bank grows riskier assets or commitments.',
      'The leverage ratio uses Tier 1 capital and a broad exposure measure instead of RWA.',
    ],
    formula: 'CET1 ratio = adjusted CET1 / RWA\nLeverage ratio = Tier 1 capital / leverage exposure',
    thresholds: [
      { label: 'Minimum CET1 ratio', value: ctx.formatted.minCet1Ratio },
      { label: 'Combined CET1 requirement', value: ctx.formatted.combinedCet1Requirement },
      { label: 'Minimum leverage ratio', value: ctx.formatted.minLeverageRatio },
      { label: 'Current CET1 ratio', value: ctx.formatted.currentCet1Ratio ?? 'N/A' },
      { label: 'Current leverage ratio', value: ctx.formatted.currentLeverageRatio ?? 'N/A' },
    ],
    relatedMetrics: [metric('RWA'), metric('CET1 ratio'), metric('Leverage ratio'), metric('CET1 headroom')],
  },
  {
    id: 'confidence-state-machine',
    category: 'Risk Measures',
    title: 'Funding confidence',
    plainDescription:
      'The game rates funding confidence as strong, stable, watch, or stressed. Weak confidence makes funding and capital actions harder.',
    whyItMatters:
      'A bank can enter funding stress before it runs out of cash. The confidence state gives an early warning of this problem.',
    driverSummary: [
      'Prescribed LCR and NSFR, CET1 headroom, customer funding composition and funding maturities affect it.',
      'Large uninsured or concentrated deposits can reduce confidence.',
      'The game can downgrade confidence quickly. An upgrade needs sustained improvement.',
    ],
    thresholds: [
      { label: 'Strong score starts at', value: ctx.formatted.confidenceStrongMinScore },
      { label: 'Stable score starts at', value: ctx.formatted.confidenceStableMinScore },
      { label: 'Watch score starts at', value: ctx.formatted.confidenceWatchMinScore },
      { label: 'LCR watch gate', value: ctx.formatted.confidenceHardLcrWatch },
      { label: 'LCR stressed gate', value: ctx.formatted.confidenceHardLcrStressed },
    ],
    relatedMetrics: [metric('Funding confidence'), metric('Funding stress index')],
  },
  {
    id: 'risk-appetite',
    category: 'Risk Measures',
    title: 'Risk appetite',
    plainDescription:
      'Board risk appetite sets internal targets for CET1, leverage, LCR and NSFR, plus a limit in pounds for the loss of economic value of equity (EVE) under a ±200bp rate shock.',
    whyItMatters:
      'An internal target is not the same as a regulatory minimum. A higher target gives more safety but can restrict payout or growth sooner.',
    driverSummary: [
      "Management chooses the bank's internal prudential targets.",
      'The game still enforces the regulatory floors underneath those targets.',
      'Internal CET1 headroom can restrict distributions before MDA is triggered.',
      'Capital and liquidity targets govern safety pauses. Apply at next close queues the policy; Restore automatic targets removes the custom targets.',
      'The IRRBB EVE limit is an input to the next scheduled Pillar 2A assessment; it does not rewrite the current requirement immediately.',
    ],
    relatedMetrics: [metric('Internal CET1 headroom'), metric('Risk appetite')],
  },

  {
    id: 'market-and-curve-engine',
    category: 'Market & Reports',
    title: 'The market moves without you',
    plainDescription:
      'The UK macro model changes growth, inflation, unemployment, Bank Rate, the gilt curve, credit spreads, and competitor rates.',
    whyItMatters:
      'A fixed absolute offer can become uncompetitive as market rates change. Spread pricing adjusts the next offer to the opening market quote, but shocks and competitor reactions can change the gap during a close.',
    driverSummary: [
      'Competitor deposit and loan rates move with the market.',
      'Credit conditions change loan demand and default risk.',
      'Funding spreads change the cost of market funding.',
      'The game keeps a seeded random path so the same timeline can be replayed.',
    ],
    relatedMetrics: [metric('Bank Rate'), metric('Gilt curve'), metric('Credit spread'), metric('Competitor rates')],
  },
  {
    id: 'scenario-system',
    category: 'Market & Reports',
    title: 'Scenarios and shocks',
    plainDescription:
      'A scenario can change the starting bank, the market path, or both. A scenario can also add scheduled or trigger-based shocks.',
    whyItMatters:
      'A policy that works in the base game can fail in a recession or funding shock. Use scenarios to test the policy under stress.',
    driverSummary: [
      'Some shocks happen on a fixed month.',
      'Some shocks start only after a metric or action reaches a trigger.',
      'Scenario goals score the final result and can include quality penalties.',
    ],
    relatedMetrics: [metric('Scenario completion'), metric('Quality penalty')],
  },
  {
    id: 'share-price-model',
    category: 'Market & Reports',
    title: 'Share price',
    plainDescription:
      'The market prices in part of each change in fair value immediately and closes the remaining gap gradually. Investor sentiment also moves the price each month.',
    whyItMatters:
      'Strong profits can still disappoint investors if they expected more. A one-off gain carries less weight than sustained earnings.',
    driverSummary: [
      'The opening estimate of annual earnings per share (EPS) uses the existing book after operating costs, expected losses, tax and AT1 coupons.',
      'The game updates this estimate as results come in. Trailing twelve-month (TTM) EPS uses actual common earnings and time-weighted shares once twelve months are available.',
      'Fair value blends sustainable earnings with common book value. Higher required returns and weaker capital reduce the valuation.',
      'The model P/E helps value earnings. Quoted P/E divides the market price by positive smoothed or trailing EPS.',
      'Issuing shares at a discount dilutes the price immediately. Fees reduce the cash raised.',
      'The Share price report shows the valuation and sentiment moves before the monthly limit. The game seed makes sentiment reproducible. Bank failure overrides the limit.',
    ],
    relatedMetrics: [metric('Share price'), metric('Market capitalization'), metric('P/E'), metric('EPS')],
  },
  {
    id: 'preview-and-recommendations',
    category: 'Market & Reports',
    title: 'Warnings, validation and safety pauses',
    plainDescription:
      'The management controls validate input before you can advance time. During automatic runs, the safety pause can stop the clock when capital or liquidity buffers need attention.',
    whyItMatters:
      'Use warnings and the risk dashboard to inspect the bank before continuing. A valid input is not a guarantee of safe financial results.',
    driverSummary: [
      'Fix invalid controls and complete any intended transaction tickets before closing a month.',
      'Review current capital and liquidity headroom against the regulatory floors and board targets.',
      'Inspect the event log and risk measures after a safety pause. Disabling safety pauses does not waive regulatory or cash failure conditions.',
    ],
  },
  {
    id: 'attribution-events-reconciliation',
    category: 'Market & Reports',
    title: 'Find the cause of a result',
    plainDescription:
      'Use attribution, Events, Accounts, and Reconciliations to find why a metric changed. Each view answers a different question.',
    whyItMatters:
      'A ratio can move because of profit, asset growth, funding changes, market values, or several effects at the same time.',
    driverSummary: [
      'Attribution shows the main positive and negative drivers of a metric change. Risk & Regulatory provides capital, RWA, leverage, LCR and NSFR breakdowns.',
      'Use Lending → Loan portfolio and Credit losses for new business, credit quality and provisions. Finance & Capital → Performance, Accounts, Share price and Costs explain earnings and valuation.',
      'Settings → Event log shows shocks and important state changes; Settings → Reconciliations checks accounting and cash movements.',
      'Accounts show the balance-sheet and income-statement entries.',
      'Reconciliations check that accounting and cash movements tie out.',
    ],
    relatedMetrics: [metric('CET1 attribution'), metric('LCR/NSFR attribution'), metric('Cash-flow reconciliation')],
  },
];
