import { chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import type { StudioCandidateState, StudioDefinition, StudioEconomicPoint, StudioManifest } from './types.js';
import { usageForStoredRun } from './pricing.js';
import { candidateForTrial, makeTrials, seedForTrial } from './trials.js';
import { ECONOMIC_METRICS, economicMetricsFromExport } from './economics.js';
import { deleteEconomicMetrics, readEconomicMetricCoverage, readEconomicMetrics, replaceEconomicMetrics } from './economic-store.js';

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

const readStoredEval = (root: string, id: string): StoredEval => {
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

const legacyMetrics = (value: unknown): StudioEconomicPoint[] | null => {
  if (!Array.isArray(value) || !value.length) return null;
  const points: StudioEconomicPoint[] = [];
  for (const valuePoint of value) {
    if (!valuePoint || typeof valuePoint !== 'object') return null;
    const point = valuePoint as StudioEconomicPoint;
    if (point.step !== points.length || typeof point.month !== 'string' || !/^\d{4}-(0[1-9]|1[0-2])$/.test(point.month)) return null;
    const normalized = { ...point };
    for (const key of ECONOMIC_METRICS) {
      // Older exports can lack some metrics. Missing values are SQL NULL, never zero.
      const metric = point[key];
      if (metric != null && (typeof metric !== 'number' || !Number.isFinite(metric))) return null;
      normalized[key] = metric ?? null;
    }
    points.push(normalized);
  }
  return points;
};

const migrationExportPath = (directory: string, state: StudioCandidateState): string | null => {
  if (!state.runId) return null;
  // Same output directory naming as openRunFiles; derive it from the current archive.
  const run = state.runId.replace(/[^A-Za-z0-9_-]/g, '_').replace(/^_+|_+$/g, '').slice(0, 180);
  return run ? join(directory, 'artifacts', safeId(state.candidateId), 'client-run', run, 'player-export.json') : null;
};

const migrateEconomicHistory = (root: string, stored: StoredEval): void => {
  const { manifest, definition, directory } = stored;
  const terminal = manifest.candidates.filter(state => state.status === 'deleted' || (state.runId && (state.status === 'completed' || state.status === 'failed')));
  if (!terminal.length) return;
  const existing = readEconomicMetricCoverage(root, definition.id);
  let existingPoints: Map<string, StudioEconomicPoint[]> | undefined;
  let changed = false;
  for (const state of terminal) {
    const candidateId = state.candidateId;
    if (state.status === 'deleted') {
      // A crash after committing the deletion marker may have left metrics or artifacts.
      if (existing.has(candidateId)) deleteEconomicMetrics(root, definition.id, candidateId);
      const artifactDirectory = join(directory, 'artifacts', safeId(candidateId));
      if (existsSync(artifactDirectory)) rmSync(artifactDirectory, { recursive: true, force: true });
      continue;
    }
    const result = state.result ?? {};
    const markStored = () => {
      if (result.economicMetricsStored !== true || 'economicMetrics' in result || 'economicMetricsMigrationAttempt' in result) {
        delete result.economicMetrics;
        delete result.economicMetricsMigrationAttempt;
        result.economicMetricsStored = true;
        state.result = result;
        changed = true;
      }
    };
    const lastStep = (points: StudioEconomicPoint[] | null | undefined) => points?.at(-1)?.step ?? -1;
    const dbStep = existing.get(candidateId) ?? -1;
    const manifestPoints = legacyMetrics(result.economicMetrics);
    const expectedStep = Math.max(
      lastStep(manifestPoints),
      Number.isSafeInteger(result.simulationStep) ? result.simulationStep as number : -1,
    );
    // SQLite wins over stale manifest data, unless a resume produced a newer export
    // and the database write failed. Never replace a longer series with a shorter one.
    if (dbStep >= 0 && dbStep >= expectedStep) {
      if (result.economicMetricsStored !== true && result.simulationStep === dbStep) {
        // A resumed run may have ended at the same step with a different outcome.
        // Refresh its SQL metadata without taking values from stale JSON.
        existingPoints ??= readEconomicMetrics(root, definition.id);
        const dbPoints = existingPoints.get(candidateId);
        if (dbPoints?.length) replaceEconomicMetrics(root, definition, state, dbPoints);
      }
      markStored();
      continue;
    }
    let points = manifestPoints;
    if (!points || lastStep(points) < expectedStep) {
      const exportPath = migrationExportPath(directory, state);
      if (exportPath && existsSync(exportPath)) {
        const stat = statSync(exportPath);
        const fingerprint = `${stat.size}:${stat.mtimeMs}`;
        if (result.economicMetricsMigrationAttempt !== fingerprint) {
          try {
            const exported = legacyMetrics(economicMetricsFromExport(JSON.parse(readFileSync(exportPath, 'utf8'))));
            if (lastStep(exported) > lastStep(points)) points = exported;
          } catch (error) {
            process.stderr.write(`Could not import economic metrics for ${definition.id}/${candidateId}: ${error instanceof Error ? error.message : 'invalid export'}\n`);
          }
          if (!points || lastStep(points) < expectedStep) {
            // Avoid rereading an unchanged malformed or incomplete export on every load. A replacement is retried.
            result.economicMetricsMigrationAttempt = fingerprint;
            state.result = result;
            changed = true;
          }
        }
      }
    }
    if (points?.length && lastStep(points) > dbStep) {
      // Commit rows first. A failed SQLite write must leave the legacy manifest intact.
      replaceEconomicMetrics(root, definition, state, points);
      if (lastStep(points) >= expectedStep) markStored();
      else {
        // An incomplete archive can still provide valid earlier points. Keep its
        // retry marker until the rest is available, without duplicating migrated rows.
        if (manifestPoints || Array.isArray(result.economicMetrics) && result.economicMetrics.length === 0) delete result.economicMetrics;
        delete result.economicMetricsStored;
        state.result = result;
        changed = true;
      }
    } else if (Array.isArray(result.economicMetrics) && result.economicMetrics.length === 0) {
      delete result.economicMetrics;
      changed = true;
    }
  }
  // A migration is not a newly updated evaluation; preserve its historical timestamp.
  if (changed) writeJson(join(directory, 'manifest.json'), manifest);
};

export const loadStoredEval = (root: string, id: string): StoredEval => {
  const stored = readStoredEval(root, id);
  migrateEconomicHistory(root, stored);
  return stored;
};

export const migrateStoredMetrics = (root: string): void => {
  for (const entry of readdirSync(root, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    try { loadStoredEval(root, entry.name); }
    catch (error) {
      // Keep the original manifest/export for retry; one broken archive should not block Studio.
      process.stderr.write(`Could not migrate Eval ${entry.name}: ${error instanceof Error ? error.message : 'migration failed'}\n`);
    }
  }
};

export const listStoredEvals = (root: string): Array<{ id: string; name: string; updatedAt: string; status: string; candidates: number }> => {
  return readdirSync(root, { withFileTypes: true }).filter((entry) => entry.isDirectory()).flatMap((entry) => {
    try {
      const stored = readStoredEval(root, entry.name);
      return [{ id: stored.definition.id, name: stored.definition.name, updatedAt: stored.manifest.updatedAt, status: stored.manifest.status, candidates: stored.manifest.candidates.filter((item) => item.status !== 'deleted').length }];
    } catch { return []; }
  }).sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
};

export const listStoredRuns = (root: string): Array<Record<string, unknown>> => {
  return readdirSync(root, { withFileTypes: true }).filter((entry) => entry.isDirectory()).flatMap((entry) => {
    try {
      const stored = readStoredEval(root, entry.name);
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
  const stored = readStoredEval(root, evalId);
  const state = stored.manifest.candidates.find((item) => item.candidateId === candidateId);
  if (!state) throw new Error('Candidate run not found in this Eval');
  const artifactDirectory = join(stored.directory, 'artifacts', safeId(candidateId));
  if (state.status !== 'deleted') {
    // Record the deletion before removing rows or artifacts, so an interrupted cleanup
    // cannot re-import a legacy export. A subsequent load or deletion retries cleanup.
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
  }
  deleteEconomicMetrics(root, evalId, candidateId);
  rmSync(artifactDirectory, { recursive: true, force: true });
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
