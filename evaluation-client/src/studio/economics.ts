import type { StudioAggregate, StudioCandidateState, StudioDefinition, StudioEconomicMetric, StudioEconomicPoint, StudioMetricStats } from './types.js';
import { candidateForTrial, seedForTrial } from './trials.js';

const record = (value: unknown): Record<string, unknown> => value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
const finite = (value: unknown): number | null => typeof value === 'number' && Number.isFinite(value) ? value : null;

export const ECONOMIC_METRICS: StudioEconomicMetric[] = [
  'netIncome', 'totalAssets', 'marketCap', 'sharePrice', 'cet1', 'lcr', 'nsfr', 'leverage', 'totalCapital',
  'customerDeposits', 'grossLoans', 'dividends', 'cumulativeProfit', 'cumulativeDividends', 'cet1Headroom',
];

/** Use aligned monthly close data from the server's player export, not sampled telemetry.
 * The opening P&L is not a flow generated during the evaluation. Missing fields stay null.
 */
export const economicMetricsFromExport = (payload: unknown): StudioEconomicPoint[] => {
  const run = record(record(record(payload).extract).run);
  const series = record(run.series);
  const months = series.months;
  if (!Array.isArray(months)) return [];
  const values = record(series.values);
  const at = (key: string, index: number) => {
    const row = values[key];
    return Array.isArray(row) ? finite(row[index]) : null;
  };
  let cumulativeProfit: number | null = 0;
  let cumulativeDividends: number | null = 0;
  const data: StudioEconomicPoint[] = [];
  for (const [step, month] of months.entries()) {
    if (typeof month !== 'string' || !/^\d{4}-\d{2}$/.test(month)) return [];
    const netIncome = step > 0 ? at('netProfit', step) : null;
    const dividends = step > 0 ? at('dividends', step) : null;
    if (step > 0) {
      cumulativeProfit = cumulativeProfit !== null && netIncome !== null ? cumulativeProfit + netIncome : null;
      cumulativeDividends = cumulativeDividends !== null && dividends !== null ? cumulativeDividends + dividends : null;
    }
    const cet1 = at('cet1', step);
    const requirement = at('cet1Requirement', step);
    data.push({
      step, month, netIncome, dividends, cumulativeProfit, cumulativeDividends,
      totalAssets: at('assets', step), marketCap: at('marketCap', step), sharePrice: at('sharePrice', step),
      cet1, lcr: at('lcr', step), nsfr: at('nsfr', step), leverage: at('leverage', step),
      totalCapital: at('totalCapital', step), customerDeposits: at('deposits', step), grossLoans: at('loansGross', step),
      cet1Headroom: cet1 !== null && requirement !== null ? cet1 - requirement : null,
    });
  }
  return data;
};

const stats = (points: number[]): StudioMetricStats | undefined => {
  if (!points.length) return undefined;
  const sorted = [...points].sort((a, b) => a - b);
  const mean = sorted.reduce((sum, value) => sum + value, 0) / sorted.length;
  const middle = Math.floor(sorted.length / 2);
  const median = sorted.length % 2 === 0 ? (sorted[middle - 1]! + sorted[middle]!) / 2 : sorted[middle]!;
  const stdDev = sorted.length > 1
    ? Math.sqrt(sorted.reduce((sum, value) => sum + (value - mean) ** 2, 0) / (sorted.length - 1)) : 0;
  return { n: sorted.length, mean, median, min: sorted[0]!, max: sorted.at(-1)!, stdDev };
};

const terminalReason = (item: StudioCandidateState): unknown => item.result?.terminalReason;
const fullHorizon = (item: StudioCandidateState, horizon: number): boolean =>
  item.status === 'completed' && terminalReason(item) === 'horizon_reached' && Number(item.result?.simulationStep) >= horizon;
export const aggregateTrials = (
  definition: StudioDefinition,
  items: StudioCandidateState[],
  series: ReadonlyMap<string, StudioEconomicPoint[]>,
): StudioAggregate[] => {
  const endpoints = new Map<string, StudioEconomicPoint>();
  for (const [candidateId, points] of series) {
    const point = points.find(point => point.step === definition.horizonMonths);
    if (point) endpoints.set(candidateId, point);
  }
  const groups = new Map<string, StudioCandidateState[]>();
  const baselineEndpoints = new Map<number, StudioEconomicPoint>();
  for (const item of items) {
    if (item.status === 'deleted') continue;
    const model = candidateForTrial(definition, item);
    if (!model) continue;
    const group = groups.get(model.id) ?? [];
    group.push(item);
    groups.set(model.id, group);
    if (item.baseline && fullHorizon(item, definition.horizonMonths)) {
      const point = endpoints.get(item.candidateId);
      if (point) baselineEndpoints.set(seedForTrial(definition, item), point);
    }
  }
  const order = new Map(definition.candidates.map((candidate, index) => [candidate.id, index]));
  return [...groups.entries()].sort(([a], [b]) => (order.get(a) ?? Number.MAX_SAFE_INTEGER) - (order.get(b) ?? Number.MAX_SAFE_INTEGER)).flatMap(([modelCandidateId, group]): StudioAggregate[] => {
    const model = candidateForTrial(definition, group[0]!);
    if (!model) return [];
    const baseline = Boolean(group[0]!.baseline);
    const completed = group.filter(item => item.status === 'completed');
    const survived = group.filter(item => fullHorizon(item, definition.horizonMonths));
    const metrics: StudioAggregate['metrics'] = {};
    const pairedVsBaseline: StudioAggregate['pairedVsBaseline'] = {};
    for (const key of ECONOMIC_METRICS) {
      const samples: number[] = [];
      const paired: number[] = [];
      for (const item of survived) {
        const value = finite(endpoints.get(item.candidateId)?.[key]);
        if (value === null) continue;
        samples.push(value);
        const baselineValue = finite(baselineEndpoints.get(seedForTrial(definition, item))?.[key]);
        if (!baseline && baselineValue !== null) paired.push(value - baselineValue);
      }
      const dist = stats(samples);
      if (dist) metrics[key] = dist;
      const deltas = stats(paired);
      if (deltas) pairedVsBaseline[key] = deltas;
    }
    return [{
      modelCandidateId, label: model.label, model: model.model, baseline, totalRuns: group.length,
      completedRuns: completed.length, survivedRuns: survived.length,
      bankFailures: completed.filter(item => terminalReason(item) === 'bank_failure').length,
      earlyFinishes: completed.filter(item => terminalReason(item) === 'model_finished').length,
      budgetExhausted: group.filter(item => terminalReason(item) === 'budget_exhausted').length,
      failedRuns: group.filter(item => item.status === 'failed' && terminalReason(item) !== 'budget_exhausted' && terminalReason(item) !== 'interrupted').length,
      metrics, pairedVsBaseline,
    }];
  });
};
