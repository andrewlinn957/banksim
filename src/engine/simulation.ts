import { boeHaircut, requiredBoePledge } from './boeCollateral';
import { distributionLimit } from './distributionLimit';
import { simulationMath } from './portableMath';
import { recogniseSecurityImpairment } from './securityImpairment';
import { hedgeFairValue, syncHedgeBalances, revalueHedges } from './hedgeValuation';
import { commitmentEcl } from './impairment';
import { extremePriceTakeUp } from './loanPricing';
import { OFFER_VALIDITY_MONTHS, settleLoanCommitments } from './loanCommitments';
import type { LoanCommitment, LoanPipelineState } from '../domain/bankState';
import { applyLoanModification, derecognizeLoanCohort } from './loanModification';
import { purchasePociAsset, revisePociAsset } from './poci';
import { createBorrowerLoan } from './borrowerServicing';
/**
 * Core simulation step logic.
 *
 * The engine treats the input `BankState` as immutable: it clones the state and mutates the clone
 * through the step pipeline:
 * shocks -> player actions -> behavioural flows -> P&L accrual -> loss recognition -> capital close ->
 * risk metric/compliance evaluation -> statement building -> invariant checks -> market evolution.
 *
 * Most helpers in this file mutate `state` in-place and append human-readable `SimulationEvent`s.
 */
import { BankState, ContractualMaturityBucket, InterestRateHedge } from '../domain/bankState';
import type { PeriodFlowDiagnostics, ShareValuationDiagnostics } from '../domain/periodFlows';
import { BalanceSheet, BalanceSheetItem } from '../domain/balanceSheet';
import {
  AssetProductType,
  BalanceSheetSide,
  LiabilityProductType,
  ProductType,
} from '../domain/enums';
import { ComplianceStatus, FundingConfidenceState, RiskMetrics } from '../domain/risks';
import { SimulationConfig } from '../domain/config';
import {
  PlayerAction,
  AdjustRateAction,
  BuySellAssetAction,
  LaunchCapitalMarketsTransactionAction,
  DrawBoeFundingAction,
  SetMortgagePolicyAction,
  SetTermDepositPolicyAction,
  SetUnderwritingAction,
  EnterHedgeAction,
  SetCapitalPolicyAction,
  ModifyLoanCohortAction,
  PurchasePociLoanAction,
  RevisePociLoanAction,
  OriginateBorrowerLoanAction,
  SetBorrowerPaymentAction,
  DerecognizeLoanCohortAction,
} from '../domain/actions';
import {
  Shock,
  MacroDownturnShock,
  DepositCompetitionShock,
  MarketSpreadShock,
  IdiosyncraticRunShock,
  CounterpartyDefaultShock,
  RolloverStressShock,
} from '../domain/shocks';
import { Currency, MaturityBucket } from '../domain/enums';
import { PRODUCTS } from '../products/catalogue';
import { loanCarryingAmounts } from '../products/loanBalances';
import { createPosition } from '../products/factory';
import { findProductPosition } from '../products/selectors';
import { hasCapability, productTypesWithCapability } from '../products/capabilities';
import { getCapitalMarketsInstrument } from '../capitalMarkets/catalogue';
import { customerDepositProductsForBenchmark, requireLoanProductForBenchmark } from '../products/benchmarks';
import { liquidityTagForProduct } from '../products/regulatory';
import { calculateRiskMetrics } from './metrics';
import { calculateCor011 } from './cor011';
import { advanceSupervisoryAssessmentsAtClose } from './supervisoryAssessments';
import { checkInvariants } from './invariants';
import { cloneBankState } from './clone';
import { advanceUkMarketState } from './ukMarketModel';
import {
  applyExtraPrepayment,
  calculateProvisionTargetFromCohorts,
  stepLoanCohorts,
  syncLoanBalancesFromCohorts,
  upsertOriginationCohort,
  getLoanBenchmarkRate,
} from './loanCohorts';
import { buildStepAttribution } from './attribution';
import { StepAttribution } from '../domain/attribution';
import { createEmptyStepExecutionResult, type AssetTradeExecution, type StepExecutionResult } from '../domain/execution';
import { applyFeatureFlagsToConfig, resolveFeatureFlags } from './featureFlags';
import { applyContractualAssetTrades, prepareContractualAssetMaturities, syncFloatingTreasuryAssetRates } from './contractualAssetLifecycle';
import { reviewThreeYearPlan } from './threeYearPlan';
import { bankThreeYearPlanMetricRegistry } from './threeYearPlanMetrics';
import { buildCapitalMarketsBook } from './capitalMarkets';
import { debtFundingHeadroom } from './fundingHeadroom';
import { AT1_COUPON_ISSUANCE_REENTRY_MONTHS, type CapitalMarketsBookbuildResult } from '../domain/capitalMarkets';
import { buildStatements, type BuildStatementsResult } from './simulationStatements';
import { assignLogicalSimulationEventIdentity, createSimulationEvent as createEvent, type EventSeverity, type SimulationEvent } from './simulationEvents';
import { getConfidenceStateImpact } from './fundingConfidence';
import { computeMetrics } from './regulatoryClose';
export type { EventSeverity, SimulationEvent } from './simulationEvents';
export { computeMetrics };

// Tiny "by-reference" wrapper so shocks can compound multipliers in-place.
type Ref<T> = { value: T };

type Handler<T, C> = (item: T, ctx: C) => void;

type HandlerMap<T extends { type: string }, C> = {
  [K in T['type']]: Handler<Extract<T, { type: K }>, C>;
};

const createDispatcher = <T extends { type: string }, C>(
  handlers: HandlerMap<T, C>,
  onMissing?: (item: T, ctx: C) => void
) => (item: T, ctx: C) => {
  const handler = handlers[item.type] as Handler<T, C> | undefined;
  if (handler) {
    handler(item, ctx);
  } else {
    onMissing?.(item, ctx);
  }
};

/**
 * Applies a single player action.
 *
 * Handlers mutate `state` in-place and push descriptive entries into `events`.
 */
interface ActionContext {
  state: BankState;
  config: SimulationConfig;
  events: SimulationEvent[];
  executions: StepExecutionResult;
  at1CouponModeForPeriod: 'auto' | 'pay' | 'skip';
}

export type ActionHandler<T extends PlayerAction = PlayerAction> = Handler<T, ActionContext>;

type ActionHandlerMap = HandlerMap<PlayerAction, ActionContext>;

// Concrete implementations for each `PlayerAction` type.
const actionHandlers: ActionHandlerMap = {
  setRiskAppetite: (action, ctx) => {
    const t = action.targets;
    if(t && (!['cet1','leverage','lcr','nsfr'].every(k=>Number.isFinite(t[k as keyof typeof t]) && t[k as keyof typeof t]>0) || t.cet1>1 || t.leverage>1 || t.lcr>10 || t.nsfr>10)) {
      ctx.events.push(createEvent('warning','Risk appetite targets must be positive finite ratios (capital up to 100%, liquidity up to 1,000%).'));
      return;
    }
    ctx.state.behaviour.riskAppetite = t ? {...t} : undefined;
    ctx.events.push(createEvent('info',t?'Board risk appetite updated. Prudential floors still apply.':'Board restored automatic risk appetite targets.'));
  },
  adjustRate: (action: AdjustRateAction, ctx) => {
    const product = PRODUCTS[action.productType];
    if (!product?.behaviour?.isLoan && !product?.behaviour?.isCustomerDeposit) { ctx.events.push(createEvent('warning', 'Only customer loan and deposit offer rates can be set directly.')); return; }
    adjustInterestRate(findItem(ctx.state.financial.balanceSheet, action.productType), action.newRate);
    ctx.events.push(createEvent('info', `Adjusted rate for ${action.productType} to ${action.newRate.toFixed(4)}`));
  },
  buySellAsset: (action: BuySellAssetAction, ctx) => {
    const execution = applyBuySellAsset(ctx.state, ctx.config, action.productType, action.amountDelta, ctx.events, action.tenorMonths);
    if (execution) ctx.executions.assetTrades.push(execution);
  },
  launchCapitalMarketsTransaction: (action: LaunchCapitalMarketsTransactionAction, ctx) => {
    const book = buildCapitalMarketsBook(ctx.state, ctx.config, {
      instrument: action.instrument,
      targetAmount: action.targetAmount,
      maxDiscount: action.maxDiscount,
      maxSpreadBps: action.maxSpreadBps,
      tenorMonths: action.tenorMonths,
    }, { at1CouponMode: ctx.at1CouponModeForPeriod });
    settleCapitalMarketsBookbuild(ctx.state, ctx.config, book, ctx.events);
    ctx.executions.capitalMarkets.push({ kind: 'capitalMarkets', ...book });
  },
  drawBoeFunding: (action: DrawBoeFundingAction, ctx) => { applyBoeFunding(ctx.state,ctx.config,action.facility,action.amount,ctx.events); },
  setMortgagePolicy: (action: SetMortgagePolicyAction, ctx) => { ctx.state.behaviour.mortgagePolicy={maxLtv:clamp(action.maxLtv,.5,.95),fixedPeriodMonths:Math.max(12,Math.round(action.fixedPeriodMonths))}; ctx.events.push(createEvent('info',`Mortgage policy: max LTV ${(ctx.state.behaviour.mortgagePolicy.maxLtv*100).toFixed(0)}%, fixed ${ctx.state.behaviour.mortgagePolicy.fixedPeriodMonths}m`)); },
  setTermDepositPolicy: (action: SetTermDepositPolicyAction, ctx) => { ctx.state.behaviour.termDepositTenorMonths=Math.max(6,Math.round(action.tenorMonths)); },
  setUnderwriting: (action: SetUnderwritingAction, ctx) => {
    if (!ctx.state.behaviour.underwritingTightness) {
      ctx.state.behaviour.underwritingTightness = {};
    }
    const tightness = clamp(action.tightness, 0, 1);
    ctx.state.behaviour.underwritingTightness[action.productType] = tightness;
    ctx.events.push(
      createEvent(
        'info',
        `Updated underwriting tightness for ${action.productType} to ${(tightness * 100).toFixed(0)}%`
      )
    );
  },
  enterHedge: (action: EnterHedgeAction, ctx) => {
    applyEnterHedge(ctx.state, ctx.config, action, ctx.events);
  },
  setCapitalPolicy: (action: SetCapitalPolicyAction, ctx) => {
    applySetCapitalPolicy(ctx.state, action, ctx.events);
  },
  originateBorrowerLoan: (action: OriginateBorrowerLoanAction, ctx) => {
    try {
      if (!PRODUCTS[action.productType]?.behaviour?.isLoan) throw new Error('Unsupported loan product');
      const cash = findItem(ctx.state.financial.balanceSheet, AssetProductType.CashReserves);
      if (!cash || cash.balance < action.principal) throw new Error('Insufficient cash for borrower loan');
      const borrower = createBorrowerLoan(ctx.state, action);
      cash.balance -= action.principal;
      syncLoanBalancesFromCohorts(ctx.state);
      ctx.events.push(createEvent('info', `Individual borrower loan ${borrower.borrowerId} originated`));
    } catch (error) {
      ctx.events.push(createEvent('warning',
        error instanceof Error ? error.message : 'Borrower origination rejected'));
    }
  },
  setBorrowerPayment: (action: SetBorrowerPaymentAction, ctx) => {
    const borrower = Object.values(ctx.state.loanCohorts).flat()
      .find(cohort => cohort.borrowerId === action.borrowerId);
    if (!borrower || !Number.isFinite(action.nextPaymentAmount) || action.nextPaymentAmount < 0) {
      ctx.events.push(createEvent('warning', 'Unknown borrower or invalid payment amount'));
      return;
    }
    borrower.nextPaymentAmount = action.nextPaymentAmount;
  },
  purchasePociLoan: (action: PurchasePociLoanAction, ctx) => {
    try {
      const asset = purchasePociAsset(ctx.state, action);
      syncLoanBalancesFromCohorts(ctx.state);
      ctx.events.push(createEvent('info',
        `POCI purchase ${asset.assetId}: cost ${asset.purchasePrice.toFixed(2)}, credit-adjusted EIR ${(asset.creditAdjustedEir * 100).toFixed(2)}%`));
    } catch (error) {
      ctx.events.push(createEvent('warning', error instanceof Error ? error.message : 'POCI purchase rejected'));
    }
  },
  revisePociLoan: (action: RevisePociLoanAction, ctx) => {
    try {
      const gain = revisePociAsset(ctx.state, action.assetId, action.revisedMonthlyCashFlows);
      syncLoanBalancesFromCohorts(ctx.state);
      ctx.events.push(createEvent('info',
        `POCI lifetime ECL remeasurement ${action.assetId}: P&L ${gain.toFixed(2)}`));
    } catch (error) {
      ctx.events.push(createEvent('warning', error instanceof Error ? error.message : 'POCI forecast rejected'));
    }
  },
  derecognizeLoanCohort: (action: DerecognizeLoanCohortAction, ctx) => {
    try {
      const result = derecognizeLoanCohort(ctx.state, action.productType, action.cohortId,
        action.qualifyingEvent, action.cashConsideration, action.feeReceived,
        action.transactionCostPaid);
      ctx.events.push(createEvent('info', `Derecognised loan ${action.cohortId}:
        gain/loss before allowance release ${result.gainLossBeforeAllowanceRelease.toFixed(2)}`));
    } catch (error) {
      ctx.events.push(createEvent('warning',
        error instanceof Error ? error.message : 'Loan derecognition rejected'));
    }
  },
  modifyLoanCohort: (action: ModifyLoanCohortAction, ctx) => {
    if (action.nonDerecognition !== true) {
      ctx.events.push(createEvent('warning', 'Derecognition assessment must precede loan modification.'));
      return;
    }
    try {
      const result = applyLoanModification(ctx.state, action.productType, action.cohortId,
        action.newCouponAnnual, action.newRemainingMonths,
        action.feeReceived ?? 0, action.modificationCostPaid ?? 0, ctx.config);
      ctx.events.push(createEvent('info',
        `IFRS 9 modified cohort ${action.cohortId}: gain/loss ${result.modificationGainLoss.toFixed(2)}`));
    } catch (error) {
      ctx.events.push(createEvent('warning',
        error instanceof Error ? error.message : 'Invalid loan modification'));
    }
  },
};

// Runtime dispatcher for actions.
const dispatchAction = createDispatcher<PlayerAction, ActionContext>(actionHandlers, (action, ctx) => {
  ctx.events.push(createEvent('warning', `No handler for action type ${(action as PlayerAction).type}`));
});

/**
 * Mutable context shared by all shocks applied in a step.
 *
 * Multipliers are stored as `{ value }` so multiple shocks can compound their effects without
 * needing to return/merge intermediate results.
 *
 * `extraLosses` accumulates one-off losses by product (e.g. counterparty default).
 */
interface ShockContext {
  state: BankState;
  config: SimulationConfig;
  events: SimulationEvent[];
  pdMultiplier: Ref<number>;
  lgdMultiplier: Ref<number>;
  rolloverAccessMultiplier: Ref<number>;
  rolloverSpreadBps: Ref<number>;
  extraLosses: Partial<Record<ProductType, number>>;
}

export type ShockHandler<S extends Shock = Shock> = Handler<S, ShockContext>;

type ShockHandlerMap = HandlerMap<Shock, ShockContext>;

// Concrete implementations for each `Shock` type.
const shockHandlers: ShockHandlerMap = {
  depositCompetition: (shock: DepositCompetitionShock, ctx: ShockContext) => {
    // Competitor deposit rates move up, making it harder to retain/grow deposits without repricing.
    ctx.state.market.competitorRetailCurrentAccountRate += shock.retailRateIncrease;
    if (shock.corporateRateIncrease !== undefined) {
      ctx.state.market.competitorCorporateDepositRate =
        (ctx.state.market.competitorCorporateDepositRate ?? ctx.state.market.competitorRetailCurrentAccountRate) +
        shock.corporateRateIncrease;
    }
    ctx.events.push(createEvent('info', `Shock: deposit competition +${shock.retailRateIncrease}`));
  },
  marketSpreadShock: (shock: MarketSpreadShock, ctx: ShockContext) => {
    // Spreads widen: wholesale funding costs rise, loan spreads widen, and repo haircuts increase.
    const delta = shock.wholesaleSpreadBps / 10000;
    ctx.state.market.wholesaleFundingSpread += delta;
    ctx.state.market.seniorDebtSpread += delta;
    ctx.state.market.corporateLoanSpread += shock.loanSpreadBps / 10000;
    ctx.state.market.creditSpread += delta;
    ctx.state.market.giltRepoHaircut += shock.repoHaircutIncreasePct;
    ctx.events.push(createEvent('warning', `Shock: market spread widen +${shock.wholesaleSpreadBps}bps`));
  },
  idiosyncraticRun: (shock: IdiosyncraticRunShock, ctx: ShockContext) => {
    // A run triggers an immediate one-off deposit withdrawal. The shock multiplier
    // controls the amount withdrawn; regulatory LCR/NSFR use prescribed rules.
    const depositItems = ctx.state.financial.balanceSheet.items.filter(
      (item) => PRODUCTS[item.productType]?.behaviour?.isCustomerDeposit
    );
    const runParams = ctx.config.shockParameters.idiosyncraticRun;
    const baseRunOff = runParams.baseRunOffRate;
    const incremental = Math.max(0, shock.outflowRateMultiplier - 1) * runParams.incrementalRate;
    const runOffRate = Math.min(runParams.maxRunOffRate, baseRunOff + incremental);
    const requestedByProduct = depositItems.map((item) => ({
      item,
      requested: Math.max(0, item.balance * runOffRate),
    }));
    const totalRequested = requestedByProduct.reduce((sum, entry) => sum + entry.requested, 0);

    const totalPaid = applyCashOutflowOrFail(ctx.state, totalRequested, ctx.events);
    const allocationBase = totalRequested > 0 ? totalRequested : 1;
    requestedByProduct.forEach(({ item, requested }) => {
      const paid = (totalPaid * requested) / allocationBase;
      const boundedPaid = Math.min(item.balance, Math.max(0, paid));
      item.balance -= boundedPaid;
      if (item.productType === LiabilityProductType.RetailTermDeposits) {
        trimTermContracts(ctx.state, item.balance);
      }
      const label = PRODUCTS[item.productType]?.label ?? item.productType;
      ctx.events.push(
        createEvent(
          'warning',
          `Idiosyncratic run reduced ${label} by ${boundedPaid.toFixed(2)} (${(runOffRate * 100).toFixed(1)}%)`
        )
      );
      if (boundedPaid + 1e-6 < requested) {
        ctx.events.push(
          createEvent(
            'error',
            `Unmet withdrawal demand for ${label}: ${(requested - boundedPaid).toFixed(2)}`
          )
        );
      }
    });
    ctx.events.push(createEvent('warning', `Shock: idiosyncratic run multiplier ${shock.outflowRateMultiplier}`));
  },
  macroDownturn: (shock: MacroDownturnShock, ctx: ShockContext) => {
    // Macro stress raises default probabilities and loss severities across the loan book.
    ctx.pdMultiplier.value *= shock.pdMultiplier;
    ctx.lgdMultiplier.value *= shock.lgdMultiplier;
    ctx.events.push(createEvent('warning', `Shock: macro downturn PDx${shock.pdMultiplier} LGDx${shock.lgdMultiplier}`));
  },
  counterpartyDefault: (shock: CounterpartyDefaultShock, ctx: ShockContext) => {
    // Records a product-specific one-off loss, recognised later during loss recognition.
    applyCounterpartyDefault(shock, ctx.extraLosses, ctx.events);
  },
  rolloverStress: (shock: RolloverStressShock, ctx: ShockContext) => {
    ctx.rolloverAccessMultiplier.value *= clamp(shock.accessMultiplier, 0, 1.5);
    ctx.rolloverSpreadBps.value += shock.spreadBps;
    ctx.events.push(
      createEvent(
        'warning',
        `Shock: rollover stress access x${shock.accessMultiplier.toFixed(2)}, spread +${shock.spreadBps.toFixed(0)}bps`
      )
    );
  },
};

// Runtime dispatcher for shocks.
const dispatchShock = createDispatcher<Shock, ShockContext>(shockHandlers, (shock, ctx) => {
  ctx.events.push(createEvent('warning', `No handler for shock type ${(shock as Shock).type}`));
});

/**
 * Inputs required to advance the simulation by one time step.
 *
 * `state` is treated as immutable by the engine (it is cloned before mutation).
 */
export interface SimulationStepInput {
  state: BankState;
  config: SimulationConfig;
  actions: PlayerAction[];
  shocks: Shock[];
  /** Identifies the run scope for deterministic player-visible event IDs. */
  runId?: string;
}

export interface SimulationDiagnostics {
  attribution: StepAttribution;
}

export interface SimulationStepOutput {
  nextState: BankState;
  events: SimulationEvent[];
  diagnostics: SimulationDiagnostics;
  /** Structured settlements/results. Events remain presentation only. */
  executions: StepExecutionResult;
}

export interface SimulationEngine {
  step(input: SimulationStepInput): SimulationStepOutput;
}

// Time conversion helper (the model uses months for behavioural dynamics, years for rates/PDs).
const MONTHS_IN_YEAR = 12;

type ProductFlowMap = Partial<Record<ProductType, number>>;

const sumProductFlowMaps = (...maps: Array<ProductFlowMap | undefined>): ProductFlowMap => {
  const totals: ProductFlowMap = {};
  maps.forEach((map) => Object.entries(map ?? {}).forEach(([product, amount]) => {
    totals[product as ProductType] = (totals[product as ProductType] ?? 0) + (amount ?? 0);
  }));
  return totals;
};

const clamp = (value: number, min: number, max: number): number =>
  Math.min(Math.max(value, min), max);

const normaliseStepLengthMonths = (raw: number): number => {
  if (!Number.isFinite(raw)) return 1;
  return Math.max(1, Math.round(raw));
};

const xorshiftUnit = (seed: number): number => {
  let x = seed | 0;
  if (x === 0) x = 0x6d2b79f5;
  x ^= x << 13;
  x ^= x >>> 17;
  x ^= x << 5;
  return (x >>> 0) / 0x1_0000_0000;
};

// Convenience helper for balance-sheet lookups.
const findItem = (bs: BalanceSheet, productType: ProductType): BalanceSheetItem | undefined =>
  bs.items.find((i) => i.productType === productType);

const ensureLoanPipelineState = (state: BankState, productType: AssetProductType): LoanPipelineState => {
  const existing = state.loanPipelines[productType];
  if (existing) {
    return existing;
  }
  const created = { demandNotional: 0, approvedNotional: 0, committedNotional: 0 };
  state.loanPipelines[productType] = created;
  return created;
};

const getTotalEquity = (state: BankState): number =>
  state.financial.capital.cet1 + state.financial.capital.at1 + state.financial.capital.accumulatedOCI;

const getCommonEquity = (state: BankState): number =>
  state.financial.capital.cet1 + state.financial.capital.accumulatedOCI;

const ensureEquityMarketState = (state: BankState, config: SimulationConfig): void => {
  const model = config.behaviour.sharePriceModel;
  const priceFloor = Math.max(1e-4, model?.priceFloor ?? 0.05);
  const epsFloor = model?.epsFloor ?? 0.02;
  const peNeutral = model?.peNeutral ?? 8;
  const peMin = model?.peMin ?? 3;
  const peMax = model?.peMax ?? 16;

  const sharesOutstanding = Math.max(1, state.equityMarket?.sharesOutstanding ?? 1e9);
  const epsTtm = Number.isFinite(state.equityMarket?.epsTtm)
    ? (state.equityMarket?.epsTtm ?? epsFloor)
    : epsFloor;
  const peMultiple = clamp(state.equityMarket?.peMultiple ?? peNeutral, peMin, peMax);
  const fallbackPrice = Math.max(priceFloor, peNeutral * Math.max(epsFloor, epsTtm));
  const sharePrice = Math.max(priceFloor, state.equityMarket?.sharePrice ?? fallbackPrice);
  const marketCap = sharePrice * sharesOutstanding;
  const bookValuePerShare = getCommonEquity(state) / sharesOutstanding;
  const priceToBook = bookValuePerShare > 0 ? sharePrice / bookValuePerShare : 0;

  state.equityMarket = {
    ...state.equityMarket,
    sharesOutstanding,
    sharePrice,
    marketCap,
    epsTtm,
    peMultiple,
    bookValuePerShare,
    priceToBook,
    fairValuePerShare: Math.max(priceFloor, state.equityMarket?.fairValuePerShare ?? sharePrice),
  };
};

/**
 * Applies a cash delta (positive=inflow, negative=outflow).
 *
 * If cash would go negative, the bank is marked as failed.
 */
const adjustCashOrFail = (state: BankState, delta: number, events: SimulationEvent[]): void => {
  const cash = findItem(state.financial.balanceSheet, AssetProductType.CashReserves);
  if (!cash) return;

  cash.balance += delta;
  if (cash.balance >= 0) return;

  const shortfall = -cash.balance;
  // Preserve the cash shortfall for the accounting identity; it ends the game.
  state.status.hasFailed = true;
  events.push(createEvent('error', `Cash balance breached: short by ${shortfall.toFixed(2)} after flow`));
};

/**
 * Applies an explicit cash outflow.
 *
 * Returns the amount actually paid out (capped at available cash).
 *
 * If the requested outflow cannot be met, cash is floored at 0 and the bank is marked as failed.
 */
const applyCashOutflowOrFail = (state: BankState, outflow: number, events: SimulationEvent[]): number => {
  if (outflow <= 0) return 0;
  const cash = findItem(state.financial.balanceSheet, AssetProductType.CashReserves);
  if (!cash) return 0;

  const paid = Math.max(0, Math.min(outflow, cash.balance));
  cash.balance -= paid;
  const shortfall = outflow - paid;
  if (shortfall <= 0) return paid;

  state.status.hasFailed = true;
  events.push(createEvent('error', `Cash balance breached: short by ${shortfall.toFixed(2)} after outflow`));
  return paid;
};

const adjustInterestRate = (item: BalanceSheetItem | undefined, newRate: number): void => {
  if (!item) return;
  item.interestRate = newRate;
};

// Weighted-average rate when adding to an existing position.
const blendRate = (existingBalance: number, existingRate: number, newAmount: number, newRate: number): number => {
  if (existingBalance + newAmount === 0) return newRate;
  return (existingBalance * existingRate + newAmount * newRate) / (existingBalance + newAmount);
};

type FundingProduct =
  | typeof LiabilityProductType.WholesaleFundingST
  | typeof LiabilityProductType.WholesaleFundingLT;

const FUNDING_PRODUCTS: FundingProduct[] = [
  LiabilityProductType.WholesaleFundingST,
  LiabilityProductType.WholesaleFundingLT,
];

const getFundingLineLabel = (productType: FundingProduct): string =>
  productType === LiabilityProductType.WholesaleFundingST ? 'Wholesale Funding ST' : 'Wholesale Funding LT';

const getDefaultRefinanceTenorMonths = (
  config: SimulationConfig,
  productType: FundingProduct,
  maturityOverride?: number
): number => {
  const configured =
    productType === LiabilityProductType.WholesaleFundingST
      ? config.behaviour.fundingLadder?.stRefinanceTenorMonths
      : config.behaviour.fundingLadder?.ltRefinanceTenorMonths;
  const raw = maturityOverride ?? configured ?? (productType === LiabilityProductType.WholesaleFundingST ? 6 : 36);
  if (!Number.isFinite(raw)) {
    return productType === LiabilityProductType.WholesaleFundingST ? 6 : 36;
  }
  return Math.max(1, Math.round(raw));
};

const getFundingLadderBuckets = (state: BankState, productType: FundingProduct): ContractualMaturityBucket[] => {
  const existing = state.fundingLadders[productType];
  if (existing) return existing;
  const created: ContractualMaturityBucket[] = [];
  state.fundingLadders[productType] = created;
  return created;
};

const sumFundingNotional = (buckets: ContractualMaturityBucket[]): number =>
  buckets.reduce((sum, bucket) => sum + Math.max(0, bucket.notional), 0);

const weightedFundingRateFromBuckets = (buckets: ContractualMaturityBucket[], fallbackRate: number): number => {
  const total = sumFundingNotional(buckets);
  if (total <= 0) return fallbackRate;
  const weighted = buckets.reduce(
    (sum, bucket) => sum + Math.max(0, bucket.notional) * Math.max(0, bucket.rate),
    0
  );
  return weighted / total;
};

const addFundingBucket = (
  state: BankState,
  productType: FundingProduct,
  notional: number,
  rate: number,
  tenorMonths: number
): void => {
  if (notional <= 0) return;
  const buckets = getFundingLadderBuckets(state, productType);
  const tenor = Math.max(1, Math.round(tenorMonths));
  buckets.push({
    tenorMonths: tenor,
    monthsToMaturity: tenor,
    notional: Math.max(0, notional),
    rate: Math.max(0, rate),
  });
};

const syncFundingLineFromLadder = (
  state: BankState,
  config: SimulationConfig,
  productType: FundingProduct
): void => {
  const buckets = getFundingLadderBuckets(state, productType);
  const existingLine = findItem(state.financial.balanceSheet, productType);
  // Do not manufacture dormant wholesale products merely because the lifecycle loop knows about them.
  // Existing positions or products with real maturity buckets are synchronized normally.
  if (!existingLine && buckets.length === 0) return;
  const line = existingLine ?? ensureLineItem(
    state,
    BalanceSheetSide.Liability,
    productType,
    getFundingLineLabel(productType),
    productType === LiabilityProductType.WholesaleFundingST
      ? state.market.riskFreeShort + state.market.wholesaleFundingSpread
      : state.market.riskFreeLong + state.market.seniorDebtSpread,
    config
  );
  line.balance = sumFundingNotional(buckets);
  line.interestRate = weightedFundingRateFromBuckets(buckets, line.interestRate);
};

const ensureFundingLadderCoverage = (
  state: BankState,
  config: SimulationConfig,
  productType: FundingProduct
): void => {
  const buckets = getFundingLadderBuckets(state, productType);
  const existingLine = findItem(state.financial.balanceSheet, productType);
  if (!existingLine && buckets.length === 0) return;
  const line = existingLine ?? ensureLineItem(
    state,
    BalanceSheetSide.Liability,
    productType,
    getFundingLineLabel(productType),
    productType === LiabilityProductType.WholesaleFundingST
      ? state.market.riskFreeShort + state.market.wholesaleFundingSpread
      : state.market.riskFreeLong + state.market.seniorDebtSpread,
    config
  );
  const tenor = getDefaultRefinanceTenorMonths(config, productType);
  if (buckets.length === 0 && line.balance > 0) {
    addFundingBucket(state, productType, line.balance, line.interestRate, tenor);
    syncFundingLineFromLadder(state, config, productType);
    return;
  }

  const ladderTotal = sumFundingNotional(buckets);
  const gap = line.balance - ladderTotal;
  if (gap > 1e-6) {
    addFundingBucket(state, productType, gap, line.interestRate, tenor);
  } else if (gap < -1e-6 && ladderTotal > 0) {
    const scale = Math.max(0, line.balance / ladderTotal);
    buckets.forEach((bucket) => {
      bucket.notional = Math.max(0, bucket.notional * scale);
    });
  }

  syncFundingLineFromLadder(state, config, productType);
};

// A run pays savers across all outstanding vintages. Retire the paid
// principal pro rata, keeping each surviving contract's rate and maturity.
const trimTermContracts = (state: BankState, balance: number): void => {
  const buckets = state.fundingLadders[LiabilityProductType.RetailTermDeposits] ?? [];
  const scheduled = sumFundingNotional(buckets);
  if (scheduled <= balance + 1e-6) return;
  const remainingShare = Math.max(0, balance) / scheduled;
  for (const bucket of buckets) bucket.notional *= remainingShare;
};

const ensureFundingLadders = (state: BankState, config: SimulationConfig): void => {
  FUNDING_PRODUCTS.forEach((productType) => ensureFundingLadderCoverage(state, config, productType));
};

const genericFundingBuckets = (state: BankState, productType: ProductType): ContractualMaturityBucket[] => {
  return state.fundingLadders[productType] ?? (state.fundingLadders[productType] = []);
};

const maturityBucketForMonths = (months: number): MaturityBucket => {
  if (months <= 12) return MaturityBucket.LessThan1Y;
  if (months <= 36) return MaturityBucket.OneToThreeY;
  if (months <= 60) return MaturityBucket.ThreeToFiveY;
  return MaturityBucket.GreaterThan5Y;
};

const addContractualFundingPosition = (
  state: BankState,
  config: SimulationConfig,
  productType: ProductType,
  amount: number,
  rate: number,
  tenorMonths: number
): void => {
  const issued = Math.max(0, amount);
  if (issued <= 0) return;
  let line = findProductPosition(state.financial.balanceSheet, productType);
  if (!line) {
    line = createPosition(config, {
      productType,
      balance: 0,
      interestRate: rate,
      maturityBucket: maturityBucketForMonths(tenorMonths),
    });
    state.financial.balanceSheet.items.push(line);
  }
  const openingBalance = Math.max(0, line.balance);
  genericFundingBuckets(state, productType).push({
    tenorMonths,
    monthsToMaturity: tenorMonths,
    notional: issued,
    rate,
  });
  line.balance = openingBalance + issued;
  line.interestRate = blendRate(openingBalance, line.interestRate, issued, rate);
  if (PRODUCTS[productType].regulatory.capital === 'tier2OwnFunds') {
    state.financial.capital.tier2 = (state.financial.capital.tier2 ?? 0) + issued;
  }
};

const capitalMarketsPricingLabel = (book: CapitalMarketsBookbuildResult): string =>
  book.pricingKind === 'discount'
    ? `${((book.clearingDiscount ?? 0) * 100).toFixed(1)}% discount`
    : `${(book.clearingSpreadBps ?? 0).toFixed(0)}bp spread`;

const settleCapitalMarketsBookbuild = (
  state: BankState,
  config: SimulationConfig,
  book: CapitalMarketsBookbuildResult,
  events: SimulationEvent[]
): void => {
  state.capitalMarkets ??= { transactions: [] };
  state.capitalMarkets.transactions.push({
    ...book,
    step: state.time.step,
    date: state.time.date.toISOString(),
  });

  const definition = getCapitalMarketsInstrument(book.instrument);
  const instrumentLabel = definition.label;
  if (book.executedAmount <= 0) {
    const reason = book.marketAccessBlockReason ?? (book.status === 'failed-price'
      ? 'management price limit was inside the clearing level'
      : 'insufficient market demand');
    events.push(createEvent(
      'warning',
      `${instrumentLabel} bookbuild failed: ${reason}; demand ${(book.demandAmount / 1e6).toFixed(0)}m for target ${(book.targetAmount / 1e6).toFixed(0)}m`,
      ['capital','funding','market']
    ));
    return;
  }

  const cash = findItem(state.financial.balanceSheet, AssetProductType.CashReserves);
  if (!cash) return;

  if (definition.settlement.kind === 'cet1') {
    ensureEquityMarketState(state, config);
    state.financial.capital.cet1 += book.netProceeds;
    cash.balance += book.netProceeds;
    const issuePrice = Math.max(1e-6, book.issuePrice ?? state.equityMarket.sharePrice);
    state.equityMarket.sharesOutstanding += book.grossProceeds / issuePrice;
    state.equityMarket.marketCap = state.equityMarket.sharePrice * state.equityMarket.sharesOutstanding;
  } else if (definition.settlement.kind === 'at1') {
    const oldBalance = Math.max(0, state.financial.capital.at1);
    const oldCoupon = state.capitalMarkets.at1CouponRateAnnual ?? config.riskLimits.capitalPolicy.at1CouponRateAnnual;
    const newCoupon = Math.max(
      0,
      (book.marketReferenceRate ?? state.market.riskFreeLong) + (book.clearingSpreadBps ?? 0) / 10000
    );
    state.financial.capital.at1 += book.netProceeds;
    cash.balance += book.netProceeds;
    state.capitalMarkets.at1CouponRateAnnual = blendRate(oldBalance, oldCoupon, book.netProceeds, newCoupon);
  } else {
    const rate = Math.max(
      0,
      (book.marketReferenceRate ?? state.market.riskFreeLong) + (book.clearingSpreadBps ?? 0) / 10000
    );
    const tenor = Math.max(1, Math.round(book.tenorMonths ?? definition.defaultTenorMonths ?? 12));
    addContractualFundingPosition(
      state,
      config,
      definition.settlement.productType,
      book.executedAmount,
      rate,
      tenor
    );
    cash.balance += book.executedAmount;
  }

  events.push(createEvent(
    book.status === 'partial' ? 'warning' : 'info',
    `${instrumentLabel} bookbuild ${book.status}: target ${(book.targetAmount / 1e6).toFixed(0)}m, demand ${(book.demandAmount / 1e6).toFixed(0)}m (${book.coverageRatio.toFixed(2)}x), executed ${(book.executedAmount / 1e6).toFixed(0)}m at ${capitalMarketsPricingLabel(book)}`,
    ['capital','funding','market']
  ));
};

// Earlier saves only tracked the aggregate pledge, which may already have
// shrunk with gilt redemptions. Restore cover before players can sell or draw.
const restoreBoePledges = (state: BankState, config: SimulationConfig) => {
  const loans = state.fundingLadders[LiabilityProductType.BankOfEnglandFunding];
  if (!loans?.some(loan => loan.pledgedGilts === undefined)) return;
  const gilts = findItem(state.financial.balanceSheet, AssetProductType.Gilts);
  if (!gilts) return;
  // Keep a larger recorded aggregate if an earlier haircut was stricter.
  const recorded = gilts.encumbrance.encumberedAmount;
  const debt = sumFundingNotional(loans);
  const coverRatio = Math.max(1 / (1 - boeHaircut(state, config)), debt > 0 ? recorded / debt : 0);
  for (const loan of loans) loan.pledgedGilts ??= loan.notional * coverRatio;
  gilts.encumbrance.encumberedAmount = requiredBoePledge(state, config);
};

// Only unrelated encumbrances run off with the gilt book. Reallocate the
// surviving drawings to replacement gilts after redemption. If there are too
// few gilts, repay the uncovered fraction of each drawing with cash.
const settleBoeCollateral = (state: BankState, events: SimulationEvent[]) => {
  const product = LiabilityProductType.BankOfEnglandFunding;
  const loans = state.fundingLadders[product];
  const gilts = findItem(state.financial.balanceSheet, AssetProductType.Gilts);
  const line = findItem(state.financial.balanceSheet, product);
  if (!loans?.length || !gilts || !line) return;
  const required = loans.reduce((sum, loan) => sum + loan.pledgedGilts!, 0);
  const free = Math.max(0, gilts.balance - gilts.encumbrance.encumberedAmount);
  if (required > free + 1e-6) {
    const total = sumFundingNotional(loans);
    const paid = applyCashOutflowOrFail(state, total * (1 - free / required), events);
    const remaining = 1 - paid / total;
    for (const loan of loans) {
      loan.notional *= remaining;
      loan.pledgedGilts! *= remaining;
    }
    events.push(createEvent('warning', `BoE collateral shortfall: repaid £${(paid / 1e6).toFixed(2)}m of secured funding.`, ['funding', 'liquidity']));
  }
  const surviving = loans.filter(loan => loan.notional > 0);
  state.fundingLadders[product] = surviving;
  line.balance = sumFundingNotional(surviving);
  line.interestRate = weightedFundingRateFromBuckets(surviving, 0);
  for (const loan of surviving) {
    gilts.encumbrance.encumberedAmount += Math.min(loan.pledgedGilts!, Math.max(0, gilts.balance - gilts.encumbrance.encumberedAmount));
    gilts.encumbrance.remainingMonths = Math.max(gilts.encumbrance.remainingMonths ?? 0, loan.monthsToMaturity);
  }
};

const applyBoeFunding = (state: BankState, config: SimulationConfig, facility: 'STR'|'ILTR', amount: number, events: SimulationEvent[]): void => {
  const requested = Math.max(0, amount);
  if (!requested) return;
  const cash = findItem(state.financial.balanceSheet, AssetProductType.CashReserves);
  const gilts = findItem(state.financial.balanceSheet, AssetProductType.Gilts);
  if (!cash || !gilts) return;

  const policy = config.behaviour.boeFunding;
  const haircut = boeHaircut(state, config);
  const unencumbered = Math.max(0, gilts.balance - (gilts.encumbrance?.encumberedAmount ?? 0));
  const collateralCapacity = unencumbered * (1 - haircut);
  const leverageCapacity = debtFundingHeadroom(state, config);
  const executable = Math.min(requested, collateralCapacity, leverageCapacity);

  if (executable <= 0) {
    const reason = collateralCapacity <= 0
      ? 'Bank of England drawing rejected: no unencumbered eligible gilt collateral.'
      : 'Bank of England drawing rejected: internal leverage headroom is exhausted.';
    events.push(createEvent('warning', reason));
    return;
  }
  if (executable + 1e-6 < requested) {
    const limit = collateralCapacity <= leverageCapacity ? 'eligible gilt collateral' : 'internal leverage headroom';
    events.push(createEvent(
      'warning',
      `${facility} drawing clipped from ${(requested / 1e6).toFixed(0)}m to ${(executable / 1e6).toFixed(0)}m by ${limit}.`,
      ['funding', 'capital'],
    ));
  }

  const tenor = facility === 'STR' ? (policy?.strTenorMonths ?? 1) : (policy?.iltrTenorMonths ?? 6);
  const spread = (facility === 'STR' ? (policy?.strSpreadBps ?? 0) : (policy?.iltrSpreadBps ?? 3)) / 10000;
  const rate = Math.max(0, state.market.baseRate + spread);
  const line = ensureLineItem(
    state,
    BalanceSheetSide.Liability,
    LiabilityProductType.BankOfEnglandFunding,
    'Bank of England Secured Funding',
    rate,
    config,
  );
  genericFundingBuckets(state, LiabilityProductType.BankOfEnglandFunding).push({
    tenorMonths: tenor,
    monthsToMaturity: tenor,
    notional: executable,
    pledgedGilts: executable / (1 - haircut),
    rate,
  });
  line.balance += executable;
  line.interestRate = blendRate(Math.max(0, line.balance - executable), line.interestRate, executable, rate);
  cash.balance += executable;

  gilts.encumbrance ??= { encumberedAmount: 0 };
  gilts.encumbrance.encumberedAmount = Math.min(
    gilts.balance,
    (gilts.encumbrance.encumberedAmount ?? 0) + executable / (1 - haircut),
  );
  gilts.encumbrance.remainingMonths = Math.max(gilts.encumbrance.remainingMonths ?? 0, tenor);
  events.push(createEvent(
    'info',
    `${facility} drawing ${executable.toFixed(2)} at ${(rate * 100).toFixed(2)}%, secured on gilts`,
    ['funding', 'liquidity'],
  ));
};

const stepContractualRetailFunding = (state: BankState, config: SimulationConfig, dtMonths: number, events: SimulationEvent[]): void => {
  const capitalMarketsContractualProducts = productTypesWithCapability('capitalMarketsFunding')
    .filter(productType => !hasCapability(productType, 'wholesaleFunding'));
  const products: ProductType[] = [
    LiabilityProductType.RetailTermDeposits,
    LiabilityProductType.BankOfEnglandFunding,
    ...capitalMarketsContractualProducts,
  ];
  for (const productType of products) {
    const buckets = genericFundingBuckets(state, productType);
    if (!buckets.length) continue;
    let matured = 0;
    const before = buckets.reduce((sum, bucket) => sum + bucket.notional, 0);
    const keep: ContractualMaturityBucket[] = [];
    for (const bucket of buckets) {
      const monthsToMaturity = bucket.monthsToMaturity - dtMonths;
      if (monthsToMaturity <= 0) matured += Math.max(0, bucket.notional);
      else keep.push({ ...bucket, monthsToMaturity });
    }
    state.fundingLadders[productType] = keep;
    if (matured <= 0) continue;
    const paid = applyCashOutflowOrFail(state, matured, events);
    const line = findItem(state.financial.balanceSheet, productType);
    if (line) line.balance = Math.max(0, (line.balance ?? before) - paid);
    if (PRODUCTS[productType].regulatory.capital === 'tier2OwnFunds') {
      state.financial.capital.tier2 = Math.max(0, (state.financial.capital.tier2 ?? 0) - paid);
    }
    if (productType === LiabilityProductType.BankOfEnglandFunding && paid < matured) {
      // A failed bank still owes unpaid principal and cannot release its pledge.
      const unpaid = 1 - paid / matured;
      for (const bucket of buckets) {
        if (bucket.monthsToMaturity <= dtMonths) keep.push({
          ...bucket, monthsToMaturity: 0, notional: bucket.notional * unpaid,
          pledgedGilts: bucket.pledgedGilts! * unpaid,
        });
      }
    }
    events.push(createEvent('info', `${PRODUCTS[productType]?.label ?? productType} matured ${paid.toFixed(2)}`, ['funding']));
  }
};

const applyEnterHedge = (
  state: BankState,
  config: SimulationConfig,
  action: EnterHedgeAction,
  events: SimulationEvent[]
): void => {
  const notional = Math.max(0, action.notional);
  if (notional <= 0) return;
  const maturityMonths = Math.max(1, Math.round(action.maturityMonths ?? 24));
  const fixedRate = Math.max(0, action.fixedRate);
  const nextIndex = state.financial.hedges.length + 1;
  const hedge: InterestRateHedge = {
    id: `hedge-${state.time.step}-${nextIndex}`,
    direction: action.direction,
    notional,
    fixedRate,
    maturityMonths,
    monthsRemaining: maturityMonths,
  };
  // Off-market fixed rates require fair-value upfront payment, not a free asset.
  hedge.fairValue = hedgeFairValue(hedge, state.market.riskFreeShort);
  const cash = findItem(state.financial.balanceSheet, AssetProductType.CashReserves);
  if (!cash || hedge.fairValue > cash.balance) { events.push(createEvent('warning', 'Hedge rejected: insufficient cash for its fair-value upfront payment.')); return; }
  cash.balance -= hedge.fairValue;
  state.financial.hedges.push(hedge);
  syncHedgeBalances(state, config);
  const carrySpread = Math.max(0, Math.abs(config.behaviour.irrbb?.hedgeCarrySpread ?? 0));
  events.push(
    createEvent(
      'info',
      `Entered hedge ${hedge.id}: ${hedge.direction}, ${notional.toFixed(2)} notional @ ${fixedRate.toFixed(4)} for ${maturityMonths}m (carry spread ${carrySpread.toFixed(4)})`
    )
  );
};

const applySetCapitalPolicy = (
  state: BankState,
  action: SetCapitalPolicyAction,
  events: SimulationEvent[]
): void => {
  if (!state.behaviour.capitalPolicy) {
    state.behaviour.capitalPolicy = {
      dividendPayoutRatio: 0,
      at1CouponMode: 'auto',
    };
  }
  const payout = clamp(action.dividendPayoutRatio, 0, 1);
  const mode = action.at1CouponMode ?? state.behaviour.capitalPolicy.at1CouponMode ?? 'auto';
  state.behaviour.capitalPolicy.dividendPayoutRatio = payout;
  state.behaviour.capitalPolicy.at1CouponMode = mode;
  events.push(
    createEvent(
      'info',
      `Capital policy updated: payout ${(payout * 100).toFixed(0)}%, AT1 coupon mode ${mode}`
    )
  );
};

const stepHedges = (
  state: BankState,
  config: SimulationConfig,
  dtMonths: number,
  dtYears: number,
  events: SimulationEvent[]
): number => {
  const hedges = state.financial.hedges;
  if (hedges.length === 0 || dtMonths <= 0 || dtYears <= 0) return 0;

  const floatRate = state.market.riskFreeShort;
  const carrySpread = Math.max(0, Math.abs(config.behaviour.irrbb?.hedgeCarrySpread ?? 0));
  let carry = 0;
  const active: InterestRateHedge[] = [];

  hedges.forEach((hedge) => {
    const signedRateDiff =
      hedge.direction === 'payFixedReceiveFloat'
        ? floatRate - hedge.fixedRate
        : hedge.fixedRate - floatRate;
    carry += hedge.notional * (signedRateDiff - carrySpread) * dtYears;

    const nextMonths = hedge.monthsRemaining - dtMonths;
    if (nextMonths > 0) {
      active.push({
        ...hedge,
        monthsRemaining: nextMonths,
      });
      return;
    }

    events.push(createEvent('info', `Hedge matured: ${hedge.id}`));
  });

  state.financial.hedges = active;
  return carry;
};

const applyBuySellAsset = (
  state: BankState,
  config: SimulationConfig,
  productType: AssetProductType,
  amountDelta: number,
  events: SimulationEvent[],
  tenorMonths?: number
): AssetTradeExecution | undefined => {
  const asset = findItem(state.financial.balanceSheet, productType);
  const cash = findItem(state.financial.balanceSheet, AssetProductType.CashReserves);
  if (!asset || !cash) return undefined;

  const product = PRODUCTS[productType];
  const requestedAmount = Math.abs(amountDelta);
  const side: 'buy' | 'sell' = amountDelta >= 0 ? 'buy' : 'sell';

  if (product?.behaviour?.isLoan) {
    const params = config.productParameters[productType];
    if (amountDelta >= 0) {
      const executed = upsertOriginationCohort({
        state,
        config,
        productType,
        principal: requestedAmount,
        annualInterestRate: asset.interestRate,
        annualPd: params.baseDefaultRate,
        lgd: params.lossGivenDefault,
      });
      if (executed + 1e-6 < requestedAmount) {
        events.push(createEvent('warning', `Insufficient cash to buy ${productType}: requested ${requestedAmount.toFixed(2)}, executed ${executed.toFixed(2)}`));
      }
      events.push(createEvent('info', `Bought ${productType}: +${executed.toFixed(2)}, cash -${executed.toFixed(2)}`));
      return { kind: 'assetTrade', productType, side, requestedAmount, executedAmount: executed, tenorMonths, executionRate: asset.interestRate };
    }
    const executed = applyExtraPrepayment({ state, productType, amount: requestedAmount });
    events.push(createEvent('info', `Sold ${productType}: -${executed.toFixed(2)}, cash +${executed.toFixed(2)}`));
    return { kind: 'assetTrade', productType, side, requestedAmount, executedAmount: executed, tenorMonths, executionRate: asset.interestRate };
  }

  const treasuryCapability = product?.capabilities.treasuryAsset;
  if (!treasuryCapability?.tradable) {
    events.push(createEvent('warning', `${product?.label ?? productType} is not directly tradable.`));
    return undefined;
  }

  if (amountDelta >= 0) {
    const executed = Math.min(requestedAmount, Math.max(0, cash.balance));
    if (asset.security) asset.security.amortisedCost = (asset.security.amortisedCost ?? asset.balance) + executed;
    asset.balance += executed;
    cash.balance -= executed;
    if (executed + 1e-6 < requestedAmount) {
      events.push(createEvent('warning', `Insufficient cash to buy ${productType}: requested ${requestedAmount.toFixed(2)}, executed ${executed.toFixed(2)}`));
    }
    events.push(createEvent('info', `Bought ${productType}: +${executed.toFixed(2)}, cash -${executed.toFixed(2)}`));
    return { kind: 'assetTrade', productType, side, requestedAmount, executedAmount: executed, tenorMonths };
  }

  const executed = Math.min(
    Math.max(0, asset.balance - (asset.encumbrance?.encumberedAmount ?? 0)),
    requestedAmount
  );
  if (asset.security && asset.balance > 0) {
    const security = asset.security;
    const fraction = executed / asset.balance;
    const cost = security.amortisedCost ?? asset.balance;
    if (security.classification === 'FVOCI') {
      security.pendingRecycling = (security.pendingRecycling ?? 0) + (asset.balance - cost + (security.lossAllowance ?? 0)) * fraction;
    }
    security.amortisedCost = cost * (1 - fraction);
    security.lossAllowance = (security.lossAllowance ?? 0) * (1 - fraction);
  }
  asset.balance -= executed;
  adjustCashOrFail(state, executed, events);
  events.push(createEvent('info', `Sold ${productType}: -${executed.toFixed(2)}, cash +${executed.toFixed(2)}`));
  return { kind: 'assetTrade', productType, side, requestedAmount, executedAmount: executed, tenorMonths };
};

/**
 * Ensures a balance-sheet line exists for a product type.
 *
 * Used for actions that create positions not present in the initial balance sheet (e.g. repo,
 * wholesale funding). Liquidity metadata is derived from the regulatory product classification.
 */
const ensureLineItem = (
  state: BankState,
  side: BalanceSheetSide,
  productType: ProductType,
  label: string,
  rate: number,
  config: SimulationConfig
): BalanceSheetItem => {
  const existing = findItem(state.financial.balanceSheet, productType);
  if (existing) return existing;
  const newItem: BalanceSheetItem = {
    side,
    productType,
    label,
    currency: Currency.GBP,
    balance: 0,
    interestRate: rate,
    maturityBucket: MaturityBucket.LessThan1Y,
    liquidityTag: liquidityTagForProduct(productType),
    encumbrance: { encumberedAmount: 0 },
    security: config.behaviour.securitiesAccounting?.defaultClassificationByProduct?.[productType]
      ? {
          classification:
            config.behaviour.securitiesAccounting.defaultClassificationByProduct[productType] ?? 'FVOCI',
          effectiveDurationYears:
            config.behaviour.securitiesAccounting.effectiveDurationYearsByProduct?.[productType] ?? 0,
          valuationReferenceYield: state.market.riskFreeLong,
        }
      : undefined,
  };
  state.financial.balanceSheet.items.push(newItem);
  return newItem;
};

const applyCounterpartyDefault = (
  shock: CounterpartyDefaultShock,
  extraLosses: Partial<Record<ProductType, number>>,
  events: SimulationEvent[]
): void => {
  // Accumulate losses so multiple defaults in a step add up.
  const existing = extraLosses[shock.productType] ?? 0;
  const loss = Math.max(0, shock.lossAmount);
  extraLosses[shock.productType] = existing + loss;
  events.push(
    createEvent('warning', `Counterparty default on ${shock.productType}: loss ${loss.toFixed(2)}`)
  );
};

export interface SecuritiesValuationResult {
  fvtplValuationImpact: number;
  fvociOciMovement: number;
  nonCashAdjustmentsByProduct: Partial<Record<ProductType, number>>;
}

const referenceSecurityYield = (state: BankState, item: BalanceSheetItem): number => {
  if (item.productType === AssetProductType.Gilts) return state.market.riskFreeLong;
  return state.market.riskFreeLong + state.market.creditSpread;
};

export const applySecuritiesValuation = (
  state: BankState,
  config: SimulationConfig,
  events: SimulationEvent[]
): SecuritiesValuationResult => {
  const result: SecuritiesValuationResult = {
    fvtplValuationImpact: 0,
    fvociOciMovement: 0,
    nonCashAdjustmentsByProduct: {},
  };
  const durationFallback = config.behaviour.securitiesAccounting?.effectiveDurationYearsByProduct ?? {};

  state.financial.balanceSheet.items
    .filter((item) => item.side === BalanceSheetSide.Asset && item.security !== undefined)
    .forEach((item) => {
      const security = item.security;
      if (!security) return;
      security.amortisedCost ??= item.balance;
      security.pendingRecycling = 0;

      // Month-zero saves from the previous public engine seeded gilts at
      // the five-year point. Use the long point on that same opening curve.
      if (state.time.step === 0 && item.productType === AssetProductType.Gilts &&
          security.valuationReferenceYield === state.market.giltCurve.yields.y5) {
        security.valuationReferenceYield = state.market.giltCurve.yields.y30;
      }
      const previousYield =
        Number.isFinite(security.valuationReferenceYield) && security.valuationReferenceYield > 0
          ? security.valuationReferenceYield
          : referenceSecurityYield(state, item);
      const currentYield = referenceSecurityYield(state, item);
      const duration = Math.max(
        0,
        security.effectiveDurationYears ??
          durationFallback[item.productType] ??
          0
      );
      const yieldDelta = currentYield - previousYield;
      const rawFairValueChange = -duration * yieldDelta * Math.max(0, item.balance);
      const nextBalance = Math.max(0, item.balance + rawFairValueChange);
      const recognizedFairValueChange = nextBalance - item.balance;

      if (security.classification === 'HTM') {
        security.valuationReferenceYield = currentYield;
        if (Math.abs(rawFairValueChange) > 1e-6) {
          events.push(
            createEvent(
              'info',
              `${item.label} (${security.classification}) latent fair value move ${rawFairValueChange.toFixed(2)}`
            )
          );
        }
        return;
      }

      item.balance = nextBalance;
      security.valuationReferenceYield = currentYield;
      if (security.classification === 'FVTPL') {
        result.fvtplValuationImpact += recognizedFairValueChange;
      } else if (security.classification === 'FVOCI') {
        result.fvociOciMovement += recognizedFairValueChange;
      }
      result.nonCashAdjustmentsByProduct[item.productType] =
        (result.nonCashAdjustmentsByProduct[item.productType] ?? 0) - recognizedFairValueChange;

      if (Math.abs(recognizedFairValueChange) > 1e-6) {
        events.push(
          createEvent(
            'info',
            `${item.label} (${security.classification}) fair value move ${recognizedFairValueChange.toFixed(2)}`
          )
        );
      }
    });

  return result;
};

export interface ShockApplicationResult {
  pdMultiplier: number;
  lgdMultiplier: number;
  rolloverAccessMultiplier: number;
  rolloverSpreadBps: number;
  extraLosses: Partial<Record<ProductType, number>>;
}

/**
 * Applies a set of exogenous shocks to the state.
 *
 * Shocks can:
 * - move market prices/spreads,
 * - change risk multipliers (PD/LGD, LCR outflows),
 * - record one-off losses to be recognised later.
 */
export const applyShocks = (
  state: BankState,
  config: SimulationConfig,
  shocks: Shock[],
  events: SimulationEvent[]
): ShockApplicationResult => {
  const extraLosses: Partial<Record<ProductType, number>> = {};

  const pdMultiplier: Ref<number> = { value: 1 };
  const lgdMultiplier: Ref<number> = { value: 1 };
  const rolloverAccessMultiplier: Ref<number> = { value: 1 };
  const rolloverSpreadBps: Ref<number> = { value: 0 };

  const shockContext: ShockContext = {
    state,
    config,
    events,
    pdMultiplier,
    lgdMultiplier,
    rolloverAccessMultiplier,
    rolloverSpreadBps,
    extraLosses,
  };

  shocks.forEach((shock) => dispatchShock(shock, shockContext));

  return {
    pdMultiplier: pdMultiplier.value,
    lgdMultiplier: lgdMultiplier.value,
    rolloverAccessMultiplier: rolloverAccessMultiplier.value,
    rolloverSpreadBps: rolloverSpreadBps.value,
    extraLosses,
  };
};

/**
 * Applies player actions after shocks.
 *
 * This is where the user actively manages the balance sheet (repricing, funding, asset trades).
 */
export const applyActions = (
  state: BankState,
  config: SimulationConfig,
  actions: PlayerAction[],
  events: SimulationEvent[]
): StepExecutionResult => {
  ensureFundingLadders(state, config);
  const executions = createEmptyStepExecutionResult();
  const at1CouponModeForPeriod = actions.reduce<'auto' | 'pay' | 'skip'>(
    (mode, action) => action.type === 'setCapitalPolicy' && action.at1CouponMode !== undefined
      ? action.at1CouponMode
      : mode,
    state.behaviour.capitalPolicy?.at1CouponMode ?? 'auto',
  );
  const actionContext: ActionContext = { state, config, events, executions, at1CouponModeForPeriod };
  actions.forEach(action => {
    if (Object.values(action).some(v => typeof v === 'number' && !Number.isFinite(v)) || ('amount' in action && action.amount < 0) || ('notional' in action && action.notional < 0)) {
      events.push(createEvent('warning', 'Invalid transaction amount or rate. Action rejected.'));
      return;
    }
    dispatchAction(action, actionContext);
  });
  return executions;
};

export interface FundingLifecycleResult {
  maturingNotional: number;
  refinancedNotional: number;
  shortfallNotional: number;
  weightedRefinanceRate: number;
  effectiveAccess: number;
}

export const stepFundingLadders = (
  state: BankState,
  config: SimulationConfig,
  dtMonths: number,
  shockEffects: Pick<ShockApplicationResult, 'rolloverAccessMultiplier' | 'rolloverSpreadBps'>,
  events: SimulationEvent[]
): FundingLifecycleResult => {
  ensureFundingLadders(state, config);

  const params = config.behaviour.fundingLadder;
  const rolloverAccessBase = params?.rolloverAccessBase ?? 0.95;
  const rolloverAccessMin = params?.rolloverAccessMin ?? 0.45;
  const spreadSensitivity = params?.spreadSensitivity ?? 0;
  const liquidityStressPenalty = params?.liquidityStressPenalty ?? 0;
  const franchiseSpreadSensitivity = params?.franchiseSpreadSensitivity ?? 0;
  const capitalSpreadSensitivity = params?.capitalSpreadSensitivity ?? 0;
  const confidenceSpreadSensitivity = params?.confidenceSpreadSensitivity ?? 0;
  const accessCliffMidpoint = params?.accessCliffMidpoint ?? 0.4;
  const accessCliffSlope = Math.max(0.1, params?.accessCliffSlope ?? 6.5);
  const accessFloorMultiplier = clamp(params?.accessFloorMultiplier ?? 0.55, 0.1, 1);
  const confidenceImpact = getConfidenceStateImpact(state, config);

  let maturingNotional = 0;
  let refinancedNotional = 0;
  let shortfallNotional = 0;
  let weightedRefinanceRateNumerator = 0;
  let weightedAccessNumerator = 0;

  FUNDING_PRODUCTS.forEach((productType) => {
    const buckets = getFundingLadderBuckets(state, productType);
    const surviving: ContractualMaturityBucket[] = [];
    let productMaturing = 0;

    buckets.forEach((bucket) => {
      const nextMonths = bucket.monthsToMaturity - dtMonths;
      if (nextMonths <= 0) {
        productMaturing += Math.max(0, bucket.notional);
        return;
      }
      surviving.push({
        ...bucket,
        monthsToMaturity: nextMonths,
      });
    });
    state.fundingLadders[productType] = surviving;

    if (productMaturing <= 0) {
      syncFundingLineFromLadder(state, config, productType);
      return;
    }

    maturingNotional += productMaturing;

    const baseSpread =
      productType === LiabilityProductType.WholesaleFundingST
        ? state.market.wholesaleFundingSpread
        : state.market.seniorDebtSpread;
    const marketPenalty = Math.max(0, baseSpread) * spreadSensitivity;
    const liquidityPenalty =
      state.risk.riskMetrics.lcr < 1 ? liquidityStressPenalty * Math.max(0, 1 - state.risk.riskMetrics.lcr) : 0;
    const franchisePenalty = Math.max(0, 0.8 - clamp(state.behaviour.depositFranchiseStrength, 0, 1));
    const capitalPenalty = Math.max(0, config.riskLimits.minCet1Ratio - state.risk.riskMetrics.cet1Ratio);
    const confidenceStress =
      (state.risk.riskMetrics.fundingStressIndex ?? 0) +
      franchisePenalty +
      Math.max(0, 1 - (state.risk.riskMetrics.depositQualityIndex ?? 1)) +
      capitalPenalty * 8;
    const endogenousSpreadPenalty =
      franchisePenalty * franchiseSpreadSensitivity +
      capitalPenalty * capitalSpreadSensitivity +
      confidenceStress * confidenceSpreadSensitivity;
    const stressedAccess = rolloverAccessBase * clamp(shockEffects.rolloverAccessMultiplier, 0, 2);
    const preCliffAccess = clamp(
      stressedAccess - marketPenalty - liquidityPenalty - confidenceStress * (liquidityStressPenalty * 0.4),
      rolloverAccessMin,
      1
    );
    const cliffMultiplier = 1 / (1 + simulationMath.exp(accessCliffSlope * (confidenceStress - accessCliffMidpoint)));
    const accessFloor = rolloverAccessMin * accessFloorMultiplier;
    const confidenceAdjustedAccess =
      (preCliffAccess * cliffMultiplier + accessFloor * (1 - cliffMultiplier)) * confidenceImpact.accessMultiplier;
    const confidenceAccessFloor = accessFloor * confidenceImpact.accessMultiplier;
    const access = clamp(confidenceAdjustedAccess, confidenceAccessFloor, 1);

    const refinanced = productMaturing * access;
    const shortfall = productMaturing - refinanced;
    refinancedNotional += refinanced;
    shortfallNotional += shortfall;
    weightedAccessNumerator += productMaturing * access;

    if (refinanced > 0) {
      const riskFree =
        productType === LiabilityProductType.WholesaleFundingST
          ? state.market.riskFreeShort
          : state.market.riskFreeLong;
      const spreadPenalty = Math.max(0, 1 - access) * 0.005;
      const stressedSpread = Math.max(0, shockEffects.rolloverSpreadBps / 10000);
      const confidenceSpreadPenalty = confidenceImpact.spreadPenaltyBps / 10000;
      const refinanceRate = Math.max(
        0,
        riskFree + baseSpread + stressedSpread + spreadPenalty + endogenousSpreadPenalty + confidenceSpreadPenalty
      );
      const tenorMonths = getDefaultRefinanceTenorMonths(config, productType);
      addFundingBucket(state, productType, refinanced, refinanceRate, tenorMonths);
      weightedRefinanceRateNumerator += refinanced * refinanceRate;
      adjustCashOrFail(state, refinanced, events);
      if (productType === LiabilityProductType.WholesaleFundingST) {
        state.market.wholesaleFundingSpread = Math.max(0, state.market.wholesaleFundingSpread + endogenousSpreadPenalty * 0.35);
      } else {
        state.market.seniorDebtSpread = Math.max(0, state.market.seniorDebtSpread + endogenousSpreadPenalty * 0.35);
      }
    }

    const paid = applyCashOutflowOrFail(state, productMaturing, events);
    const unpaid = Math.max(0, productMaturing - paid);
    if (unpaid > 0) {
      const overdueRate = Math.max(0, (productType === LiabilityProductType.WholesaleFundingST
        ? state.market.riskFreeShort
        : state.market.riskFreeLong) + baseSpread + 0.05);
      addFundingBucket(state, productType, unpaid, overdueRate, 1);
      events.push(
        createEvent('error', `${productType} maturity payment shortfall ${unpaid.toFixed(2)} (rolled as overdue)`)
      );
    }

    if (refinanced > 0) {
      events.push(
        createEvent(
          'warning',
          `${productType} rollover: matured ${productMaturing.toFixed(2)}, refinanced ${refinanced.toFixed(
            2
          )}, paid ${paid.toFixed(2)}, shortfall ${shortfall.toFixed(2)}, confidence stress ${confidenceStress.toFixed(
            2
          )}, state ${confidenceImpact.state}`,
          ['funding', 'capital']
        )
      );
    } else {
      events.push(createEvent('warning', `${productType} rollover failed: matured ${productMaturing.toFixed(2)}, no market access`));
    }

    syncFundingLineFromLadder(state, config, productType);
  });

  const weightedRefinanceRate =
    refinancedNotional > 0 ? weightedRefinanceRateNumerator / refinancedNotional : 0;
  const effectiveAccess = maturingNotional > 0 ? weightedAccessNumerator / maturingNotional : 1;
  return {
    maturingNotional,
    refinancedNotional,
    shortfallNotional,
    weightedRefinanceRate,
    effectiveAccess,
  };
};

const RETAIL_DEPOSIT_PRODUCTS = customerDepositProductsForBenchmark('retailCurrentAccount');
const CORPORATE_DEPOSIT_PRODUCTS = customerDepositProductsForBenchmark('corporateDeposit');
const MORTGAGE_BENCHMARK_PRODUCT = requireLoanProductForBenchmark('mortgage');
const CORPORATE_LOAN_BENCHMARK_PRODUCT = requireLoanProductForBenchmark('corporate');

const weightedOfferedRate = (state: BankState, products: readonly ProductType[]): number => {
  const rows = state.financial.balanceSheet.items.filter((item) =>
    products.includes(item.productType)
  );
  const total = rows.reduce((sum, row) => sum + Math.max(0, row.balance), 0);
  if (total <= 0) return 0;
  return rows.reduce((sum, row) => sum + Math.max(0, row.balance) * row.interestRate, 0) / total;
};

const stepCompetitorReaction = (
  state: BankState,
  config: SimulationConfig,
  dtMonths: number,
  events: SimulationEvent[]
): void => {
  if (dtMonths <= 0) return;
  const metrics = state.risk.riskMetrics;
  const global = config.global;

  const stressIndex =
    Math.max(0, 1 - Math.min(1, metrics.lcr)) +
    Math.max(0, 1 - Math.min(1, metrics.nsfr)) +
    Math.max(0, 1 - (metrics.fundingConfidenceScore ?? 1)) +
    Math.max(0, 0.8 - state.behaviour.depositFranchiseStrength);
  const stressBoost = 1 + stressIndex * Math.max(0, global.competitorReactionStressBoost ?? 0.9);
  const meanReversion = clamp((global.competitorReactionMeanReversion ?? 0.03) * dtMonths, 0, 1);

  const retailTarget = weightedOfferedRate(state, RETAIL_DEPOSIT_PRODUCTS);
  const corporateTarget = weightedOfferedRate(state, CORPORATE_DEPOSIT_PRODUCTS);
  const mortgageOffer =
    findItem(state.financial.balanceSheet, MORTGAGE_BENCHMARK_PRODUCT)?.interestRate ??
    state.market.competitorMortgageRate;
  const corporateLoanRate =
    findItem(state.financial.balanceSheet, CORPORATE_LOAN_BENCHMARK_PRODUCT)?.interestRate ??
    (state.market.riskFreeLong + state.market.corporateLoanSpread);
  // Ignore quotes that cannot attract a borrower. Otherwise an extreme
  // offer can increase other banks' rates and the floating mortgage coupon.
  const marketableTarget = (product: ProductType, offer: number): number => {
    const market = getLoanBenchmarkRate(state, product);
    const sensitivity = config.behaviour.loanPipelineByProduct?.[product]?.pricingSensitivity ?? 20;
    return market + (offer - market) * extremePriceTakeUp(offer, market, sensitivity);
  };
  const mortgageTarget = marketableTarget(MORTGAGE_BENCHMARK_PRODUCT, mortgageOffer);
  const corporateSpreadTarget = Math.max(0,
    marketableTarget(CORPORATE_LOAN_BENCHMARK_PRODUCT, corporateLoanRate) - state.market.riskFreeLong);

  const retailAnchor = clamp(state.market.baseRate * 0.42, 0, 0.2);
  const corporateAnchor = clamp(retailAnchor + 0.004, 0, 0.2);
  const mortgageAnchor = clamp(state.market.riskFreeLong + state.market.mortgageSpread, 0, 0.25);
  const corporateSpreadAnchor = clamp(state.market.creditSpread + 0.012, 0.003, 0.2);

  const update = (current: number, target: number, speed: number, anchor: number): number => {
    const reaction = clamp(speed * dtMonths * stressBoost, 0, 1);
    const reacted = current + reaction * (target - current);
    return clamp(reacted + meanReversion * (anchor - reacted), 0, 0.4);
  };

  const oldRetail = state.market.competitorRetailCurrentAccountRate;
  const oldCorporate =
    state.market.competitorCorporateDepositRate ?? state.market.competitorRetailCurrentAccountRate;
  const oldMortgage = state.market.competitorMortgageRate;
  const oldCorporateSpread = state.market.corporateLoanSpread;

  state.market.competitorRetailCurrentAccountRate = update(
    oldRetail,
    retailTarget,
    global.competitorRetailCurrentAccountReactionSpeed ?? 0.12,
    retailAnchor
  );
  state.market.competitorCorporateDepositRate = update(
    oldCorporate,
    corporateTarget,
    global.competitorCorporateDepositReactionSpeed ?? 0.16,
    corporateAnchor
  );
  state.market.competitorMortgageRate = update(
    oldMortgage,
    mortgageTarget,
    global.competitorMortgageReactionSpeed ?? 0.08,
    mortgageAnchor
  );
  state.market.corporateLoanSpread = update(
    oldCorporateSpread,
    corporateSpreadTarget,
    global.competitorCorporateLoanSpreadReactionSpeed ?? 0.1,
    corporateSpreadAnchor
  );

  const maxChange = Math.max(
    Math.abs(state.market.competitorRetailCurrentAccountRate - oldRetail),
    Math.abs((state.market.competitorCorporateDepositRate ?? oldCorporate) - oldCorporate),
    Math.abs(state.market.competitorMortgageRate - oldMortgage),
    Math.abs(state.market.corporateLoanSpread - oldCorporateSpread)
  );
  const catchUp =
    Math.abs(retailTarget - state.market.competitorRetailCurrentAccountRate) <
      Math.abs(retailTarget - oldRetail) ||
    Math.abs(corporateTarget - (state.market.competitorCorporateDepositRate ?? oldCorporate)) <
      Math.abs(corporateTarget - oldCorporate) ||
    Math.abs(mortgageTarget - state.market.competitorMortgageRate) <
      Math.abs(mortgageTarget - oldMortgage) ||
    Math.abs(corporateSpreadTarget - state.market.corporateLoanSpread) <
      Math.abs(corporateSpreadTarget - oldCorporateSpread);
  if (maxChange >= 1e-4) {
    events.push(
      createEvent(
        'info',
        `${catchUp ? 'Market catches up: ' : ''}competitor reaction retail dep ${oldRetail.toFixed(4)}->${state.market.competitorRetailCurrentAccountRate.toFixed(4)}, mortgage ${oldMortgage.toFixed(4)}->${state.market.competitorMortgageRate.toFixed(4)}`
      )
    );
  }
};

const applyDepositMixMigration = (
  state: BankState,
  config: SimulationConfig,
  dtMonths: number,
  events: SimulationEvent[]
): void => {
  const segments: Array<{
    name: string;
    stable: LiabilityProductType;
    unstable: LiabilityProductType;
    competitorRate: number;
  }> = [
    {
      name: 'corporate',
      stable: LiabilityProductType.CorporateOperatingDeposits,
      unstable: LiabilityProductType.CorporateNonOperatingDeposits,
      competitorRate:
        state.market.competitorCorporateDepositRate ?? state.market.competitorRetailCurrentAccountRate,
    },
  ];

  segments.forEach((segment) => {
    const stableItem = findItem(state.financial.balanceSheet, segment.stable);
    const unstableItem = findItem(state.financial.balanceSheet, segment.unstable);
    if (!stableItem || !unstableItem) return;

    const offered =
      (stableItem.interestRate * Math.max(0, stableItem.balance) +
        unstableItem.interestRate * Math.max(0, unstableItem.balance)) /
      Math.max(1, Math.max(0, stableItem.balance) + Math.max(0, unstableItem.balance));
    const pressure = Math.max(0, segment.competitorRate - offered);
    if (pressure <= 0) return;

    const underpricingMonths =
      ((state.behaviour.depositUnderpricingMonths?.[segment.stable] ?? 0) +
        (state.behaviour.depositUnderpricingMonths?.[segment.unstable] ?? 0)) /
      2;
    const params = config.behaviour.depositByProduct?.[segment.stable];
    const migrationRate = params?.mixMigrationRate ?? 0.05;
    const durationSensitivity = params?.mixMigrationDurationSensitivity ?? 0.08;
    const shiftShare = clamp(
      migrationRate * pressure * (1 + durationSensitivity * underpricingMonths) * dtMonths,
      0,
      0.25
    );
    const amount = Math.max(0, stableItem.balance) * shiftShare;
    if (amount <= 0) return;

    stableItem.balance = Math.max(0, stableItem.balance - amount);
    unstableItem.balance += amount;

    if (!state.behaviour.depositStabilityIndex) {
      state.behaviour.depositStabilityIndex = {};
    }
    const stableIndex = state.behaviour.depositStabilityIndex[segment.stable] ?? 1;
    const unstableIndex = state.behaviour.depositStabilityIndex[segment.unstable] ?? 1;
    state.behaviour.depositStabilityIndex[segment.stable] = clamp(stableIndex - shiftShare * 0.15, 0.45, 1.05);
    state.behaviour.depositStabilityIndex[segment.unstable] = clamp(
      unstableIndex - shiftShare * 0.25,
      0.45,
      1.05
    );

    events.push(
      createEvent(
        'warning',
        `Deposit mix migration (${segment.name}): shifted ${amount.toFixed(2)} from stable to less-stable balances`
      )
    );
  });
};

export const applyDepositBehaviour = (
  state: BankState,
  config: SimulationConfig,
  dtMonths: number,
  events: SimulationEvent[]
): void => {
  if (!state.behaviour.depositRateLagMemory) {
    state.behaviour.depositRateLagMemory = {};
  }
  if (!state.behaviour.depositUnderpricingMonths) {
    state.behaviour.depositUnderpricingMonths = {};
  }
  if (!state.behaviour.depositStabilityIndex) {
    state.behaviour.depositStabilityIndex = {};
  }

  let franchiseDelta = 0;

  const depositItems = state.financial.balanceSheet.items
    .filter(
      (i) =>
        PRODUCTS[i.productType]?.behaviour?.affectsBehaviouralDepositFlow &&
        PRODUCTS[i.productType]?.behaviour?.isCustomerDeposit
    );
  // Franchise is one bank-wide index. Weight by opening balances so adding a
  // product line cannot multiply the speed of franchise damage or recovery.
  const totalOpeningDeposits = depositItems.reduce((sum, item) => sum + Math.max(0, item.balance), 0);
  depositItems.forEach((item) => {
      const meta = PRODUCTS[item.productType];
      const byProduct = config.behaviour.depositByProduct?.[item.productType];
      const competitor = meta.behaviour.isTermDeposit
        ? state.market.competitorTermDepositRate
        : meta.behaviour.depositSegment === 'corporate'
          ? state.market.competitorCorporateDepositRate ?? state.market.competitorRetailCurrentAccountRate
          : state.market.competitorRetailCurrentAccountRate;
      const passThroughLag = clamp(byProduct?.passThroughLag ?? 1, 0, 1);
      const laggedRateBefore = state.behaviour.depositRateLagMemory?.[item.productType] ?? item.interestRate;
      const laggedRate = laggedRateBefore + passThroughLag * (item.interestRate - laggedRateBefore);
      state.behaviour.depositRateLagMemory![item.productType] = laggedRate;

      const rel = laggedRate - competitor;
      const rateGap = Math.max(0, competitor - laggedRate);
      const underpricingBefore = state.behaviour.depositUnderpricingMonths?.[item.productType] ?? 0;
      const underpricingMonths =
        rateGap > 1e-9 ? underpricingBefore + dtMonths : Math.max(0, underpricingBefore - dtMonths * 0.5);
      state.behaviour.depositUnderpricingMonths![item.productType] = underpricingMonths;
      const policyGap = state.market.baseRate - competitor;
      const elasticity = config.productParameters[item.productType].volumeElasticityToRate;
      const baselineGrowth = byProduct?.baselineGrowthMonthly ?? config.behaviour.depositBaselineGrowthMonthly;
      const baseChurn = byProduct?.baseChurnMonthly ?? 0;
      const policyBeta = byProduct?.policyRateBeta ?? 0;
      const competitorSensitivity = byProduct?.competitorSensitivity ?? elasticity;
      const durationMultiplier = 1 + (byProduct?.underpricingDurationSensitivity ?? 0.08) * underpricingMonths;
      const convexPenalty = (byProduct?.underpricingConvexity ?? 18) * rateGap * rateGap * durationMultiplier;
      const reacquisitionDrag =
        1 -
        Math.max(0, 1 - clamp(state.behaviour.depositFranchiseStrength, 0, 1)) * (byProduct?.reacquisitionDrag ?? 0.35);

      let g = baselineGrowth - baseChurn + policyBeta * policyGap + competitorSensitivity * rel - convexPenalty;
      if (g > 0) {
        g *= clamp(reacquisitionDrag, 0.25, 1);
      }
      g = clamp(g, config.behaviour.minDepositGrowthPerStep, config.global.maxDepositGrowthPerStep);
      const growthFactor = Math.max(0, 1 + g * dtMonths);
      const before = item.balance;
      const desiredBalance = before * growthFactor;
      const rawDesiredDelta = desiredBalance - before;
      let desiredDelta = rawDesiredDelta;
      if (meta.behaviour.isTermDeposit) {
        // Fixed-term savings are a flow market, not a perpetually compounding stock.
        // At a market-rate offer, the neutral lock-up share is aligned to the opening retail mix;
        // only a deliberate pricing advantage should pull the bank materially toward term funding.
        const instantSavings = Math.max(0, findItem(state.financial.balanceSheet, LiabilityProductType.RetailCurrentAccounts)?.balance ?? 0);
        const rateAdvantage = laggedRate - competitor;
        const targetTermShare = clamp(0.18 + 5 * rateAdvantage, 0.05, 0.45);
        const targetTermStock = instantSavings * targetTermShare / Math.max(0.05, 1 - targetTermShare);
        const tenor = Math.max(6, state.behaviour.termDepositTenorMonths ?? 12);
        const acquisitionCapacity = targetTermStock / tenor * dtMonths * 1.25;
        const gapToTarget = Math.max(0, targetTermStock - before);
        desiredDelta = Math.min(gapToTarget, acquisitionCapacity);
      }
      if (desiredDelta >= 0) {
        item.balance = before + desiredDelta;
        adjustCashOrFail(state, desiredDelta, events);
        if (meta.behaviour.isTermDeposit && desiredDelta > 0) {
          const tenor = Math.max(6, state.behaviour.termDepositTenorMonths ?? 12);
          genericFundingBuckets(state, item.productType).push({ tenorMonths: tenor, monthsToMaturity: tenor, notional: desiredDelta, rate: item.interestRate });
        }
      } else {
        const requestedOutflow = -desiredDelta;
        const paidOutflow = applyCashOutflowOrFail(state, requestedOutflow, events);
        item.balance = before - paidOutflow;
        if (paidOutflow < requestedOutflow) {
          events.push(
            createEvent(
              'error',
              `Unmet deposit withdrawal demand for ${meta.label}: ${(requestedOutflow - paidOutflow).toFixed(2)}`
            )
          );
        }
      }

      const stabilityBefore = state.behaviour.depositStabilityIndex?.[item.productType] ?? 1;
      const stabilityDecay = (byProduct?.stabilityDecayRate ?? 0.5) * rateGap * durationMultiplier * dtMonths;
      const stabilityRecovery =
        (byProduct?.stabilityRecoveryRate ?? 0.05) * Math.max(0, laggedRate - competitor) * dtMonths;
      state.behaviour.depositStabilityIndex![item.productType] = clamp(
        stabilityBefore - stabilityDecay + stabilityRecovery,
        0.45,
        1.05
      );

      franchiseDelta += (totalOpeningDeposits > 0 ? Math.max(0, before) / totalOpeningDeposits : 0) * (
        -1 * (byProduct?.franchiseDecayRate ?? 0.5) * rateGap * durationMultiplier * dtMonths +
        (byProduct?.franchiseRecoveryRate ?? 0.03) * Math.max(0, laggedRate - competitor) * dtMonths);

      events.push(
        createEvent(
          'info',
          `Behaviour: ${meta.label} growth ${(growthFactor - 1).toFixed(4)} this step (lagged rate ${laggedRate.toFixed(
            4
          )}, underpricing ${underpricingMonths.toFixed(1)}m)`
        )
      );
    });

  applyDepositMixMigration(state, config, dtMonths, events);
  const franchiseBefore = state.behaviour.depositFranchiseStrength;
  state.behaviour.depositFranchiseStrength = clamp(franchiseBefore + franchiseDelta, 0, 1);
  if (Math.abs(state.behaviour.depositFranchiseStrength - franchiseBefore) >= 0.002) {
    events.push(
      createEvent(
        'warning',
        'Deposit franchise changed following pricing and customer activity.'
      )
    );
  }
};

export interface LoanBehaviourResult {
  demandNotional: number;
  approvedNotional: number;
  requestedDrawdown: number;
  originatedNotional: number;
  originatedByProduct: Partial<Record<ProductType, number>>;
  prepaidByProduct: Partial<Record<ProductType, number>>;
  cancelledNotional: number;
  selectionPressureNotional: number;
  selectionPressureIndex: number;
}

interface AdverseSelectionResult {
  annualPd: number;
  multiplier: number;
  ratePremium: number;
}

const calculateOriginationAdverseSelection = (args: {
  baseAnnualPd: number;
  offeredRate: number;
  benchmarkRate: number;
  adverseSelectionRatePremiumThreshold?: number;
  adverseSelectionPdSlope?: number;
  adverseSelectionMaxMultiplier?: number;
  underwritingTightness?: number;
  underwritingInteractionWeight?: number;
}): AdverseSelectionResult => {
  const baseAnnualPd = clamp(args.baseAnnualPd, 0, 0.999999);
  const ratePremium = Math.max(0, args.offeredRate - args.benchmarkRate);
  const threshold = Math.max(0, args.adverseSelectionRatePremiumThreshold ?? 0.005);
  const slope = Math.max(0, args.adverseSelectionPdSlope ?? 15);
  const maxMultiplier = Math.max(1, args.adverseSelectionMaxMultiplier ?? 2.5);
  const effectivePremium = Math.max(0, ratePremium - threshold);
  const baseMultiplier = 1 + slope * effectivePremium;
  const looseUnderwriting = 1 - clamp(args.underwritingTightness ?? 0, 0, 1);
  const interactionBoost =
    1 + Math.max(0, args.underwritingInteractionWeight ?? 1) * effectivePremium * 10 * looseUnderwriting;
  const multiplier = clamp(baseMultiplier * interactionBoost, 1, maxMultiplier);
  return {
    annualPd: clamp(baseAnnualPd * multiplier, 0, 0.999999),
    multiplier,
    ratePremium,
  };
};

export const applyLoanBehaviour = (
  state: BankState,
  config: SimulationConfig,
  dtMonths: number,
  events: SimulationEvent[],
  openingState: BankState = state,
): LoanBehaviourResult => {
  const result: LoanBehaviourResult = {
    demandNotional: 0,
    approvedNotional: 0,
    requestedDrawdown: 0,
    originatedNotional: 0,
    originatedByProduct: {},
    prepaidByProduct: {},
    cancelledNotional: 0,
    selectionPressureNotional: 0,
    selectionPressureIndex: 0,
  };
  const loanBaselineGrowth = config.behaviour.loanBaselineGrowthMonthly;

  state.financial.balanceSheet.items
    .filter(
      (i) =>
        PRODUCTS[i.productType]?.behaviour?.affectsBehaviouralLoanFlow &&
        PRODUCTS[i.productType]?.behaviour?.isLoan
    )
    .forEach((item) => {
      const productType = item.productType as AssetProductType;
      const meta = PRODUCTS[item.productType];
      const benchmark = getLoanBenchmarkRate(state, productType);
      const rel = item.interestRate - benchmark;
      const pricingGap = benchmark - item.interestRate;
      const elasticity = config.productParameters[item.productType].volumeElasticityToRate;
      const params = config.productParameters[item.productType];
      const underwritingTightness = clamp(state.behaviour.underwritingTightness?.[productType] ?? 0, 0, 1);
      const selectionAt = (bank: BankState, rate: number) => calculateOriginationAdverseSelection({
        baseAnnualPd: params.baseDefaultRate,
        offeredRate: rate,
        benchmarkRate: getLoanBenchmarkRate(bank, productType),
        adverseSelectionRatePremiumThreshold: params.adverseSelectionRatePremiumThreshold,
        adverseSelectionPdSlope: params.adverseSelectionPdSlope,
        adverseSelectionMaxMultiplier: params.adverseSelectionMaxMultiplier,
        underwritingTightness: bank.behaviour.underwritingTightness?.[productType] ?? 0,
        underwritingInteractionWeight:
          config.behaviour.creditRiskDynamics?.adverseSelection?.underwritingInteractionWeight,
      });
      const adverseSelection = selectionAt(state, item.interestRate);
      const pipelineParams = config.behaviour.loanPipelineByProduct?.[productType];

      if (pipelineParams) {
        const pipeline = ensureLoanPipelineState(state, productType);
        // Demand comes from an external addressable market rather than the bank's current book.
        // This prevents a shrinking portfolio from mechanically destroying its own future origination pool.
        const referenceMarketSize = Math.max(
          0,
          pipelineParams.referenceMarketSize ?? Math.max(0, item.balance)
        );
        const referenceBankShare = clamp(pipelineParams.referenceBankShare ?? 1, 0, 1);
        const neutralGdp = pipelineParams.neutralGdpGrowthMonthly ?? 0.0015;
        const neutralUnemployment = pipelineParams.neutralUnemploymentRate ?? 0.045;
        const neutralBorrowerRate = pipelineParams.neutralBorrowerRate ?? benchmark;
        const neutralCreditSpread = pipelineParams.neutralCreditSpread ?? 0.012;
        const macroMarketMultiplier = clamp(
          1 +
            (pipelineParams.gdpMarketSensitivity ?? pipelineParams.macroSensitivity) *
              (state.market.gdpGrowthMoM - neutralGdp) -
            (pipelineParams.unemploymentMarketSensitivity ?? 0) *
              (state.market.unemploymentRate - neutralUnemployment) -
            (pipelineParams.borrowingCostMarketSensitivity ?? 0) *
              (benchmark - neutralBorrowerRate) -
            (pipelineParams.creditSpreadMarketSensitivity ?? 0) *
              (state.market.creditSpread - neutralCreditSpread),
          pipelineParams.minAddressableMarketMultiplier ?? 0.5,
          pipelineParams.maxAddressableMarketMultiplier ?? 1.5
        );
        const addressableMarket = referenceMarketSize * macroMarketMultiplier;
        const neutralBankOpportunity = addressableMarket * referenceBankShare;
        const rawPricingCapture = clamp(1 + pipelineParams.pricingSensitivity * pricingGap, 0, 2.5);
        // In a contracting credit market, a cheap offer can win share but cannot create aggregate demand.
        const pricingCapture = rawPricingCapture <= 1
          ? rawPricingCapture
          : 1 + (rawPricingCapture - 1) * Math.min(1, macroMarketMultiplier);
        const ltvDemandMultiplier = productType === AssetProductType.Mortgages ? clamp(1 + ((state.behaviour.mortgagePolicy?.maxLtv ?? .85) - .85) * 1.5, .75, 1.2) : 1;
        const demand = neutralBankOpportunity * pipelineParams.baseDemandRateMonthly * dtMonths * pricingCapture * ltvDemandMultiplier;

        const approvalRate = clamp(
          pipelineParams.baseApprovalRate +
            0.2 * pricingGap -
            pipelineParams.underwritingSensitivity * underwritingTightness,
          0,
          1
        );
        const approved = demand * approvalRate;

        const offerAt = (bank: BankState, notional: number, rate: number, annualPd: number): LoanCommitment => ({
          notional, remainingMonths: OFFER_VALIDITY_MONTHS, annualInterestRate: rate,
          annualPd, lgd: params.lossGivenDefault,
          ...(productType === AssetProductType.Mortgages ? {
            maxLtv: bank.behaviour.mortgagePolicy?.maxLtv ?? 0.85,
            fixedPeriodMonths: bank.behaviour.mortgagePolicy?.fixedPeriodMonths ?? 24,
          } : {}),
        });
        // Older saves only have an aggregate. Freeze its last known terms
        // before the incoming player decisions can change them.
        let opening = pipeline.offers ?? [];
        if (!opening.length && pipeline.committedNotional > 0) {
          const lastRate = findItem(openingState.financial.balanceSheet, productType)?.interestRate ?? benchmark;
          opening = [offerAt(openingState, pipeline.committedNotional, lastRate, selectionAt(openingState, lastRate).annualPd)];
        }
        const availableCash = Math.max(0, findItem(state.financial.balanceSheet, AssetProductType.CashReserves)?.balance ?? 0);
        let excessRisk = 0;
        const { offers, requestedDrawdown, originated, cancelled } = settleLoanCommitments(
          opening, offerAt(state, approved, item.interestRate, adverseSelection.annualPd),
          pipelineParams, dtMonths, availableCash, (offer, principal) => {
            const funded = upsertOriginationCohort({
              state, config, productType, principal, annualInterestRate: offer.annualInterestRate,
              annualPd: offer.annualPd, lgd: offer.lgd, maxLtv: offer.maxLtv, fixedPeriodMonths: offer.fixedPeriodMonths,
            });
            if (params.baseDefaultRate > 0) excessRisk += funded * Math.max(0, offer.annualPd / params.baseDefaultRate - 1);
            return funded;
          }
        );
        pipeline.demandNotional = demand;
        pipeline.approvedNotional = approved;
        pipeline.offers = offers;
        pipeline.committedNotional = offers.reduce((sum, offer) => sum + offer.notional, 0);

        result.demandNotional += demand;
        result.approvedNotional += approved;
        result.requestedDrawdown += requestedDrawdown;
        result.originatedNotional += originated;
        result.originatedByProduct[productType] = (result.originatedByProduct[productType] ?? 0) + originated;
        result.cancelledNotional += cancelled;
        result.selectionPressureNotional += excessRisk;

        if (originated + 1e-6 < requestedDrawdown) {
          events.push(createEvent('warning',
            `Pipeline drawdown constrained for ${meta.label}: requested ${requestedDrawdown.toFixed(2)}, executed ${originated.toFixed(2)}`));
        }
        if (originated > 0 && excessRisk > originated * 1e-9) {
          events.push(createEvent('warning',
            `Adverse selection ${meta.label}: approved pricing and underwriting drive PD x${(1 + excessRisk / originated).toFixed(2)} on new originations`));
        }

        events.push(
          createEvent(
            'info',
            `Pipeline ${meta.label}: demand ${demand.toFixed(2)}, approved ${approved.toFixed(2)}, drawdown ${originated.toFixed(2)}, committed ${pipeline.committedNotional.toFixed(2)}`
          )
        );
        return;
      }

      // Fallback to legacy direct balance growth if no pipeline parameters are configured.
      let g = loanBaselineGrowth + elasticity * rel;
      g = clamp(g, config.behaviour.minLoanGrowthPerStep, config.global.maxLoanGrowthPerStep);
      const growthFactor = Math.max(0, 1 + g * dtMonths);
      const before = item.balance;
      const desiredBalance = before * growthFactor;
      const delta = desiredBalance - before;

      if (delta > 0) {
        const availableCash = Math.max(
          0,
          findItem(state.financial.balanceSheet, AssetProductType.CashReserves)?.balance ?? 0
        );
        const requested = Math.min(delta, availableCash);
        const executed = upsertOriginationCohort({
          state,
          config,
          productType,
          principal: requested,
          annualInterestRate: item.interestRate,
          annualPd: adverseSelection.annualPd,
          lgd: params.lossGivenDefault,
        });
        result.originatedNotional += executed;
        result.originatedByProduct[productType] = (result.originatedByProduct[productType] ?? 0) + executed;
        result.selectionPressureNotional +=
          executed * Math.max(0, adverseSelection.multiplier - 1);
        if (executed + 1e-6 < requested) {
          events.push(
            createEvent(
              'warning',
              `Insufficient cash to originate ${meta.label}: requested ${requested.toFixed(2)}, executed ${executed.toFixed(2)}`
            )
          );
        }
        if (executed > 0 && adverseSelection.multiplier > 1 + 1e-9) {
          events.push(
            createEvent(
              'warning',
              `Adverse selection ${meta.label}: pricing premium ${(adverseSelection.ratePremium * 10000).toFixed(0)}bps and underwriting ${(underwritingTightness * 100).toFixed(0)}% drive PD x${adverseSelection.multiplier.toFixed(2)} on new originations`
            )
          );
        }
      } else if (delta < 0) {
        const prepaid = applyExtraPrepayment({ state, productType: item.productType, amount: Math.abs(delta) });
        result.prepaidByProduct[productType] = (result.prepaidByProduct[productType] ?? 0) + prepaid;
      }
      events.push(
        createEvent('info', `Behaviour: ${meta.label} growth ${(growthFactor - 1).toFixed(4)} this step`)
      );
    });

  result.selectionPressureIndex =
    result.originatedNotional > 0 ? result.selectionPressureNotional / result.originatedNotional : 0;
  const selectionPressureEventThreshold =
    config.behaviour.creditRiskDynamics?.adverseSelection?.selectionPressureEventThreshold ?? 0.03;
  if (result.selectionPressureIndex >= selectionPressureEventThreshold) {
    events.push(
      createEvent(
        'warning',
        `Selection pressure elevated: ${result.selectionPressureIndex.toFixed(3)} excess PD load on new production`,
        ['loans', 'credit']
      )
    );
  }

  return result;
};

export interface PnLAccrualResult {
  assets: BalanceSheetItem[];
  liabilities: BalanceSheetItem[];
  interestIncome: number;
  interestExpense: number;
  interestIncomeByProduct: Partial<Record<ProductType, number>>;
  interestExpenseByProduct: Partial<Record<ProductType, number>>;
}

/**
 * Accrues interest income/expense for the period using simple interest.
 *
 * This is a deliberately simplified P&L model: there is no compounding, amortisation,
 * payment timing, or mark-to-market.
 */
export const accruePnL = (state: BankState, dtYears: number): PnLAccrualResult => {
  const assets = state.financial.balanceSheet.items.filter((i) => i.side === BalanceSheetSide.Asset);
  const liabilities = state.financial.balanceSheet.items.filter((i) => i.side === BalanceSheetSide.Liability);
  const interestIncomeByProduct: Partial<Record<ProductType, number>> = {};
  const interestExpenseByProduct: Partial<Record<ProductType, number>> = {};
  const interestIncome = assets
    .filter((a) => !PRODUCTS[a.productType]?.behaviour?.isLoan)
    .reduce((sum, a) => {
      const income = (a.security?.amortisedCost ?? a.balance) * a.interestRate * dtYears;
      interestIncomeByProduct[a.productType] = (interestIncomeByProduct[a.productType] ?? 0) + income;
      return sum + income;
    }, 0);
  const interestExpense = liabilities.reduce((sum, liability) => {
    const buckets = state.fundingLadders[liability.productType] ?? [];
    if (buckets.length === 0) {
      const expense = liability.balance * liability.interestRate * dtYears;
      interestExpenseByProduct[liability.productType] = (interestExpenseByProduct[liability.productType] ?? 0) + expense;
      return sum + expense;
    }

    const contractualNotional = buckets.reduce(
      (bucketSum, bucket) => bucketSum + Math.max(0, bucket.notional),
      0
    );
    const fundedBalance = Math.max(0, liability.balance);
    const coveredNotional = Math.min(fundedBalance, contractualNotional);
    const contractualScale = contractualNotional > 0 ? coveredNotional / contractualNotional : 0;
    const contractualExpense = buckets.reduce(
      (bucketSum, bucket) =>
        bucketSum +
        Math.max(0, bucket.notional) * contractualScale * Math.max(0, bucket.rate) * dtYears,
      0
    );
    const unbucketedBalance = Math.max(0, fundedBalance - coveredNotional);

    const expense = contractualExpense + unbucketedBalance * liability.interestRate * dtYears;
    interestExpenseByProduct[liability.productType] = (interestExpenseByProduct[liability.productType] ?? 0) + expense;
    return sum + expense;
  }, 0);

  return { assets, liabilities, interestIncome, interestExpense, interestIncomeByProduct, interestExpenseByProduct };
};

export interface LossRecognitionResult {
  loanItems: BalanceSheetItem[];
  recognizedLoanLosses: Partial<Record<ProductType, number>>;
  recognizedNonLoanLosses: Partial<Record<ProductType, number>>;
  realizedLoanLosses: number;
  realizedNonLoanLosses: number;
  openingProvisionStock: number;
  provisionCharge: number;
  creditLosses: number;
}

/**
 * Recognises credit/non-credit losses and writes them down against asset balances.
 *
 * For loans, losses are an expected-loss approximation:
 * - Convert annual PD to a period PD using a survival model.
 * - Multiply by LGD.
 * - Add any one-off losses recorded by shocks (e.g. counterparty default).
 *
 * Losses reduce asset balances (a non-cash write-down in this simplified model) and flow through
 * the income statement via `closeCapital`.
 */
export const recogniseLosses = (
  state: BankState,
  config: SimulationConfig,
  shockEffects: ShockApplicationResult,
  recognizedLoanLossesInput: Partial<Record<ProductType, number>>
): LossRecognitionResult => {
  const loanItems = state.financial.balanceSheet.items.filter((i) => PRODUCTS[i.productType]?.behaviour?.isLoan);

  const recognizedNonLoanLosses: Partial<Record<ProductType, number>> = {};
  const recognizedLoanLosses: Partial<Record<ProductType, number>> = { ...recognizedLoanLossesInput };
  const realizedLoanLosses = Object.values(recognizedLoanLosses).reduce((s, v) => s + (v ?? 0), 0);

  Object.entries(shockEffects.extraLosses).forEach(([product, loss]) => {
    const meta = PRODUCTS[product as ProductType];
    if (meta?.behaviour?.isLoan) return;
    const item = findItem(state.financial.balanceSheet, product as ProductType);
    const recognized = item ? Math.min(item.balance, loss) : 0;
    if (recognized > 0) {
      recognizedNonLoanLosses[product as ProductType] = recognized;
    }
  });

  Object.entries(shockEffects.extraLosses).forEach(([product]) => {
    const meta = PRODUCTS[product as ProductType];
    if (meta?.behaviour?.isLoan) return;
    const item = findItem(state.financial.balanceSheet, product as ProductType);
    if (item) {
      const recognized = recognizedNonLoanLosses[product as ProductType] ?? 0;
      item.balance = Math.max(0, item.balance - recognized);
    }
  });

  const realizedNonLoanLosses = Object.values(recognizedNonLoanLosses).reduce((sum, loss) => sum + (loss ?? 0), 0);
  const openingProvisionStock = Math.max(0, state.financial.provisionStock.total ?? 0);
  const provisionTarget = { stage1: 0, stage2: 0, stage3: 0, total: 0 };
  let allowanceMovement = 0;
  loanItems.forEach(item => {
    const target = calculateProvisionTargetFromCohorts({ state, config, productType: item.productType });
    const delta = target.total - (item.lossAllowance ?? 0);
    item.lossAllowance = target.total;
    allowanceMovement += delta;
    recognizedLoanLosses[item.productType] = (recognizedLoanLosses[item.productType] ?? 0) + delta;
    for (const stage of ['stage1', 'stage2', 'stage3', 'total'] as const) provisionTarget[stage] += target[stage];
  });
  syncLoanBalancesFromCohorts(state);
  const commitmentTarget = commitmentEcl(state, config);
  let creditProvision = findItem(state.financial.balanceSheet, LiabilityProductType.CreditProvisions);
  const commitmentMovement = commitmentTarget - (creditProvision?.balance ?? 0);
  if (!creditProvision && commitmentTarget > 0) {
    creditProvision = { ...loanItems[0], productType: LiabilityProductType.CreditProvisions, label: 'Undrawn credit provisions', side: BalanceSheetSide.Liability, balance: 0, interestRate: 0, lossAllowance: undefined, security: undefined, encumbrance: { encumberedAmount: 0 }, liquidityTag: liquidityTagForProduct(LiabilityProductType.CreditProvisions) };
    state.financial.balanceSheet.items.push(creditProvision);
  }
  if (creditProvision) creditProvision.balance = commitmentTarget;
  const provisionCharge = realizedLoanLosses + allowanceMovement + commitmentMovement;
  state.financial.provisionStock = provisionTarget;
  const creditLosses = provisionCharge + realizedNonLoanLosses;

  return {
    loanItems,
    recognizedLoanLosses,
    recognizedNonLoanLosses,
    realizedLoanLosses,
    realizedNonLoanLosses,
    openingProvisionStock,
    provisionCharge,
    creditLosses,
  };
};

export interface CapitalCloseResult {
  feeIncome: number;
  hedgeCarry: number;
  fvtplValuationImpact: number;
  fvociOciMovement: number;
  operatingExpenses: number;
  fixedOperatingCosts: number;
  servicingCosts: number;
  originationCosts: number;
  workoutCosts: number;
  provisionCharge: number;
  realizedLoanLosses: number;
  realizedNonLoanLosses: number;
  tax: number;
  netIncome: number;
  totalComprehensiveIncome: number;
  operatingCashDelta: number;
  operatingCashDeltaApplied: number;
  loanInterestIncome: number;
  nonCashAdjustmentsByProduct: Partial<Record<ProductType, number>>;
}

/**
 * Closes the period's P&L into capital and applies a simplified cash conversion.
 *
 * Net income is added to CET1. We also apply an "operating cash delta" to cash which approximates
 * interest/fee receipts less operating costs and tax.
 */
export const closeCapital = (
  state: BankState,
  config: SimulationConfig,
  dtMonths: number,
  dtYears: number,
  accruals: PnLAccrualResult,
  losses: LossRecognitionResult,
  loanInterestIncome: number,
  hedgeCarry: number,
  securitiesValuation: SecuritiesValuationResult,
  loanOriginations: number,
  defaultedPrincipal: number,
  events: SimulationEvent[],
  loanModificationGainLoss = 0,
  pociImpairmentGainLoss = 0,
  loanDerecognitionGainLoss = 0,
): CapitalCloseResult => {
  const loanBookBalance = losses.loanItems.reduce((sum, item) => sum + item.balance, 0);
  const feeIncome = config.behaviour.loanFeeRateMonthly * dtMonths * loanBookBalance;
  const mortgagesBalance = findItem(state.financial.balanceSheet, AssetProductType.Mortgages)?.balance ?? 0;
  const corporateLoansBalance = findItem(state.financial.balanceSheet, AssetProductType.CorporateLoans)?.balance ?? 0;
  const servicingBase = mortgagesBalance * 0.85 + corporateLoansBalance * 1.15;
  const costModel = config.behaviour.costModel;
  const fixedOperatingCosts = (costModel?.fixedCostPerMonth ?? config.global.fixedOperatingCostPerMonth ?? 0) * dtMonths;
  const servicingCosts =
    (costModel?.servicingCostRateAnnual ?? config.global.operatingCostRatio) * servicingBase * dtYears;
  const originationCosts = (costModel?.originationCostRate ?? 0) * Math.max(0, loanOriginations);

  const impliedNplStock = losses.loanItems.reduce((sum, item) => {
    const basePd = config.productParameters[item.productType]?.baseDefaultRate ?? 0;
    return sum + item.balance * clamp(basePd, 0, 1);
  }, 0);
  const workoutPipelineStock = Object.values(state.workoutPipelines).reduce(
    (sum, buckets) =>
      sum +
      (buckets ?? []).reduce(
        (inner, bucket) => inner + Math.max(0, bucket.defaultedPrincipal ?? 0),
        0
      ),
    0
  );
  const workoutBase = Math.max(
    0,
    defaultedPrincipal + impliedNplStock * 0.2 + workoutPipelineStock * 0.45
  );
  const workoutCosts = (costModel?.workoutCostRateOnDefaults ?? 0) * workoutBase;
  const operatingExpenses = fixedOperatingCosts + servicingCosts + originationCosts + workoutCosts;

  const totalInterestIncome = accruals.interestIncome + loanInterestIncome;
  const netInterestIncome = totalInterestIncome - accruals.interestExpense + hedgeCarry;
  const preTaxProfit =
    netInterestIncome + feeIncome + securitiesValuation.fvtplValuationImpact +
    loanModificationGainLoss + pociImpairmentGainLoss + loanDerecognitionGainLoss - losses.creditLosses - operatingExpenses;
  const tax = preTaxProfit > 0 ? preTaxProfit * config.global.taxRate : 0;
  const netIncome = preTaxProfit - tax;
  const totalComprehensiveIncome = netIncome + securitiesValuation.fvociOciMovement;

  state.financial.incomeStatement = {
    interestIncome: totalInterestIncome,
    interestExpense: accruals.interestExpense,
    netInterestIncome,
    fvtplValuationImpact: securitiesValuation.fvtplValuationImpact,
    fvociOciMovement: securitiesValuation.fvociOciMovement,
    hedgeCarry,
    feeIncome,
    loanModificationGainLoss,
    pociImpairmentGainLoss,
    loanDerecognitionGainLoss,
    creditLosses: losses.creditLosses,
    provisionCharge: losses.provisionCharge,
    realizedLoanLosses: losses.realizedLoanLosses,
    realizedNonLoanLosses: losses.realizedNonLoanLosses,
    operatingExpenses,
    fixedOperatingCosts,
    servicingCosts,
    originationCosts,
    workoutCosts,
    at1CouponExpense: 0,
    dividendsPaid: 0,
    preTaxProfit,
    tax,
    netIncome,
    totalComprehensiveIncome,
  };

  state.financial.capital.cet1 += netIncome;
  state.financial.capital.accumulatedOCI += securitiesValuation.fvociOciMovement;


  const operatingCashDelta =
    totalInterestIncome - accruals.interestExpense + hedgeCarry + feeIncome - operatingExpenses - tax;
  const operatingCashDeltaApplied = operatingCashDelta - loanInterestIncome;
  adjustCashOrFail(state, operatingCashDeltaApplied, events);

  events.push(
    createEvent(
      'info',
      `Cost split: fixed ${fixedOperatingCosts.toFixed(2)}, servicing ${servicingCosts.toFixed(
        2
      )}, origination ${originationCosts.toFixed(2)}, workout ${workoutCosts.toFixed(2)}`
    )
  );
  events.push(
    createEvent(
      'info',
      `Impairment: provision ${losses.provisionCharge.toFixed(2)}, realized loan losses ${losses.realizedLoanLosses.toFixed(2)}, realized non-loan losses ${losses.realizedNonLoanLosses.toFixed(2)}`
    )
  );

  return {
    feeIncome,
    hedgeCarry,
    fvtplValuationImpact: securitiesValuation.fvtplValuationImpact,
    fvociOciMovement: securitiesValuation.fvociOciMovement,
    operatingExpenses,
    fixedOperatingCosts,
    servicingCosts,
    originationCosts,
    workoutCosts,
    provisionCharge: losses.provisionCharge,
    realizedLoanLosses: losses.realizedLoanLosses,
    realizedNonLoanLosses: losses.realizedNonLoanLosses,
    tax,
    netIncome,
    totalComprehensiveIncome,
    operatingCashDelta,
    operatingCashDeltaApplied,
    loanInterestIncome,
    nonCashAdjustmentsByProduct: { ...securitiesValuation.nonCashAdjustmentsByProduct },
  };
};

export interface CapitalDistributionResult {
  dividendsPaid: number;
  at1CouponsPaid: number;
  requestedDividendRatio: number;
  effectiveDividendRatio: number;
}

export const applyCapitalPolicyDistributions = (
  state: BankState,
  config: SimulationConfig,
  dtYears: number,
  events: SimulationEvent[]
): CapitalDistributionResult => {
  const policy = state.behaviour.capitalPolicy ?? {
    dividendPayoutRatio: config.riskLimits.capitalPolicy.defaultDividendPayoutRatio,
    at1CouponMode: 'auto' as const,
  };
  state.behaviour.capitalPolicy = { ...policy };

  const metrics = state.risk.riskMetrics;
  const { capacity, decision } = distributionLimit(state, config, metrics);
  const requestedDividendRatio = clamp(policy.dividendPayoutRatio, 0, 1);
  const positiveIncome = Math.max(0, state.financial.incomeStatement.netIncome);
  const dividendsPaid = Math.min(positiveIncome * requestedDividendRatio, capacity);
  const effectiveDividendRatio = positiveIncome > 0 ? dividendsPaid / positiveIncome : 0;

  const at1CouponDue = Math.max(
    0,
    state.financial.capital.at1 * (state.capitalMarkets?.at1CouponRateAnnual ?? config.riskLimits.capitalPolicy.at1CouponRateAnnual) * dtYears
  );
  const autoAllowsAt1 =
    !metrics.mdaTriggered &&
    metrics.cet1Ratio >= config.riskLimits.capitalPolicy.at1DiscretionaryCet1Threshold &&
    metrics.internalCet1Headroom >= (config.riskLimits.capitalPolicy.at1InternalTargetHeadroom ?? 0);
  const payAt1 =
    !metrics.mdaTriggered && (policy.at1CouponMode === 'pay' || (policy.at1CouponMode === 'auto' && autoAllowsAt1));

  const at1CouponsPaid = payAt1
    ? Math.min(at1CouponDue, capacity - dividendsPaid)
    : 0;

  if (at1CouponDue > 0) {
    state.capitalMarkets ??= { transactions: [] };
    const couponPaidInFull = at1CouponsPaid + 1e-6 >= at1CouponDue;
    const elapsedCouponMonths = Math.max(1, Math.round(dtYears * 12));
    const priorSkipMonths = Math.max(0, state.capitalMarkets.at1CouponSkipStreakMonths ?? 0);
    const priorLockoutMonths = Math.max(
      state.capitalMarkets.at1CouponIssuanceLockoutMonthsRemaining ?? 0,
      priorSkipMonths > 0 ? AT1_COUPON_ISSUANCE_REENTRY_MONTHS : 0,
    );
    state.capitalMarkets.at1CouponSkipStreakMonths = couponPaidInFull
      ? 0
      : priorSkipMonths + elapsedCouponMonths;
    state.capitalMarkets.at1CouponIssuanceLockoutMonthsRemaining = couponPaidInFull
      ? Math.max(0, priorLockoutMonths - elapsedCouponMonths)
      : AT1_COUPON_ISSUANCE_REENTRY_MONTHS;
  } else if (state.capitalMarkets) {
    state.capitalMarkets.at1CouponSkipStreakMonths = 0;
    if (state.financial.capital.at1 <= 1e-6) {
      state.capitalMarkets.at1CouponIssuanceLockoutMonthsRemaining = 0;
    }
  }

  const totalDistribution = dividendsPaid + at1CouponsPaid;
  if (totalDistribution > 0) {
    state.financial.capital.cet1 -= totalDistribution;
    adjustCashOrFail(state, -totalDistribution, events);
  }

  state.financial.incomeStatement.dividendsPaid = dividendsPaid;
  state.financial.incomeStatement.at1CouponExpense = at1CouponsPaid;

  if (positiveIncome > 0 && effectiveDividendRatio + 1e-9 < requestedDividendRatio) {
    const reason = decision.payoutBlockedByInternalTarget
      ? 'Internal capital target active: dividend payout limited by the internal target for CET1.'
      : `Dividend payout limited by ${decision.payoutConstraint}.`;
    events.push(createEvent(
      'warning',
      `${reason} Requested ${(requestedDividendRatio * 100).toFixed(2)}%, paid ${(effectiveDividendRatio * 100).toFixed(2)}% (£${dividendsPaid.toFixed(2)}).`,
      ['capital']
    ));
  }
  if (policy.at1CouponMode === 'auto' && !autoAllowsAt1 && at1CouponDue > 0) {
    events.push(
      createEvent(
        'warning',
        'AT1 coupon skipped in auto mode due to MDA trigger or internal capital target'
      )
    );
  }
  if (policy.at1CouponMode === 'skip' && at1CouponDue > 0) {
    events.push(createEvent('warning', 'AT1 coupon skipped by policy'));
  }

  if (totalDistribution > 0) {
    events.push(
      createEvent(
        'info',
        `Capital distributions: dividends ${dividendsPaid.toFixed(2)}, AT1 coupon ${at1CouponsPaid.toFixed(2)}`
      )
    );
  }

  return {
    dividendsPaid,
    at1CouponsPaid,
    requestedDividendRatio,
    effectiveDividendRatio,
  };
};

export const updateSharePrice = (
  state: BankState,
  config: SimulationConfig,
  dtMonths: number
): ShareValuationDiagnostics | null => {
  ensureEquityMarketState(state, config);
  const model = config.behaviour.sharePriceModel;
  if (!model) return null;

  const months = Math.max(1, Math.round(dtMonths));
  const epsSmoothing = clamp(model.epsSmoothingMonthly, 0, 1);
  const meanReversion = clamp(model.meanReversionSpeedMonthly, 0, 1);
  const maxMonthlyMove = clamp(model.maxMonthlyMove ?? 0.18, 0.02, 0.6);
  const epsAlpha = 1 - simulationMath.pow(1 - epsSmoothing, months);
  const kappa = 1 - simulationMath.pow(1 - meanReversion, months);

  const shares = Math.max(1, state.equityMarket.sharesOutstanding);
  const commonEquity = getCommonEquity(state);
  const bvps = commonEquity / shares;
  // Capital issues execute before period accrual, so the closing share count applies
  // throughout this simulated period. Unknown pre-save history is never backfilled.
  const commonIncome = state.financial.incomeStatement.netIncome - (state.financial.incomeStatement.at1CouponExpense ?? 0);
  const annualisedEps = (commonIncome * MONTHS_IN_YEAR) / (shares * months);
  const epsTtmOpening = state.equityMarket.smoothedAnnualisedEps ?? state.equityMarket.epsTtm;
  const epsTtm = epsTtmOpening * (1 - epsAlpha) + annualisedEps * epsAlpha;
  const earningsHistory = (state.equityMarket.earningsHistory ?? []).map(observation => ({ ...observation }));
  earningsHistory.push({ months, netIncome: state.financial.incomeStatement.netIncome, commonIncome, shares });
  let excessMonths = earningsHistory.reduce((sum, observation) => sum + observation.months, 0) - MONTHS_IN_YEAR;
  while (excessMonths > 0 && earningsHistory.length) {
    const oldest = earningsHistory[0];
    if (oldest.months <= excessMonths) {
      excessMonths -= oldest.months;
      earningsHistory.shift();
    } else {
      // Multi-month steps have no intra-period earnings path: allocate their total pro rata.
      const retainedFraction = (oldest.months - excessMonths) / oldest.months;
      oldest.netIncome *= retainedFraction;
      oldest.commonIncome *= retainedFraction;
      oldest.months -= excessMonths;
      excessMonths = 0;
    }
  }
  const trailingEarningsMonths = earningsHistory.reduce((sum, observation) => sum + observation.months, 0);
  const trailingNetIncome = earningsHistory.reduce((sum, observation) => sum + observation.netIncome, 0);
  const trailingCommonIncome = earningsHistory.reduce((sum, observation) => sum + observation.commonIncome, 0);
  const trailingWeightedAverageShares = earningsHistory.reduce((sum, observation) => sum + observation.shares * observation.months, 0) / trailingEarningsMonths;
  const trailingEps = trailingEarningsMonths >= MONTHS_IN_YEAR ? trailingCommonIncome / trailingWeightedAverageShares : null;
  const meanAnnualisedEps = earningsHistory.reduce((sum, observation) => sum + observation.commonIncome * MONTHS_IN_YEAR / observation.shares, 0) / trailingEarningsMonths;
  const variance = earningsHistory.reduce((sum, observation) => sum + observation.months * simulationMath.pow(observation.commonIncome * MONTHS_IN_YEAR / (observation.shares * observation.months) - meanAnnualisedEps, 2), 0) / trailingEarningsMonths;
  const earningsVolatility = simulationMath.sqrt(variance) / Math.max(model.epsFloor, Math.abs(meanAnnualisedEps));
  const earningsDownsideSurprise = Math.max(0, epsTtmOpening - annualisedEps) / Math.max(model.epsFloor, Math.abs(epsTtmOpening));
  const earningsUncertainty = earningsVolatility + earningsDownsideSurprise;
  const earningsPersistence = 1 / (1 + (model.abnormalEarningsPersistenceSensitivity ?? 1) * earningsUncertainty);

  const cet1Headroom = state.risk.riskMetrics.cet1Ratio - state.risk.riskMetrics.cet1Requirement;
  const leverageHeadroom = state.risk.riskMetrics.leverageRatio - config.riskLimits.minLeverageRatio;
  // Softsign preserves marginal differentiation beyond the old +/-1 cut-offs.
  const smoothScore = (signal: number): number => signal / (1 + Math.abs(signal));
  const capitalSignal = 0.7 * (cet1Headroom / Math.max(1e-6, model.capitalCet1Scale)) +
    0.3 * (leverageHeadroom / Math.max(1e-6, model.capitalLeverageScale));
  const capitalScore = smoothScore(capitalSignal);
  const creditSpreadPremium = (model.creditSpreadEquityBeta ?? 1.5) * (state.market.creditSpread - model.macroCreditSpreadNeutral);
  const uncertaintyPremium = (model.earningsUncertaintyPremium ?? 0.03) * earningsUncertainty / (1 + earningsUncertainty);
  const capitalRiskPremium = (model.capitalShortfallPremium ?? 0.04) * Math.max(0, -capitalScore);
  const costOfEquity = clamp(model.costOfEquity + creditSpreadPremium + uncertaintyPremium + capitalRiskPremium,
    model.costOfEquityMin ?? 0.06, model.costOfEquityMax ?? 0.25);
  const roeProxy = bvps > 0 ? epsTtm / bvps : -1;
  const profitabilitySignal = (roeProxy - costOfEquity) / Math.max(1e-6, model.roeScale);
  const profitabilityScore = smoothScore(profitabilitySignal);
  const macroSignal = 0.5 * (state.market.gdpGrowthMoM / Math.max(1e-6, model.macroGdpScale)) -
    0.3 * ((state.market.unemploymentRate - model.macroUnemploymentNeutral) / Math.max(1e-6, model.macroUnemploymentScale)) -
    0.2 * ((state.market.creditSpread - model.macroCreditSpreadNeutral) / Math.max(1e-6, model.macroCreditSpreadScale));
  const macroScore = smoothScore(macroSignal);
  const franchiseSignal = (state.behaviour.depositFranchiseStrength - model.franchiseNeutral) / Math.max(1e-6, model.franchiseScale);
  const franchiseScore = smoothScore(franchiseSignal);

  const weightedProfitability = model.profitabilityWeight * profitabilityScore;
  const weightedCapital = model.capitalWeight * capitalScore;
  const weightedMacro = model.macroWeight * macroScore;
  const weightedFranchise = model.franchiseWeight * franchiseScore;
  const rawScore = weightedProfitability + weightedCapital + weightedMacro + weightedFranchise;
  const weightDenom = Math.max(
    1e-9,
    Math.abs(model.profitabilityWeight) +
      Math.abs(model.capitalWeight) +
      Math.abs(model.macroWeight) +
      Math.abs(model.franchiseWeight)
  );
  const normalizedScore = rawScore / weightDenom;

  const peMultiple = clamp(
    model.peNeutral * simulationMath.exp(model.peScoreSensitivity * normalizedScore),
    model.peMin,
    model.peMax
  );
  const pbMultiple = clamp(
    model.pbNeutral * simulationMath.exp((model.pbScoreSensitivity ?? model.peScoreSensitivity) * normalizedScore),
    model.pbMin ?? 0.2,
    model.pbMax ?? 1.8
  );
  const normalEarnings = Math.max(0, bvps * costOfEquity);
  const persistentEps = epsTtm - (1 - earningsPersistence) * Math.max(0, epsTtm - normalEarnings);
  const stressedEarningsBase =
    persistentEps >= model.epsFloor
      ? persistentEps
      : model.epsFloor * clamp(0.4 + persistentEps / Math.max(1e-6, model.epsFloor), 0.05, 0.4);
  // A higher required return reduces the earnings component directly as well as the ROE score.
  const discountRateFactor = model.costOfEquity / costOfEquity;
  const earningsValue = peMultiple * stressedEarningsBase * discountRateFactor;
  const metrics = state.risk.riskMetrics;
  const cet1Target = Math.max(metrics.cet1Requirement, metrics.internalCet1TargetRatio ?? metrics.cet1Requirement);
  const leverageTarget = Math.max(config.riskLimits.minLeverageRatio, metrics.internalLeverageTargetRatio ?? 0,
    metrics.leverageApplicableThresholdRate ?? 0);
  // Regulatory capital headroom is a valuation proxy, not legally distributable reserves.
  const distributableCapitalProxy = Math.max(0, Math.min(commonEquity,
    (metrics.cet1Ratio - cet1Target) * metrics.rwa,
    (metrics.leverageRatio - leverageTarget) * metrics.leverageExposure));
  const excessCapitalPerShare = distributableCapitalProxy / shares;
  const bookValue = bvps > 0 ? excessCapitalPerShare + pbMultiple * (bvps - excessCapitalPerShare) : model.priceFloor;
  const earningsWeightBase = Math.max(0, model.earningsValuationWeight ?? 0.45);
  const bookWeightBase = Math.max(0, model.bookValuationWeight ?? 0.55);
  const earningsReliability = clamp((epsTtm + model.epsFloor) / Math.max(1e-6, model.epsFloor * 2), 0.2, 1) /
    (1 + earningsUncertainty);
  const earningsWeight = earningsWeightBase * earningsReliability;
  const bookWeight = bookWeightBase + earningsWeightBase * (1 - earningsReliability);
  const fairValueBeforeStress =
    (earningsValue * earningsWeight + bookValue * bookWeight) / Math.max(1e-9, earningsWeight + bookWeight);
  const hardCapitalBreach =
    state.risk.compliance.cet1Breached ||
    state.risk.compliance.leverageBreached ||
    state.risk.riskMetrics.cet1Ratio < config.riskLimits.minCet1Ratio;
  const capitalDiscount = hardCapitalBreach ? clamp(1 - (model.capitalBreachDiscount ?? 0.35), 0.25, 1) : 1;
  const failureDiscount = state.status.hasFailed ? clamp(model.failurePriceFactor ?? 0.25, 0.05, 1) : 1;
  const fairPrice = Math.max(model.priceFloor, fairValueBeforeStress * capitalDiscount * failureDiscount);
  const prevPrice = Math.max(model.priceFloor, state.equityMarket.sharePrice);
  const unconstrainedPrice = Math.max(
    model.priceFloor,
    prevPrice * simulationMath.exp(kappa * simulationMath.log(Math.max(model.priceFloor, fairPrice) / prevPrice))
  );
  const moveLimit = simulationMath.pow(1 + maxMonthlyMove, months);
  const sharePrice = Math.max(
    model.priceFloor,
    clamp(unconstrainedPrice, prevPrice / moveLimit, prevPrice * moveLimit)
  );

  state.equityMarket = {
    ...state.equityMarket,
    epsTtm,
    smoothedAnnualisedEps: epsTtm,
    trailingEps,
    trailingEarningsMonths,
    trailingNetIncome,
    trailingCommonIncome,
    trailingWeightedAverageShares,
    earningsHistory,
    peMultiple,
    bookValuePerShare: bvps,
    priceToBook: bvps > 0 ? sharePrice / bvps : 0,
    fairValuePerShare: fairPrice,
    sharePrice,
    marketCap: sharePrice * shares,
  };

  return {
    gdpGrowthMoM: state.market.gdpGrowthMoM,
    unemploymentRate: state.market.unemploymentRate,
    creditSpread: state.market.creditSpread,
    epsTtmOpening,
    annualisedEps,
    epsAlpha,
    epsTtm,
    bvps,
    roeProxy,
    costOfEquity,
    baseCostOfEquity: model.costOfEquity,
    creditSpreadPremium,
    uncertaintyPremium,
    capitalRiskPremium,
    profitabilitySignal,
    capitalSignal,
    macroSignal,
    franchiseSignal,
    trailingEps,
    trailingEarningsMonths,
    trailingNetIncome,
    trailingCommonIncome,
    trailingWeightedAverageShares,
    earningsVolatility,
    earningsDownsideSurprise,
    earningsUncertainty,
    earningsPersistence,
    persistentEps,
    discountRateFactor,
    distributableCapitalProxy,
    excessCapitalPerShare,
    quotedPeTtm: trailingEps !== null && trailingEps > 0 ? sharePrice / trailingEps : null,
    profitabilityScore,
    cet1Headroom,
    leverageHeadroom,
    capitalScore,
    macroScore,
    franchiseStrength: state.behaviour.depositFranchiseStrength,
    franchiseScore,
    weightedProfitability,
    weightedCapital,
    weightedMacro,
    weightedFranchise,
    rawWeightedScore: rawScore,
    scoreWeightDenominator: weightDenom,
    normalizedScore,
    modelPe: peMultiple,
    modelPb: pbMultiple,
    stressedEarningsBase,
    earningsValue,
    bookValue,
    earningsReliability,
    earningsWeight,
    bookWeight,
    fairValueBeforeStress,
    capitalDiscount,
    failureDiscount,
    fairValue: fairPrice,
    priorSharePrice: prevPrice,
    unconstrainedSharePrice: unconstrainedPrice,
    moveLimitFactor: moveLimit,
    sharePrice,
    quotedPe: epsTtm > 0 ? sharePrice / epsTtm : null,
  };
};

/**
 * Validates post-step invariants and flags the bank as failed if they are violated.
 *
 * Invariants include both domain/accounting checks and a cash flow tie-out check.
 */
export const invariants = (
  state: BankState,
  config: SimulationConfig,
  events: SimulationEvent[],
  statements: BuildStatementsResult
): void => {
  checkInvariants(state).forEach((msg) => {
    events.push(createEvent('error', `Invariant violated: ${msg}`));
    state.status.hasFailed = true;
  });

  if (Math.abs(statements.cfMismatch) > config.tolerances.cashFlowBreachThreshold) {
    events.push(
      createEvent(
        'error',
        `Cash flow statement mismatch: operating ${statements.cashFlowStatement.operatingCashFlow.toFixed(2)} + investing ${statements.cashFlowStatement.investingCashFlow.toFixed(2)} + financing ${statements.cashFlowStatement.financingCashFlow.toFixed(2)} != net change ${statements.cashFlowStatement.netChange.toFixed(2)} (diff ${statements.cfMismatch.toFixed(6)})`
      )
    );
    state.status.hasFailed = true;
  }
};

/**
 * Factory for the simulation engine.
 *
 * The returned `step` method:
 * - clones the input state,
 * - applies shocks/actions/behaviour,
 * - accrues P&L and recognises losses,
 * - closes capital and computes risk metrics,
 * - builds statements, runs invariants, and advances the market model.
 */
export const createSimulationEngine = (): SimulationEngine => {
  const step = (input: SimulationStepInput): SimulationStepOutput => {
    const { state: inputState, config, actions, shocks } = input;
    const state = cloneBankState(inputState);
    const events: SimulationEvent[] = [];
    const featureFlags = resolveFeatureFlags(config);
    const activeConfig = applyFeatureFlagsToConfig(config, featureFlags);
    const rawDtMonths = state.time.stepLengthMonths;
    const dtMonths = normaliseStepLengthMonths(rawDtMonths);
    if (Math.abs(rawDtMonths - dtMonths) > 1e-9) {
      events.push(
        createEvent(
          'warning',
          `Non-integer step length ${rawDtMonths} normalised to ${dtMonths} month(s) for consistent accruals`
        )
      );
    }
    state.time.stepLengthMonths = dtMonths;
    const dtYears = dtMonths / MONTHS_IN_YEAR;
    const cashStart = findItem(inputState.financial.balanceSheet, AssetProductType.CashReserves)?.balance ?? 0;
    const openingLoanExposureByProduct: ProductFlowMap = Object.fromEntries(
      Object.entries(loanCarryingAmounts(inputState).byProduct).map(([product, amounts]) => [product, amounts.gross])
    );

    // Floating treasury assets reprice at the start of the accrual period.
    syncFloatingTreasuryAssetRates(state);
    syncLoanBalancesFromCohorts(state);
    ensureFundingLadders(state, activeConfig);
    restoreBoePledges(state, activeConfig);
    // Earlier saves may already have paid run withdrawals with the original
    // contracts still outstanding. Only correct future payments on resume.
    const term = findItem(state.financial.balanceSheet, LiabilityProductType.RetailTermDeposits);
    if (term) trimTermContracts(state, term.balance);
    const shockEffects = applyShocks(state, activeConfig, shocks, events);
    const securitiesValuation = featureFlags.securitiesAccounting
      ? applySecuritiesValuation(state, activeConfig, events)
      : {
          fvtplValuationImpact: 0,
          fvociOciMovement: 0,
          nonCashAdjustmentsByProduct: {},
        };
    const actionExecutions = applyActions(state, activeConfig, actions, events);
    // Do not automatically re-apply treasury allocation here. If the player takes no treasury
    // action, cash and gilts retain the consequences of ordinary balance-sheet flows.
    stepCompetitorReaction(state, activeConfig, dtMonths, events);
    const periodCompetitorPricing = {
      retailCurrentAccount: state.market.competitorRetailCurrentAccountRate,
      retailTermDeposit: state.market.competitorTermDepositRate,
      corporateDeposit: state.market.competitorCorporateDepositRate ?? null,
      mortgage: state.market.competitorMortgageRate,
      consumerLoan: state.market.competitorConsumerLoanRate,
      corporateLoan: state.market.riskFreeLong + state.market.corporateLoanSpread,
    };
    if (featureFlags.depositSegmentation) {
      applyDepositBehaviour(state, activeConfig, dtMonths, events);
    }
    const loanBehaviour = featureFlags.loanPipeline
      ? applyLoanBehaviour(state, activeConfig, dtMonths, events, inputState)
      : {
          demandNotional: 0,
          approvedNotional: 0,
          requestedDrawdown: 0,
          originatedNotional: 0,
          originatedByProduct: {},
          prepaidByProduct: {},
          cancelledNotional: 0,
          selectionPressureNotional: 0,
          selectionPressureIndex: 0,
        };
    const cohortStep = featureFlags.ifrs9Staging
      ? stepLoanCohorts({
          state,
          config: activeConfig,
          dtMonths,
          pdMultiplier: shockEffects.pdMultiplier,
          lgdMultiplier: shockEffects.lgdMultiplier,
          extraLossesByProduct: shockEffects.extraLosses,
        })
      : {
          loanInterestIncome: 0,
          loanInterestIncomeByProduct: {},
          nonCashInterest: 0,
          nonCashInterestByProduct: {},
          recognizedLoanLosses: {},
          oneOffLoanWriteDownsByProduct: {},
          defaultedPrincipal: 0,
          defaultsByProduct: {},
          defaultsByVintage: [],
          renewedPrincipal: 0,
          renewalsByProduct: {},
          prepaidPrincipal: 0,
          prepaymentsByProduct: {},
          scheduledRepaymentsByProduct: {},
          recoveryCash: 0,
          recoveriesByProduct: {},
          recoveriesByVintage: [],
          realizedLossesByVintage: [],
          resolvedWorkoutPrincipal: 0,
          selectionPressureNotional: 0,
          selectionPressureIndex: 0,
        };
    if (cohortStep.renewedPrincipal > 0) {
      events.push(
        createEvent(
          'info',
          `Loan renewals/refi: rolled ${cohortStep.renewedPrincipal.toFixed(2)} with selection pressure ${cohortStep.selectionPressureIndex.toFixed(3)}`
        )
      );
    }
    if (cohortStep.prepaidPrincipal > 0) {
      events.push(
        createEvent(
          'info',
          `Selective prepayments/refi runoff: ${cohortStep.prepaidPrincipal.toFixed(2)} exited this step`
        )
      );
    }
    if (cohortStep.resolvedWorkoutPrincipal > 0 || cohortStep.recoveryCash > 0) {
      events.push(
        createEvent(
          'info',
          `Workout resolution: resolved ${cohortStep.resolvedWorkoutPrincipal.toFixed(2)}, recoveries ${cohortStep.recoveryCash.toFixed(2)}`
        )
      );
    }
    applyContractualAssetTrades(inputState, state, actionExecutions.assetTrades);
    const accruals = accruePnL(state, dtYears);
    const settleAssetMaturities = prepareContractualAssetMaturities(state, dtMonths, securitiesValuation);
    const hedgeCarry = featureFlags.irrbbHedges ? stepHedges(state, activeConfig, dtMonths, dtYears, events) : 0;
    if (featureFlags.irrbbHedges) {
      const valuation = revalueHedges(state, activeConfig);
      securitiesValuation.fvtplValuationImpact += valuation.pnl;
      Object.assign(securitiesValuation.nonCashAdjustmentsByProduct, valuation.adjustments);
    }
    const losses = recogniseLosses(state, activeConfig, shockEffects, cohortStep.recognizedLoanLosses);
    const securityImpairmentByProduct: ProductFlowMap = {};
    if (featureFlags.securitiesAccounting) {
      const impairment = recogniseSecurityImpairment(state, activeConfig);
      losses.creditLosses += impairment.expense;
      losses.provisionCharge += impairment.expense;
      Object.assign(securityImpairmentByProduct, impairment.expenseByProduct);
      securitiesValuation.fvociOciMovement += impairment.oci;
      for (const [p, adjustment] of Object.entries(impairment.adjustments)) securitiesValuation.nonCashAdjustmentsByProduct[p as ProductType] = (securitiesValuation.nonCashAdjustmentsByProduct[p as ProductType] ?? 0) + adjustment;
      const recycling = state.financial.balanceSheet.items.reduce((sum,i)=>sum+(i.security?.pendingRecycling ?? 0),0);
      securitiesValuation.fvtplValuationImpact += recycling;
      securitiesValuation.fvociOciMovement -= recycling;
      state.financial.balanceSheet.items.forEach(i=>{if(i.security)i.security.pendingRecycling=0;});
    }
    // Reclassify discount unwinding on net credit-impaired assets as interest.
    losses.creditLosses += cohortStep.nonCashInterest;
    losses.provisionCharge += cohortStep.nonCashInterest;
    const capitalClose = closeCapital(
      state,
      activeConfig,
      dtMonths,
      dtYears,
      accruals,
      losses,
      cohortStep.loanInterestIncome + cohortStep.nonCashInterest,
      hedgeCarry,
      securitiesValuation,
      loanBehaviour.originatedNotional,
      cohortStep.defaultedPrincipal,
      events,
      state.pendingLoanModificationGainLoss ?? 0,
      state.pendingPociImpairmentGainLoss ?? 0,
      state.pendingLoanDerecognitionGainLoss ?? 0,
    );
    state.pendingLoanModificationGainLoss = 0;
    state.pendingPociImpairmentGainLoss = 0;
    state.pendingLoanDerecognitionGainLoss = 0;
    capitalClose.operatingCashDelta -= cohortStep.nonCashInterest;

    // Funding drawn or outstanding during this step remains on balance sheet for the month's
    // business activity and P&L accrual. Contractual principal maturities and wholesale rollover
    // are settled at month-end, after interest for the maturity month has been recognised.
    const openingPledges = requiredBoePledge(state, activeConfig);
    stepContractualRetailFunding(state, activeConfig, dtMonths, events);
    const fundingLifecycle = featureFlags.fundingLadder
      ? stepFundingLadders(state, activeConfig, dtMonths, shockEffects, events)
      : {
          maturingNotional: 0,
          refinancedNotional: 0,
          shortfallNotional: 0,
          weightedRefinanceRate: 0,
          effectiveAccess: 1,
        };

    // Contractual asset maturity is part of the month-end close, before final metrics/statements.
    if (openingPledges > 0) {
      const gilts = findItem(state.financial.balanceSheet, AssetProductType.Gilts);
      if (gilts) {
        const other = gilts.encumbrance.encumberedAmount - openingPledges;
        if (other > 1e-6) gilts.encumbrance.encumberedAmount = other;
        else gilts.encumbrance = { encumberedAmount: 0 };
      }
    }
    settleAssetMaturities(events);
    settleBoeCollateral(state, events);

    const supervisoryCloseMetrics = calculateRiskMetrics({
      state,
      config: activeConfig,
    });
    advanceSupervisoryAssessmentsAtClose(state, activeConfig, supervisoryCloseMetrics);
    computeMetrics(state, activeConfig, events, true, false);
    const payoutMetrics = featureFlags.capitalPolicy ? state.risk.riskMetrics : undefined;
    if (featureFlags.capitalPolicy) {
      applyCapitalPolicyDistributions(state, activeConfig, dtYears, events);
    }
    computeMetrics(state, activeConfig, events, false, true, payoutMetrics);
    const shareValuation = updateSharePrice(state, activeConfig, dtMonths);
    const statements = buildStatements(inputState, state, activeConfig, cashStart, capitalClose, losses);
    const lcr30d = calculateCor011(state, activeConfig);
    const loanTradeOriginations: ProductFlowMap = {};
    const loanTradePrepayments: ProductFlowMap = {};
    actionExecutions.assetTrades.forEach((trade) => {
      if (!PRODUCTS[trade.productType]?.behaviour?.isLoan || trade.executedAmount <= 0) return;
      const target = trade.side === 'buy' ? loanTradeOriginations : loanTradePrepayments;
      target[trade.productType] = (target[trade.productType] ?? 0) + trade.executedAmount;
    });
    const loanProducts = new Set<ProductType>([
      ...inputState.financial.balanceSheet.items.map((item) => item.productType),
      ...state.financial.balanceSheet.items.map((item) => item.productType),
    ].filter((productType) => PRODUCTS[productType]?.behaviour?.isLoan));
    const fundedAllowanceOpeningByProduct: ProductFlowMap = {};
    const fundedAllowanceClosingByProduct: ProductFlowMap = {};
    const fundedAllowanceMovementByProduct: ProductFlowMap = {};
    loanProducts.forEach((productType) => {
      const opening = inputState.financial.balanceSheet.items.find((item) => item.productType === productType)?.lossAllowance ?? 0;
      const closing = state.financial.balanceSheet.items.find((item) => item.productType === productType)?.lossAllowance ?? 0;
      fundedAllowanceOpeningByProduct[productType] = opening;
      fundedAllowanceClosingByProduct[productType] = closing;
      fundedAllowanceMovementByProduct[productType] = closing - opening;
    });
    const workoutWriteoffsByProduct: ProductFlowMap = {};
    cohortStep.realizedLossesByVintage.forEach((flow) => {
      workoutWriteoffsByProduct[flow.productType] = (workoutWriteoffsByProduct[flow.productType] ?? 0) + flow.amount;
    });
    const sumFlows = (flows: ProductFlowMap): number => Object.values(flows).reduce((sum, value) => sum + (value ?? 0), 0);
    const commitmentAllowanceOpening = findItem(inputState.financial.balanceSheet, LiabilityProductType.CreditProvisions)?.balance ?? 0;
    const commitmentAllowanceClosing = findItem(state.financial.balanceSheet, LiabilityProductType.CreditProvisions)?.balance ?? 0;
    const commitmentAllowanceMovement = commitmentAllowanceClosing - commitmentAllowanceOpening;
    const bridgedProvisionCharge =
      sumFlows(workoutWriteoffsByProduct) +
      sumFlows(cohortStep.oneOffLoanWriteDownsByProduct) +
      sumFlows(fundedAllowanceMovementByProduct) +
      commitmentAllowanceMovement +
      sumFlows(securityImpairmentByProduct) +
      sumFlows(cohortStep.nonCashInterestByProduct);
    const provisionCharge = state.financial.incomeStatement.provisionCharge;
    const provisionBridge = {
      fundedAllowanceOpeningByStage: { ...inputState.financial.provisionStock },
      fundedAllowanceClosingByStage: { ...state.financial.provisionStock },
      fundedAllowanceOpeningByProduct,
      fundedAllowanceClosingByProduct,
      fundedAllowanceMovementByProduct,
      commitmentAllowanceOpening,
      commitmentAllowanceClosing,
      workoutWriteoffsByProduct,
      oneOffLoanWriteDownsByProduct: { ...cohortStep.oneOffLoanWriteDownsByProduct },
      securityImpairmentByProduct,
      workoutDiscountUnwindByProduct: { ...cohortStep.nonCashInterestByProduct },
      provisionCharge,
      reconciliationDifference: provisionCharge - bridgedProvisionCharge,
    };
    const periodFlows: PeriodFlowDiagnostics = {
      periodMonths: dtMonths,
      competitorPricing: periodCompetitorPricing,
      openingLoanExposureByProduct,
      interestIncomeByProduct: sumProductFlowMaps(
        accruals.interestIncomeByProduct,
        cohortStep.loanInterestIncomeByProduct,
        cohortStep.nonCashInterestByProduct
      ),
      fundingCostByProduct: accruals.interestExpenseByProduct,
      newLendingByProduct: sumProductFlowMaps(loanBehaviour.originatedByProduct, loanTradeOriginations),
      renewalsByProduct: cohortStep.renewalsByProduct,
      scheduledRepaymentsByProduct: cohortStep.scheduledRepaymentsByProduct,
      prepaymentsByProduct: sumProductFlowMaps(
        cohortStep.prepaymentsByProduct,
        loanBehaviour.prepaidByProduct,
        loanTradePrepayments
      ),
      defaultsByProduct: cohortStep.defaultsByProduct,
      defaultsByVintage: cohortStep.defaultsByVintage,
      recoveriesByProduct: cohortStep.recoveriesByProduct,
      recoveriesByVintage: cohortStep.recoveriesByVintage,
      realizedLossesByVintage: cohortStep.realizedLossesByVintage,
      provisionBridge,
      shareValuation,
      lcr30d: {
        weightedOutflows: lcr30d.outflows.reduce((sum, line) => sum + line.weighted, 0),
        weightedInflows: lcr30d.inflows.reduce((sum, line) => sum + line.weighted, 0),
        netOutflow: lcr30d.c76.netLiquidityOutflow,
        hqla: lcr30d.c76.liquidityBuffer,
      },
    };
    state.periodFlows = periodFlows;
    invariants(state, activeConfig, events, statements);
    if (featureFlags.threeYearPlan && state.threeYearPlan?.enabled) {
      const review = reviewThreeYearPlan(state, bankThreeYearPlanMetricRegistry);
      if (review.reviewed && review.evaluation && review.boardConfidence !== undefined) {
        events.push(createEvent('info', `${review.completed ? 'Final ' : ''}Three-Year Plan review: plan score ${review.evaluation.score.toFixed(0)}/100, Board Confidence ${review.boardConfidence.toFixed(0)}/100`));
      }
    }
    advanceUkMarketState(state.market, dtMonths);
    // Expose the newly prevailing Bank Rate without changing the closed period's P&L.
    syncFloatingTreasuryAssetRates(state);

    if (fundingLifecycle.maturingNotional > 0) {
      events.push(
        createEvent(
          'info',
          `Funding ladder: matured ${fundingLifecycle.maturingNotional.toFixed(2)}, refinanced ${fundingLifecycle.refinancedNotional.toFixed(
            2
          )}, shortfall ${fundingLifecycle.shortfallNotional.toFixed(2)}, access ${(fundingLifecycle.effectiveAccess * 100).toFixed(1)}%`
        )
      );
    }

    const logicalEvents = assignLogicalSimulationEventIdentity(
      events,
      input.runId ?? 'standalone',
      state.time.step,
      state.time.date.getTime(),
    );
    const diagnostics: SimulationDiagnostics = {
      attribution: featureFlags.stepDiagnosticsAttribution
        ? buildStepAttribution({
            before: inputState,
            after: state,
            config: activeConfig,
            events: logicalEvents,
          })
        : buildStepAttribution({
            before: inputState,
            after: state,
            config: activeConfig,
            events: [],
          }),
    };

    return { nextState: state, events: logicalEvents, diagnostics, executions: actionExecutions };
  };

  return { step };
};
