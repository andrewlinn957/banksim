import type { BankState } from './bankState';
import type { loanCarryingAmounts } from '../products/loanBalances';
import type { creditStageDiagnostics } from '../engine/creditStageDiagnostics';

/** Immutable closing observations for reports. Deliberately lacks the live loan ledgers,
 * so the compiler cannot pass a historical record to the simulation engine. */
export interface MonthlyReportingRecord extends Pick<BankState,
  'time' | 'financial' | 'risk' | 'market' | 'equityMarket' | 'behaviour' |
  'loanPipelines' | 'periodFlows' | 'status'> {
  reportingVersion: 1;
  loanCarrying: ReturnType<typeof loanCarryingAmounts>;
  creditStages: ReturnType<typeof creditStageDiagnostics>;
  grossLoanPrincipal: number;
  workoutStock: number;
  expectedRecoveries: number;
}

export type ReportingState = BankState | MonthlyReportingRecord;

export const isMonthlyReportingRecord = (state: ReportingState): state is MonthlyReportingRecord =>
  'reportingVersion' in state && state.reportingVersion === 1;
