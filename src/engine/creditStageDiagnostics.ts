import type { BankState } from '../domain/bankState';
import { cohortArrearsStage2Gross } from './delinquency';

/** Gross funded exposures; PD averages cover performing cohorts only. */
export const creditStageDiagnostics = (state: BankState) => {
  const stageGross = { stage1: 0, stage2: 0, stage3: 0 };
  let performingGross = 0, referencePdSum = 0, currentPdSum = 0, stage2CureProbationGross = 0;
  for (const cohorts of Object.values(state.loanCohorts)) {
    for (const c of cohorts ?? []) {
      const gross = Math.max(0, c.outstandingPrincipal + (c.modificationAdjustment ?? 0));
      const late = c.stage === 'stage1' ? cohortArrearsStage2Gross(c) : 0;
      stageGross[c.stage] += gross - late;
      stageGross.stage2 += late;
      if (c.stage !== 'stage3') {
        performingGross += gross;
        referencePdSum += gross * (c.sicrReferenceAnnualPd ?? c.annualPd);
        currentPdSum += gross * (c.effectiveAnnualPd ?? c.annualPd);
      }
      if (c.stage === 'stage2' && (c.sicrCureMonths ?? 0) > 0) stage2CureProbationGross += gross;
    }
  }
  for (const buckets of Object.values(state.workoutPipelines ?? {})) {
    for (const b of buckets ?? []) stageGross.stage3 += Math.max(0,
      b.defaultedPrincipal + (b.modificationAdjustment ?? 0));
  }
  // Purchased/originated credit-impaired loans are Stage 3 from recognition.
  // Gross is initial-recovery-PV plus signed cumulative lifetime ECL changes.
  for (const asset of state.pociAssets ?? []) {
    stageGross.stage3 += Math.max(0,
      asset.netCarryingAmount + asset.cumulativeLossAllowance);
  }
  return {
    stageGross,
    performingReferenceAnnualPd: performingGross > 0 ? referencePdSum / performingGross : null,
    performingCurrentAnnualPd: performingGross > 0 ? currentPdSum / performingGross : null,
    stage2CureProbationGross,
  };
};

/** Risk and funding markets measure the same gross book, including workouts. */
export const creditStageShares = (state: BankState) => {
  const { stageGross: { stage1, stage2, stage3 } } = creditStageDiagnostics(state);
  const total = stage1 + stage2 + stage3;
  return {
    stage2Share: total > 0 ? stage2 / total : 0,
    stage3Share: total > 0 ? stage3 / total : 0,
    stage3Gross: stage3,
  };
};
