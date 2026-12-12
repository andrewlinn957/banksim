export type FundingConfidenceState = 'strong' | 'stable' | 'watch' | 'stressed';

export interface CapitalState {
  cet1: number;
  at1: number;
  tier2?: number;
  accumulatedOCI: number;
}

/** Numerator and denominator captured at the same regulatory close as the ratios. */
export interface CapitalReconciliation {
  coreCet1: number;
  accumulatedOCI: number;
  ociInclusionRate: number;
  includedOCI: number;
  excludedOCI: number;
  regulatoryDeductions: number;
  otherAdjustments: number;
  regulatoryCet1: number;
  at1: number;
  eligibleTier2: number;
  tier1: number;
  totalCapital: number;
  creditRwa: number;
  commitmentRwa: number;
  operationalRiskRwa: number;
  counterpartyRiskRwa: number;
  otherRwa: number;
  rwa: number;
  leverageExposure: number;
}

export interface Pillar2AComponentAmounts {
  creditRisk: number;
  singleNameConcentration: number;
  sectorConcentration: number;
  geographicConcentration: number;
  irrbb: number;
}

export interface Pillar2AAssessmentState {
  /** Variable Pillar 2A rate fixed at the latest 24-month SREP assessment. */
  assessedRate: number;
  grossRate: number;
  assessmentRwa: number;
  assessmentStep: number;
  assessmentDate: string;
  nextAssessmentStep: number;
  components: Pillar2AComponentAmounts;
  creditRisk: {
    benchmarkRwa: number;
    pillar1CreditRwa: number;
    shortfallRwa: number;
  };
  concentration: {
    singleNameHhi: number;
    sectorHhi: number;
    geographicHhi: number;
    wholesaleRwa: number;
    geographicPortfolioRwa: number;
  };
  irrbb: {
    worstLoss200bp: number;
    policyLimit: number;
    capitalConversionFactor: number;
    assessedAmount: number;
  };
  ps1520: {
    ukCcybPassThroughRate: number;
    initialOffsetRate: number;
    additionalOffsetRate: number;
    lowRiskEligible: boolean;
    mrelEqualsTcr: boolean;
  };
}

export type OsiiScopeRoute = 'belowCoreDepositThreshold' | 'largeDomesticBank' | 'ringFencedBankProxy';

export interface OsiiQuarterEndObservation {
  step: number;
  date: string;
  ukLeverageExposure: number;
}

export interface OsiiAssessmentState {
  /** O-SII rate fixed at the latest annual BankSim rate-setting review. */
  assessedRate: number;
  assessmentStep: number;
  nextAssessmentStep: number;
  effectiveYear: number;
  averageQuarterEndUkLeverageExposure: number;
  inScopeAtAssessment: boolean;
  scopeRouteAtAssessment: OsiiScopeRoute;
  quarterEndObservations: OsiiQuarterEndObservation[];
}

export type LeverageScopeRoute = 'belowThresholds' | 'retailDeposits' | 'nonUkAssets' | 'both';

export interface LeverageAccountingReferenceObservation {
  step: number;
  date: string;
  retailDeposits: number;
  nonUkAssets: number;
}

export interface LeverageFrameworkAssessmentState {
  inScope: boolean;
  scopeRoute: LeverageScopeRoute;
  assessmentStep: number;
  assessmentDate: string;
  nextAssessmentStep: number;
  averageRetailDeposits: number;
  averageNonUkAssets: number;
  accountingReferenceObservations: LeverageAccountingReferenceObservation[];
}

export interface RiskMetrics {
  capitalReconciliation?: CapitalReconciliation;
  internalLeverageTargetRatio?: number;
  internalLcrTargetRatio?: number;
  internalNsfrTargetRatio?: number;
  tier1Requirement?: number;
  totalCapitalRequirement?: number;
  pillar2ARate?: number;
  pillar2AAmount?: number;
  pillar2AGrossRate?: number;
  pillar2AOffsetRate?: number;
  pillar2ANextAssessmentStep?: number;
  capitalConservationBufferRate?: number;
  countercyclicalBufferRate?: number;
  ukCountercyclicalBufferRate?: number;
  ukRelevantCreditRwaShare?: number;
  osiiBufferRate?: number;
  combinedBufferRate?: number;
  osiiInScope?: boolean;
  osiiScopeRoute?: OsiiScopeRoute;
  osiiCoreDeposits?: number;
  osiiTradingAssets?: number;
  osiiTradingAssetsToTier1?: number;
  osiiCurrentUkLeverageExposure?: number;
  osiiTrailingAverageUkLeverageExposure?: number;
  osiiAssessedAverageUkLeverageExposure?: number;
  osiiNextThreshold?: number;
  osiiNextThresholdRate?: number;
  osiiNextAssessmentStep?: number;
  osiiThresholdScheduleYear?: number;
  leverageFrameworkInScope?: boolean;
  leverageFrameworkScopeRoute?: LeverageScopeRoute;
  leverageRetailDeposits?: number;
  leverageRetailDepositsThreeYearAverage?: number;
  leverageNonUkAssets?: number;
  leverageNonUkAssetsThreeYearAverage?: number;
  leverageRetailDepositThreshold?: number;
  leverageNonUkAssetThreshold?: number;
  leverageBaseRate?: number;
  leverageMinimumCet1Share?: number;
  leverageCclbRate?: number;
  leverageAlrbRate?: number;
  leverageCclbIndicativeRate?: number;
  leverageAlrbIndicativeRate?: number;
  leverageBufferRate?: number;
  leverageApplicableThresholdRate?: number;
  leverageCet1ThresholdRate?: number;
  leverageCet1Ratio?: number;
  leverageExpectationMissed?: boolean;
  leverageBufferShortfall?: boolean;
  leverageFrameworkNextAssessmentStep?: number;
  rwa: number;
  tier1Ratio?: number;
  totalCapitalRatio?: number;
  leverageExposure: number;
  cet1Ratio: number;
  cet1Requirement: number;
  minimumCet1Ratio?: number;
  minimumTier1Ratio?: number;
  minimumTotalCapitalRatio?: number;
  praBufferTarget?: number;
  praBufferBreached?: boolean;
  cet1Headroom: number;
  leverageRatio: number;
  hqla: number;
  lcr: number;
  depositQualityIndex: number;
  insuredRetailDepositShare?: number;
  largeDepositorShare?: number;
  termDepositShare?: number;
  asf: number;
  rsf: number;
  nsfr: number;
  fundingStressIndex: number;
  fundingConfidenceScore: number;
  fundingConfidenceState: FundingConfidenceState;
  internalCet1TargetRatio: number;
  internalCet1Headroom: number;
  payoutBlockedByInternalTarget: boolean;
  niiSensitivity100bp: number;
  eveSensitivity100bp: number;
  fundingMaturing3m: number;
  fundingMaturing12m: number;
  mdaTriggered: boolean;
  /** Executable share of positive profit before distributions at this close. */
  maxPayoutRatio: number;
  payoutConstraint?: string;
  sectorConcentration: number;
  geographyConcentration: number;
  concentrationHhi: number;
}

export interface CapitalBufferStack {
  conservationBuffer: number;
  countercyclicalBuffer: number;
  /** Legacy/manual systemic-buffer floor; calculated O-SII is otherwise supplied by the engine. */
  systemicBuffer: number;
  managementBuffer: number;
}

export interface CapitalPolicyLimits {
  defaultDividendPayoutRatio: number;
  at1CouponRateAnnual: number;
  at1DiscretionaryCet1Threshold: number;
  internalTargetBaseBuffer: number;
  internalTargetStressSensitivity: number;
  internalTargetConfidenceSensitivity: number;
  internalTargetMaxBuffer: number;
  /** Legacy scenario setting. The CET1 floor now determines the executable cap. */
  payoutRestrictionSlope?: number;
  at1InternalTargetHeadroom: number;
}

export interface ConcentrationLimits {
  maxSingleSectorShare: number;
  maxSingleGeographyShare: number;
}

export interface RwaAddOnLimits {
  operationalRisk?: number;
  counterpartyRisk?: number;
  otherAdjustments?: number;
}

export interface Pillar2ALimits {
  /** Optional scenario/manual floor retained for backwards-compatible scenario design. */
  totalRatio?: number;
  fixedAmount?: number;
  /** Capital-quality shares are game assumptions, separate from the periodic risk assessment. */
  cet1Share?: number;
  tier1Share?: number;
  assessmentIntervalMonths?: number;
  typicalWholesaleObligorExposure?: number;
  defaultIrrbbEveLimit?: number;
  /** BankSim scalar because the PRA does not publish a simple small-bank limit-to-capital conversion. */
  irrbbCapitalConversionFactor?: number;
  structuralCcybIncrease?: number;
  initialOffsetShare?: number;
  additionalOffsetShare?: number;
  additionalFloor?: number;
  /** BankSim assumptions until a full MREL / supervisory categorisation engine exists. */
  lowRiskSmallBankEligible?: boolean;
  mrelEqualsTcr?: boolean;
}

export interface RiskLimits {
  pillar2A?: Pillar2ALimits;
  praBufferRatio?: number;
  minCet1Ratio: number;
  minTier1Ratio?: number;
  minTotalCapitalRatio?: number;
  minLeverageRatio: number;
  minLcr: number;
  minNsfr: number;
  rwaAddOns?: RwaAddOnLimits;
  capitalBufferStack: CapitalBufferStack;
  capitalPolicy: CapitalPolicyLimits;
  concentration: ConcentrationLimits;
}

export interface ComplianceStatus {
  cet1Breached: boolean;
  ownFundsBreached?: boolean;
  leverageBreached: boolean;
  leverageExpectationMissed?: boolean;
  leverageBufferShortfall?: boolean;
  lcrBreached: boolean;
  nsfrBreached: boolean;
  concentrationBreached: boolean;
  mdaTriggered: boolean;
}
