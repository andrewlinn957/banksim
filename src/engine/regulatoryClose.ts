import type { PayoutDecision } from './distributionLimit';
import { BankState } from '../domain/bankState';
import { SimulationConfig } from '../domain/config';
import { calculateRiskMetrics, evaluateCompliance } from './metrics';
import { stepFundingConfidenceState } from './fundingConfidence';
import { createSimulationEvent, SimulationEvent } from './simulationEvents';

/**
 * Recomputes prudential metrics and compliance at the regulatory-close boundary.
 * Funding confidence can transition before a final recomputation because the transition itself
 * affects market-access assumptions embedded in the metrics.
 */
export const computeMetrics = (
  state: BankState,
  config: SimulationConfig,
  events: SimulationEvent[],
  advanceConfidenceState = true,
  emitRegulatoryEvents = true,
  payoutDecision?: PayoutDecision
): void => {
  let metrics = calculateRiskMetrics({ state, config });
  if (config.behaviour.confidenceStateMachine && advanceConfidenceState) {
    stepFundingConfidenceState(state, config, metrics, events);
    metrics = calculateRiskMetrics({ state, config });
  }

  // Recalculate prudential ratios after settlement, but report the cap that
  // actually governed this close, before payouts consumed the headroom.
  if (payoutDecision) {
    metrics.maxPayoutRatio = payoutDecision.maxPayoutRatio;
    metrics.payoutConstraint = payoutDecision.payoutConstraint;
    metrics.payoutBlockedByInternalTarget = payoutDecision.payoutBlockedByInternalTarget;
  }
  state.risk.riskMetrics = metrics;
  state.risk.compliance = evaluateCompliance(metrics, config.riskLimits);
  state.behaviour.fundingConfidenceScore = metrics.fundingConfidenceScore;
  state.behaviour.fundingConfidenceState = metrics.fundingConfidenceState;

  state.status.hasFailed =
    state.status.hasFailed ||
    state.risk.compliance.cet1Breached ||
    Boolean(state.risk.compliance.ownFundsBreached) ||
    state.risk.compliance.leverageBreached;

  if (!emitRegulatoryEvents) return;

  if (state.risk.compliance.mdaTriggered) {
    events.push(createSimulationEvent('warning', 'CET1 has entered the combined buffer stack (MDA restrictions active)'));
  }
  if (metrics.praBufferBreached) {
    events.push(
      createSimulationEvent(
        'warning',
        'PRA buffer in use: prepare a capital recovery plan. This supervisory target is separate from automatic combined-buffer distribution restrictions.',
        ['capital']
      )
    );
  }
  if (state.risk.compliance.concentrationBreached) {
    events.push(
      createSimulationEvent(
        'warning',
        `Concentration limit breached (sector ${(metrics.sectorConcentration * 100).toFixed(1)}%, geography ${(metrics.geographyConcentration * 100).toFixed(1)}%)`
      )
    );
  }
  if (state.risk.compliance.lcrBreached || state.risk.compliance.nsfrBreached) {
    events.push(
      createSimulationEvent(
        'warning',
        'Liquidity recovery required: restore the buffer and protect funding access. A ratio breach alone does not end the game.'
      )
    );
  }
  if (state.status.hasFailed) {
    events.push(
      createSimulationEvent(
        'error',
        'Mandate ended: a capital minimum or cash obligation was breached. This is a game rule, not a legal resolution determination.'
      )
    );
  }
};
