import { BalanceSheet } from './balanceSheet';
import { IncomeStatement } from './pnl';
import { ComplianceStatus, RiskMetrics, CapitalState, FundingConfidenceState, Pillar2AAssessmentState, OsiiAssessmentState, LeverageFrameworkAssessmentState } from './risks';
import { MarketState } from './market';
import { CashFlowStatement } from './cashflow';
import { LoanCohort, LoanWorkoutBucket, type BorrowerPaymentRecord } from './loanCohorts';
import type { PociAsset } from './poci';
import { ProductType } from './enums';
import type { ThreeYearPlanState } from './threeYearPlan';
import type { CapitalMarketsState } from './capitalMarkets';
import type { PeriodFlowDiagnostics } from './periodFlows';

export type LoanCohortsMap = Partial<Record<ProductType, LoanCohort[]>>;

/** Terms fixed at approval. PD and LGD precede the mortgage LTV adjustment. */
export interface LoanCommitment {
  notional: number;
  remainingMonths: number;
  annualInterestRate: number;
  annualPd: number;
  lgd: number;
  maxLtv?: number;
  fixedPeriodMonths?: number;
}

export interface LoanPipelineState {
  demandNotional: number;
  approvedNotional: number;
  committedNotional: number;
  /** Absent on legacy saves, which carry only the aggregate commitment. */
  offers?: LoanCommitment[];
}

export type LoanPipelineMap = Partial<Record<ProductType, LoanPipelineState>>;
export type LoanWorkoutPipelineMap = Partial<Record<ProductType, LoanWorkoutBucket[]>>;

export interface IltrResult {
  month: number;
  monthTarget: number;
  auctionDate: string;
  settlementDate: string;
  maturityDate: string;
  requested: number;
  allocated: number;
  spreadBps: number;
  marginal: number;
  total: number;
  peerAwards: Record<'A' | 'B' | 'C', number>;
}

export interface ContractualMaturityBucket {
  facility?: 'ILTR' | 'STR';
  spreadBps?: number;
  settlementDate?: string;
  maturityDate?: string;
  daysToMaturity?: number;
  /** Gilt market value required at this BoE drawing's contractual haircut. */
  pledgedGilts?: number;
  tenorMonths: number;
  monthsToMaturity: number;
  notional: number;
  rate: number;
}

export type FundingLadderMap = Partial<Record<ProductType, ContractualMaturityBucket[]>>;
export type AssetMaturityLadderMap = Partial<Record<ProductType, ContractualMaturityBucket[]>>;

export interface ProvisionStock {
  stage1: number;
  stage2: number;
  stage3: number;
  total: number;
}

export interface InterestRateHedge {
  fairValue?: number;
  id: string;
  direction: 'payFixedReceiveFloat' | 'receiveFixedPayFloat';
  notional: number;
  fixedRate: number;
  maturityMonths: number;
  monthsRemaining: number;
}

export interface CapitalPolicyState {
  dividendPayoutRatio: number;
  at1CouponMode: 'auto' | 'pay' | 'skip';
}

export interface MortgagePolicyState {
  /** Maximum LTV offered on new mortgages. */
  maxLtv: number;
  /** Representative initial fixed-rate period on new mortgages. */
  fixedPeriodMonths: number;
}

/** Current UI defaults for explicit gilt trades. This is not a standing rebalance instruction. */
export interface TreasuryPolicyState {
  giltShareOfHqla: number;
  giltDurationYears: number;
}

export interface EarningsObservation {
  months: number;
  netIncome: number;
  commonIncome: number;
  shares: number;
}

export interface EquityMarketState {
  sharesOutstanding: number;
  sharePrice: number;
  marketCap: number;
  /** Legacy save field: exponentially smoothed annualised EPS, never a rolling TTM. */
  epsTtm: number;
  smoothedAnnualisedEps?: number;
  /** Actual trailing common earnings / time-weighted shares; null until 12 months are observed. */
  trailingEps?: number | null;
  trailingEarningsMonths?: number;
  trailingNetIncome?: number;
  trailingCommonIncome?: number;
  trailingWeightedAverageShares?: number;
  earningsHistory?: EarningsObservation[];
  peMultiple: number;
  bookValuePerShare?: number;
  priceToBook?: number;
  fairValuePerShare?: number;
}

export interface SimulationTime {
  step: number;
  date: Date;
  stepLengthMonths: number;
}

export interface BehaviouralState {
  riskAppetite?: { cet1: number; leverage: number; lcr: number; nsfr: number; irrbbEveLimit?: number };
  depositFranchiseStrength: number;
  ratingNotchOffset: number;
  depositRateLagMemory?: Partial<Record<ProductType, number>>;
  depositUnderpricingMonths?: Partial<Record<ProductType, number>>;
  depositStabilityIndex?: Partial<Record<ProductType, number>>;
  underwritingTightness?: Partial<Record<ProductType, number>>;
  capitalPolicy?: CapitalPolicyState;
  mortgagePolicy?: MortgagePolicyState;
  treasuryPolicy?: TreasuryPolicyState;
  termDepositTenorMonths?: number;
  /** Approximate share of retail deposits protected by FSCS limits. */
  insuredRetailDepositShare?: number;
  /** Approximate share of total deposits represented by the largest depositor/group. */
  largeDepositorShare?: number;
  fundingConfidenceScore?: number;
  fundingConfidenceState?: FundingConfidenceState;
  confidenceUpgradeProgressMonths?: number;
}

export interface FinancialState {
  balanceSheet: BalanceSheet;
  capital: CapitalState;
  provisionStock: ProvisionStock;
  hedges: InterestRateHedge[];
  incomeStatement: IncomeStatement;
  cashFlowStatement: CashFlowStatement;
}

export interface RiskState {
  riskMetrics: RiskMetrics;
  compliance: ComplianceStatus;
  pillar2A?: Pillar2AAssessmentState;
  osii?: OsiiAssessmentState;
  leverageFramework?: LeverageFrameworkAssessmentState;
}

export interface SimulationStatus {
  isInResolution: boolean;
  hasFailed: boolean;
}

export interface BankState {
  iltr?: { seed: number; history: IltrResult[] };
  time: SimulationTime;
  financial: FinancialState;
  risk: RiskState;
  /** Optional, opt-in management accountability layer. */
  threeYearPlan?: ThreeYearPlanState;
  /** Capital-markets execution history and effective issued-instrument terms. */
  capitalMarkets?: CapitalMarketsState;
  equityMarket: EquityMarketState;
  market: MarketState;
  behaviour: BehaviouralState;
  loanCohorts: LoanCohortsMap;
  pendingLoanModificationGainLoss?: number;
  pendingLoanDerecognitionGainLoss?: number;
  /** POCI impairment gains/losses booked on changes to expected recoveries. */
  pendingPociImpairmentGainLoss?: number;
  /** Purchased/originated credit-impaired assets have individual cash-flow ledgers. */
  pociAssets?: PociAsset[];
  /** Payment history survives transfer into workout and final resolution. */
  borrowerPaymentHistory?: Record<string, BorrowerPaymentRecord[]>;
  loanPipelines: LoanPipelineMap;
  workoutPipelines: LoanWorkoutPipelineMap;
  fundingLadders: FundingLadderMap;
  /** Contractual maturity ladders for assets; separated from liability funding ladders. */
  assetMaturityLadders?: AssetMaturityLadderMap;
  /** Last closed period's compact product, credit, market and liquidity flows. */
  periodFlows?: PeriodFlowDiagnostics;
  status: SimulationStatus;
}
