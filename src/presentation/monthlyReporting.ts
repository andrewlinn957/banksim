import { AssetProductType as A } from '../domain/enums';
import { isMonthlyReportingRecord, type MonthlyReportingRecord, type ReportingState } from '../domain/monthlyReportingRecord';
import { loanCarryingAmounts } from '../products/loanBalances';
import { creditStageDiagnostics } from '../engine/creditStageDiagnostics';

export const reportLoanCarryingAmounts = (state: ReportingState) =>
  isMonthlyReportingRecord(state) ? state.loanCarrying : loanCarryingAmounts(state);

export const reportCreditStageDiagnostics = (state: ReportingState) =>
  isMonthlyReportingRecord(state) ? state.creditStages : creditStageDiagnostics(state);

/** The Boardroom uses contractual principal, which is not IFRS gross carrying amount.
 * Keep the existing summation order and portfolio scope. */
export const reportGrossLoanPrincipal = (state: ReportingState): number => {
  if (isMonthlyReportingRecord(state)) return state.grossLoanPrincipal;
  const products = [A.Mortgages, A.ConsumerLoans, A.CorporateLoans];
  const cohorts = products.flatMap(product => state.loanCohorts?.[product] ?? []);
  const workouts = products.flatMap(product => state.workoutPipelines?.[product] ?? []);
  return cohorts.reduce((n, c) => n + c.outstandingPrincipal, 0) +
    workouts.reduce((n, w) => n + w.defaultedPrincipal, 0);
};

export const reportWorkoutTotals = (state: ReportingState) => {
  if (isMonthlyReportingRecord(state)) return { workoutStock: state.workoutStock, expectedRecoveries: state.expectedRecoveries };
  const workouts = Object.values(state.workoutPipelines ?? {}).flatMap(buckets => buckets ?? []);
  return {
    workoutStock: workouts.reduce((sum, bucket) => sum + Math.max(0, bucket.defaultedPrincipal), 0),
    expectedRecoveries: workouts.reduce((sum, bucket) => sum + Math.max(0, bucket.defaultedPrincipal) * Math.max(0, Math.min(1, bucket.expectedRecoveryRate)), 0),
  };
};

/** Compute the observations once, using the unchanged financial/reporting calculations.
 * Period flows remain exact, including vintage order and all provision bridge diagnostics. */
export const createMonthlyReportingRecord = (state: ReportingState): MonthlyReportingRecord => {
  if (isMonthlyReportingRecord(state)) return state;
  const { time, financial, risk, market, equityMarket, behaviour, loanPipelines, periodFlows, status } = state;
  // Only the live engine needs the terms of each undrawn offer. Historical
  // department reports use the three product totals.
  const pipelineTotals = Object.fromEntries(Object.entries(loanPipelines).map(
    ([product, { demandNotional, approvedNotional, committedNotional }]) =>
      [product, { demandNotional, approvedNotional, committedNotional }]
  ));
  return {
    reportingVersion: 1,
    time, financial, risk, market, equityMarket, behaviour, loanPipelines: pipelineTotals, periodFlows, status,
    loanCarrying: loanCarryingAmounts(state),
    creditStages: creditStageDiagnostics(state),
    grossLoanPrincipal: reportGrossLoanPrincipal(state),
    ...reportWorkoutTotals(state),
  };
};
