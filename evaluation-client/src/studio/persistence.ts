import { chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import type { StudioDefinition, StudioManifest } from './types.js';
import { usageForStoredRun } from './pricing.js';
import { candidateForTrial, makeTrials, seedForTrial } from './trials.js';

export interface StoredEval { directory: string; definition: StudioDefinition; manifest: StudioManifest }

const writeJson = (path: string, value: unknown): void => {
  const temporary = `${path}.tmp`;
  writeFileSync(temporary, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
  chmodSync(temporary, 0o600);
  renameSync(temporary, path);
};

export const studioRoot = (requested?: string): string => {
  const root = requested || process.env.BANKSIM_EVAL_HOME || join(process.env.HOME || '.', '.banksim-eval');
  mkdirSync(root, { recursive: true, mode: 0o700 });
  const evalRoot = resolve(root, 'evals');
  mkdirSync(evalRoot, { recursive: true, mode: 0o700 });
  chmodSync(evalRoot, 0o700);
  return evalRoot;
};

const safeId = (value: string): string => {
  if (!/^[A-Za-z0-9_-]{1,80}$/.test(value)) throw new Error('Invalid Eval ID');
  return value;
};

export const loadStoredEval = (root: string, id: string): StoredEval => {
  const directory = join(root, safeId(id));
  const definition = JSON.parse(readFileSync(join(directory, 'definition.json'), 'utf8')) as StudioDefinition;
  const manifest = JSON.parse(readFileSync(join(directory, 'manifest.json'), 'utf8')) as StudioManifest;
  if (definition.id !== id || manifest.evalId !== id) throw new Error('Stored Eval ID mismatch');
  for (const state of manifest.candidates) {
    // Derive paths from the current root, including after moving a Studio archive.
    if (state.outputDirectory) state.outputDirectory = join(directory, 'artifacts', safeId(state.candidateId));
  }
  return { directory, definition, manifest };
};

export const listStoredEvals = (root: string): Array<{ id: string; name: string; updatedAt: string; status: string; candidates: number }> => {
  return readdirSync(root, { withFileTypes: true }).filter((entry) => entry.isDirectory()).flatMap((entry) => {
    try {
      const stored = loadStoredEval(root, entry.name);
      return [{ id: stored.definition.id, name: stored.definition.name, updatedAt: stored.manifest.updatedAt, status: stored.manifest.status, candidates: stored.manifest.candidates.filter((item) => item.status !== 'deleted').length }];
    } catch { return []; }
  }).sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
};

export const listStoredRuns = (root: string): Array<Record<string, unknown>> => {
  return readdirSync(root, { withFileTypes: true }).filter((entry) => entry.isDirectory()).flatMap((entry) => {
    try {
      const stored = loadStoredEval(root, entry.name);
      return stored.manifest.candidates.flatMap((state) => {
        if (!state.runId || state.status === 'deleted') return [];
        const candidate = candidateForTrial(stored.definition, state);
        if (!candidate) return [];
        const usage = usageForStoredRun(state.outputDirectory, state.runId, candidate.model);
        const storedCost = state.result?.usage && typeof state.result.usage === 'object' ? state.result.usage as Record<string, unknown> : null;
        return [{
          evalId: stored.definition.id,
          evalName: stored.definition.name,
          updatedAt: stored.manifest.updatedAt,
          candidateId: state.candidateId,
          modelCandidateId: state.modelCandidateId ?? state.candidateId,
          trialIndex: state.trialIndex ?? 0,
          seed: seedForTrial(stored.definition, state),
          baseline: Boolean(state.baseline),
          candidateLabel: candidate.label,
          model: candidate.model,
          returnedModels: state.result?.returnedModels ?? [],
          adapter: state.baseline ? 'passive' : candidate.adapter,
          status: state.status,
          runId: state.runId,
          scenarioId: stored.definition.scenarioId,
          horizonMonths: stored.definition.horizonMonths,
          simulationStep: state.telemetry?.simulationStep ?? state.result?.simulationStep ?? null,
          telemetry: state.telemetry ?? null,
          progressSamples: state.progressSamples ?? [],
          terminalReason: state.result?.terminalReason ?? null,
          estimatedUsd: state.baseline ? 0 : typeof storedCost?.estimatedUsd === 'number' ? storedCost.estimatedUsd : usage?.estimatedUsd ?? null,
          inputTokens: state.baseline ? 0 : typeof storedCost?.inputTokens === 'number' ? storedCost.inputTokens : usage?.inputTokens ?? null,
          cachedInputTokens: state.baseline ? 0 : typeof storedCost?.cachedInputTokens === 'number' ? storedCost.cachedInputTokens : usage?.cachedInputTokens ?? null,
          outputTokens: state.baseline ? 0 : typeof storedCost?.outputTokens === 'number' ? storedCost.outputTokens : usage?.outputTokens ?? null,
          reasoningTokens: state.baseline ? 0 : typeof storedCost?.reasoningTokens === 'number' ? storedCost.reasoningTokens : usage?.reasoningTokens ?? null,
          pricingAsOf: state.baseline ? null : typeof storedCost?.pricingAsOf === 'string' ? storedCost.pricingAsOf : usage?.pricingAsOf ?? null,
          pricingSource: state.baseline ? 'No model calls' : typeof storedCost?.pricingSource === 'string' ? storedCost.pricingSource : usage?.pricingSource ?? null,
        }];
      });
    } catch { return []; }
  }).sort((a, b) => String(b.updatedAt).localeCompare(String(a.updatedAt)));
};

export const aggregateStatus = (manifest: StudioManifest): StudioManifest['status'] => {
  const remaining = manifest.candidates.filter((item) => item.status !== 'deleted');
  if (remaining.every((item) => item.status === 'completed')) return 'completed';
  return remaining.some((item) => item.status === 'completed') ? 'partial' : 'failed';
};

export const markStoredCandidateDeleted = (root: string, evalId: string, candidateId: string): void => {
  const stored = loadStoredEval(root, evalId);
  const state = stored.manifest.candidates.find((item) => item.candidateId === candidateId);
  if (!state) throw new Error('Candidate run not found in this Eval');
  if (state.status === 'deleted') return;
  if (state.outputDirectory) rmSync(state.outputDirectory, { recursive: true, force: true });
  state.status = 'deleted';
  delete state.runId;
  delete state.credentialId;
  delete state.outputDirectory;
  delete state.result;
  delete state.error;
  delete state.telemetry;
  delete state.progressSamples;
  stored.manifest.status = aggregateStatus(stored.manifest);
  updateStoredEval(stored);
};

export const saveNewEval = (root: string, definition: StudioDefinition): StoredEval => {
  const directory = join(root, safeId(definition.id));
  if (existsSync(directory)) throw new Error(`Eval ${definition.id} already exists`);
  mkdirSync(directory, { mode: 0o700 });
  const now = new Date().toISOString();
  const manifest: StudioManifest = {
    format: 'banksim-eval-studio', version: 1, evalId: definition.id, createdAt: now, updatedAt: now, status: 'draft',
    candidates: makeTrials(definition),
  };
  writeJson(join(directory, 'definition.json'), definition);
  writeJson(join(directory, 'manifest.json'), manifest);
  mkdirSync(join(directory, 'artifacts'), { recursive: true, mode: 0o700 });
  return { directory, definition, manifest };
};

export const updateStoredEval = (stored: StoredEval): void => {
  stored.manifest.updatedAt = new Date().toISOString();
  writeJson(join(stored.directory, 'manifest.json'), stored.manifest);
};
