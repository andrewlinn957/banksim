import { chmodSync, existsSync, openSync, closeSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { ECONOMIC_METRICS } from './economics.js';
import { candidateForTrial, seedForTrial } from './trials.js';
import type { StudioCandidateState, StudioDefinition, StudioEconomicPoint } from './types.js';

const databasePath = (root: string): string => join(root, 'metrics.sqlite');
const schemaVersion = 1;
const metricColumn = (key: string): string => key.replace(/[A-Z]/g, character => '_' + character.toLowerCase());
const columns = ECONOMIC_METRICS.map(metricColumn);

function version(db: DatabaseSync): number {
  return Number(db.prepare('PRAGMA user_version').get()?.user_version);
}

function openWritable(root: string): DatabaseSync {
  const path = databasePath(root);
  if (!existsSync(path)) closeSync(openSync(path, 'a', 0o600));
  chmodSync(path, 0o600);
  const db = new DatabaseSync(path);
  try {
    db.exec('PRAGMA busy_timeout = 5000');
    db.exec('BEGIN IMMEDIATE');
    const current = version(db);
    if (current === 0) {
      db.exec(`
        CREATE TABLE IF NOT EXISTS economic_metrics (
          eval_id TEXT NOT NULL,
          candidate_id TEXT NOT NULL,
          run_id TEXT NOT NULL,
          model_candidate_id TEXT NOT NULL,
          model TEXT NOT NULL,
          trial_index INTEGER NOT NULL,
          seed INTEGER NOT NULL,
          baseline INTEGER NOT NULL CHECK (baseline IN (0, 1)),
          scenario_id TEXT,
          horizon_months INTEGER NOT NULL,
          run_status TEXT NOT NULL,
          terminal_reason TEXT,
          step INTEGER NOT NULL CHECK (step >= 0),
          month TEXT NOT NULL,
          ${columns.map(column => column + ' REAL').join(',\n          ')},
          PRIMARY KEY (eval_id, candidate_id, step)
        ) STRICT, WITHOUT ROWID;
        CREATE INDEX IF NOT EXISTS economic_metrics_run ON economic_metrics(run_id, step);
        CREATE INDEX IF NOT EXISTS economic_metrics_model ON economic_metrics(model, scenario_id, horizon_months, step);
        CREATE INDEX IF NOT EXISTS economic_metrics_comparison ON economic_metrics(eval_id, seed, baseline, step);
        PRAGMA user_version = ${schemaVersion};
      `);
    } else if (current !== schemaVersion) {
      throw new Error('Unsupported economic metrics database schema version: ' + current);
    }
    db.exec('COMMIT');
    return db;
  } catch (error) {
    try { db.exec('ROLLBACK'); } catch { /* no active transaction */ }
    db.close();
    throw error;
  }
}

/** Replace a run's complete recorded series in a transaction. Never clear valid rows
 * on an empty or failed export. A resumed run retains the same primary key. */
export const replaceEconomicMetrics = (
  root: string, definition: StudioDefinition, item: StudioCandidateState, points: StudioEconomicPoint[],
): void => {
  if (!points.length) return;
  const model = candidateForTrial(definition, item);
  if (!model || !item.runId || item.status === 'deleted') throw new Error('Metrics require an identified trial and run');
  for (const [index, point] of points.entries()) {
    if (point.step !== index || typeof point.month !== 'string' || !/^\d{4}-(0[1-9]|1[0-2])$/.test(point.month)) {
      throw new Error('Economic metrics must contain consecutive monthly observations starting at step zero');
    }
    for (const metric of ECONOMIC_METRICS) {
      const value = point[metric];
      if (value != null && (typeof value !== 'number' || !Number.isFinite(value))) {
        throw new Error('Invalid numeric value for ' + metric);
      }
    }
  }
  const db = openWritable(root);
  try {
    db.exec('BEGIN IMMEDIATE');
    const previous = db.prepare(`SELECT run_id, MAX(step) AS last_step FROM economic_metrics
      WHERE eval_id = ? AND candidate_id = ? GROUP BY run_id`).all(definition.id, item.candidateId);
    if (previous.some(row => row.run_id !== item.runId || Number(row.last_step) > points.at(-1)!.step)) {
      throw new Error('Cannot replace metrics for another run or regress a stored series');
    }
    db.prepare('DELETE FROM economic_metrics WHERE eval_id = ? AND candidate_id = ?').run(definition.id, item.candidateId);
    const fields = [
      'eval_id', 'candidate_id', 'run_id', 'model_candidate_id', 'model', 'trial_index', 'seed', 'baseline',
      'scenario_id', 'horizon_months', 'run_status', 'terminal_reason', 'step', 'month', ...columns,
    ];
    const insert = db.prepare(`INSERT INTO economic_metrics (${fields.join(', ')}) VALUES (${fields.map(() => '?').join(', ')})`);
    const terminalReason = typeof item.result?.terminalReason === 'string' ? item.result.terminalReason : null;
    for (const point of points) {
      insert.run(definition.id, item.candidateId, item.runId, model.id, model.model, item.trialIndex ?? 0,
        seedForTrial(definition, item), item.baseline ? 1 : 0, definition.scenarioId, definition.horizonMonths,
        item.status, terminalReason, point.step, point.month, ...ECONOMIC_METRICS.map(metric => point[metric] ?? null));
    }
    db.exec('COMMIT');
  } catch (error) {
    try { db.exec('ROLLBACK'); } catch { /* no active transaction */ }
    throw error;
  } finally { db.close(); }
};

/** Read just the requested evaluation; missing series and missing values stay absent/null. */
export const readEconomicMetrics = (root: string, evalId: string): Map<string, StudioEconomicPoint[]> => {
  const result = new Map<string, StudioEconomicPoint[]>();
  if (!existsSync(databasePath(root))) return result;
  // Allow SQLite to recover a hot rollback journal following a process crash.
  const db = new DatabaseSync(databasePath(root));
  try {
    db.exec('PRAGMA busy_timeout = 5000');
    const current = version(db);
    if (current === 0) return result;
    if (current !== schemaVersion) throw new Error('Unsupported economic metrics database schema version: ' + current);
    const rows = db.prepare(`SELECT candidate_id, step, month, ${columns.join(', ')}
      FROM economic_metrics WHERE eval_id = ? ORDER BY candidate_id, step`).all(evalId);
    for (const row of rows) {
      const candidateId = row.candidate_id as string;
      const point = { step: row.step, month: row.month };
      for (const metric of ECONOMIC_METRICS) Object.assign(point, { [metric]: row[metricColumn(metric)] });
      const series = result.get(candidateId) ?? [];
      series.push(point as unknown as StudioEconomicPoint);
      result.set(candidateId, series);
    }
    return result;
  } finally { db.close(); }
};

/** Metadata-only lookup for migration and archive repair; avoids reading every metric
 * during status polling. */
export const readEconomicMetricCoverage = (root: string, evalId: string): Map<string, number> => {
  const result = new Map<string, number>();
  if (!existsSync(databasePath(root))) return result;
  // Allow SQLite to recover a hot rollback journal following a process crash.
  const db = new DatabaseSync(databasePath(root));
  try {
    db.exec('PRAGMA busy_timeout = 5000');
    const current = version(db);
    if (current === 0) return result;
    if (current !== schemaVersion) throw new Error('Unsupported economic metrics database schema version: ' + current);
    for (const row of db.prepare(`SELECT candidate_id, MAX(step) AS last_step
      FROM economic_metrics WHERE eval_id = ? GROUP BY candidate_id`).all(evalId)) {
      result.set(row.candidate_id as string, Number(row.last_step));
    }
    return result;
  } finally { db.close(); }
};

export const deleteEconomicMetrics = (root: string, evalId: string, candidateId: string): void => {
  if (!existsSync(databasePath(root))) return;
  const db = openWritable(root);
  try {
    db.prepare('DELETE FROM economic_metrics WHERE eval_id = ? AND candidate_id = ?').run(evalId, candidateId);
  } finally { db.close(); }
};
