import type { StudioCandidate, StudioCandidateState, StudioDefinition } from './types.js';

export const PASSIVE_ID = '__passive_baseline__';
const passiveCandidate: StudioCandidate = {
  id: PASSIVE_ID, label: 'Do nothing', adapter: 'mock', model: 'banksim-passive',
};

export const candidateForTrial = (definition: StudioDefinition, item: StudioCandidateState): StudioCandidate | undefined =>
  item.baseline ? passiveCandidate : definition.candidates.find(candidate => candidate.id === (item.modelCandidateId ?? item.candidateId));

export const seedForTrial = (definition: StudioDefinition, item: StudioCandidateState): number =>
  item.seed ?? definition.seed;

export const makeTrials = (definition: StudioDefinition): StudioCandidateState[] => {
  const count = definition.trialCount ?? 1;
  // Legacy one-trial IDs are retained for existing history and artifact URLs.
  if (count === 1 && !definition.includePassiveBaseline) {
    return definition.candidates.map(item => ({ candidateId: item.id, status: 'pending' }));
  }
  const models = [...definition.candidates, ...(definition.includePassiveBaseline ? [passiveCandidate] : [])];
  return Array.from({ length: count }, (_, trialIndex) => models.map((model, index): StudioCandidateState => ({
    candidateId: `trial-${trialIndex + 1}-candidate-${index + 1}`,
    modelCandidateId: model.id,
    trialIndex,
    seed: definition.seed + trialIndex,
    ...(model === passiveCandidate ? { baseline: true } : {}),
    status: 'pending',
  }))).flat();
};
