import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, expect, it } from 'vitest';
import { parseStudioDefinition } from '../src/studio/definition';
import { economicMetricsFromExport } from '../src/studio/economics';
import { readEconomicMetrics } from '../src/studio/economic-store';
import {
  listStoredEvals, listStoredRuns, loadStoredEval, markStoredCandidateDeleted,
  migrateStoredMetrics, saveNewEval, studioRoot, updateStoredEval, type StoredEval,
} from '../src/studio/persistence';
import type { StudioCandidateState } from '../src/studio/types';

const directories: string[] = [];
afterEach(() => {
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true });
});

const setup = () => {
  const directory = mkdtempSync(join(tmpdir(), 'banksim-economic-migration-'));
  directories.push(directory);
  const root = studioRoot(directory);
  const definition = parseStudioDefinition({
    id: 'historical-eval', name: 'Historical Eval', prompt: 'Manage the bank.', objectives: ['Maintain capital'],
    serverUrl: 'http://localhost:8080', scenarioId: null, seed: 93, startDate: '2028-02-29', horizonMonths: 3,
    candidates: ['first', 'second'].map(id => ({ id, label: id, adapter: 'mock', model: 'test-model' })),
  });
  return { root, stored: saveNewEval(root, definition) };
};

const exportData = (lastStep = 1, value = 100) => ({
  extract: { run: { series: {
    months: ['2028-02', '2028-03', '2028-04', '2028-05'].slice(0, lastStep + 1),
    values: {
      assets: [value, value + 2, value + 3, value + 4].slice(0, lastStep + 1),
      netProfit: [null, 2, 3, 4].slice(0, lastStep + 1),
      cet1: [14, 15, 15, 15].slice(0, lastStep + 1),
      cet1Requirement: [10, 10, 10, 10].slice(0, lastStep + 1),
      dividends: [null, 1, 1, 2].slice(0, lastStep + 1),
    },
  } } },
});

const terminalCandidate = (stored: StoredEval, index: number, result: Record<string, unknown>): StudioCandidateState => {
  const candidate = stored.manifest.candidates[index]!;
  candidate.runId = `run-${candidate.candidateId}`;
  candidate.status = 'completed';
  candidate.outputDirectory = join(stored.directory, 'artifacts', candidate.candidateId);
  candidate.result = result;
  return candidate;
};

const writeExport = (candidate: StudioCandidateState, data: unknown): string => {
  const path = join(candidate.outputDirectory!, 'client-run', candidate.runId!, 'player-export.json');
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, JSON.stringify(data));
  return path;
};

it('backfills old manifest and export-only histories once, without changing historical timestamps', () => {
  const { root, stored } = setup();
  const dbPath = join(root, 'metrics.sqlite');
  expect(loadStoredEval(root, stored.definition.id).manifest.status).toBe('draft');
  expect(existsSync(dbPath)).toBe(false);
  const data = exportData();
  const points = economicMetricsFromExport(data);
  const { totalCapital: _unavailable, ...olderOpeningPoint } = points[0]!;
  terminalCandidate(stored, 0, { simulationStep: 1, economicMetrics: [olderOpeningPoint, points[1]] });
  const second = terminalCandidate(stored, 1, { simulationStep: 2 });
  const secondData = exportData(2, 200);
  const artifact = writeExport(second, secondData);
  updateStoredEval(stored);
  const previousUpdatedAt = stored.manifest.updatedAt;
  // Routine list polling should not parse exports or create a database.
  expect(listStoredEvals(root)).toHaveLength(1);
  expect(listStoredRuns(root)).toHaveLength(2);
  expect(existsSync(dbPath)).toBe(false);
  migrateStoredMetrics(root);
  const migrated = loadStoredEval(root, stored.definition.id);
  expect(migrated.manifest.updatedAt).toBe(previousUpdatedAt);
  expect(migrated.manifest.candidates.map(candidate => candidate.result?.economicMetricsStored)).toEqual([true, true]);
  expect(migrated.manifest.candidates.every(candidate => !('economicMetrics' in candidate.result!))).toBe(true);
  const metrics = readEconomicMetrics(root, stored.definition.id);
  expect(metrics.get('first')).toEqual(points);
  expect(metrics.get('second')).toEqual(economicMetricsFromExport(secondData));
  expect(JSON.parse(readFileSync(artifact, 'utf8'))).toEqual(secondData);

  const manifestPath = join(stored.directory, 'manifest.json');
  const historicalTime = new Date('2020-01-01T00:00:00Z');
  utimesSync(manifestPath, historicalTime, historicalTime);
  loadStoredEval(root, stored.definition.id);
  migrateStoredMetrics(root);
  expect(statSync(manifestPath).mtimeMs).toBe(historicalTime.getTime());
  expect(readEconomicMetrics(root, stored.definition.id)).toEqual(metrics);
});

it('repairs a missing database on archive restore and imports a longer resumed export without regressing the series', () => {
  const { root, stored } = setup();
  const candidate = terminalCandidate(stored, 0, { simulationStep: 1, terminalReason: 'interrupted' });
  writeExport(candidate, exportData());
  updateStoredEval(stored);
  const migrated = loadStoredEval(root, stored.definition.id);
  rmSync(join(root, 'metrics.sqlite'));
  expect(migrated.manifest.candidates[0]!.result?.economicMetricsStored).toBe(true);
  loadStoredEval(root, stored.definition.id);
  expect(readEconomicMetrics(root, stored.definition.id).get('first')).toEqual(economicMetricsFromExport(exportData()));

  // A resumed run saved a newer export but failed to update SQLite.
  const resumed = loadStoredEval(root, stored.definition.id);
  const state = resumed.manifest.candidates[0]!;
  state.result = { simulationStep: 3, terminalReason: 'horizon_reached' };
  const latest = exportData(3);
  writeExport(state, latest);
  updateStoredEval(resumed);
  loadStoredEval(root, stored.definition.id);
  expect(readEconomicMetrics(root, stored.definition.id).get('first')).toEqual(economicMetricsFromExport(latest));

  // A stale JSON save from before the resume must not overwrite the longer series.
  resumed.manifest.candidates[0]!.result = { simulationStep: 1, economicMetrics: economicMetricsFromExport(exportData(1, 777)) };
  updateStoredEval(resumed);
  const repaired = loadStoredEval(root, stored.definition.id);
  expect(repaired.manifest.candidates[0]!.result?.economicMetrics).toBeUndefined();
  expect(readEconomicMetrics(root, stored.definition.id).get('first')).toEqual(economicMetricsFromExport(latest));
});

it('retains legacy data if the database cannot be written and retries when repaired', () => {
  const { root, stored } = setup();
  const points = economicMetricsFromExport(exportData());
  terminalCandidate(stored, 0, { simulationStep: 1, economicMetrics: points });
  updateStoredEval(stored);
  const path = join(root, 'metrics.sqlite');
  const db = new DatabaseSync(path);
  db.exec('PRAGMA user_version = 999');
  db.close();
  const manifest = join(stored.directory, 'manifest.json');
  const before = readFileSync(manifest, 'utf8');
  expect(() => loadStoredEval(root, stored.definition.id)).toThrow(/schema version/);
  expect(readFileSync(manifest, 'utf8')).toBe(before);
  rmSync(path);
  expect(loadStoredEval(root, stored.definition.id).manifest.candidates[0]!.result?.economicMetricsStored).toBe(true);
  expect(readEconomicMetrics(root, stored.definition.id).get('first')).toEqual(points);
});

it('retries a repaired export and removes archived or interrupted-deletion metrics without resurrecting rows', () => {
  const { root, stored } = setup();
  const first = terminalCandidate(stored, 0, { simulationStep: 1 });
  const exportPath = writeExport(first, { extract: {} });
  const second = terminalCandidate(stored, 1, { simulationStep: 1 });
  const data = exportData();
  writeExport(second, data);
  updateStoredEval(stored);
  const firstPass = loadStoredEval(root, stored.definition.id);
  expect(firstPass.manifest.candidates[0]!.result?.economicMetricsMigrationAttempt).toBeTypeOf('string');
  expect(readEconomicMetrics(root, stored.definition.id).has('first')).toBe(false);
  writeFileSync(exportPath, JSON.stringify(data));
  const repaired = loadStoredEval(root, stored.definition.id);
  expect(repaired.manifest.candidates[0]!.result?.economicMetricsStored).toBe(true);
  expect(repaired.manifest.candidates[0]!.result?.economicMetricsMigrationAttempt).toBeUndefined();

  // Crash after committing the deletion marker, before deleting SQLite rows and artifacts.
  repaired.manifest.candidates[0]!.status = 'deleted';
  delete repaired.manifest.candidates[0]!.runId;
  delete repaired.manifest.candidates[0]!.result;
  delete repaired.manifest.candidates[0]!.outputDirectory;
  updateStoredEval(repaired);
  expect(readEconomicMetrics(root, stored.definition.id).has('first')).toBe(true);
  loadStoredEval(root, stored.definition.id);
  expect(readEconomicMetrics(root, stored.definition.id).has('first')).toBe(false);
  expect(existsSync(exportPath)).toBe(false);
  expect(readEconomicMetrics(root, stored.definition.id).has('second')).toBe(true);

  markStoredCandidateDeleted(root, stored.definition.id, 'second');
  markStoredCandidateDeleted(root, stored.definition.id, 'second');
  migrateStoredMetrics(root);
  expect(readEconomicMetrics(root, stored.definition.id).size).toBe(0);
  expect(existsSync(second.outputDirectory!)).toBe(false);
});
