import { describe, expect, it } from 'vitest';
import { prepareScenarioSession } from '../application/scenarioSession';
import { SimulationController } from '../application/simulationController';
import { createPlayerSessionState, closePlayerSessionMonth } from '../application/playerSession';
import { buildPlayerRunExtract } from '../application/playerExport';
import { buildAccountsReportData } from './reports/accounts';
import { buildBoardroomOverviewData } from './reports/overview';
import { buildCapitalHistoryData, CAPITAL_HISTORY_MEASURES, type CapitalHistoryUnit } from './reports/capitalHistory';
import { buildCreditLossesReportData } from './reports/creditLosses';
import { buildPerformanceReportData } from './reports/performance';
import { buildSharePriceReportData } from './reports/sharePrice';
import { departmentSummary, type Department } from '../game/departments';
import { createMonthlyReportingRecord } from './monthlyReporting';

describe('monthly reporting history', () => {
  it.each([null, 'wholesale-funding-reliance'])('preserves player reports for %s', (scenarioId) => {
    const prepared = prepareScenarioSession(scenarioId, { seed: 123456789, startDate: '2025-12-31T00:00:00.000Z' });
    const controller = new SimulationController(prepared.config);
    let session = createPlayerSessionState({ prepared, controller, scenarioId, runId: 'reporting-parity' });
    for (let month = 0; month < 12; month++) {
      if (month === 2) session = { ...session, actionForm: { ...session.actionForm, retailCurrentAccountRate: 'spread:-25' } };
      const next = closePlayerSessionMonth(session, controller);
      if (!next.accepted) break;
      session = next.session;
    }
    expect(session.stateHistory.length).toBeGreaterThan(2);
    const { bankState: state, stateHistory: full, config, timeline, eventLog, lastAttribution } = session;
    const compact = full.map(createMonthlyReportingRecord);
    expect(compact.every(record => !('loanCohorts' in record) && !('workoutPipelines' in record))).toBe(true);
    expect(buildAccountsReportData(state, compact)).toEqual(buildAccountsReportData(state, full));
    expect(buildCreditLossesReportData(compact)).toEqual(buildCreditLossesReportData(full));
    expect(buildSharePriceReportData(state, compact, config)).toEqual(buildSharePriceReportData(state, full, config));
    expect(buildBoardroomOverviewData(state, compact, [], lastAttribution, config)).toEqual(buildBoardroomOverviewData(state, full, [], lastAttribution, config));
    for (const department of ['Customers', 'Lending', 'Treasury', 'Capital'] as Department[]) {
      expect(departmentSummary(department, state, compact)).toEqual(departmentSummary(department, state, full));
    }
    for (const period of [3, 12] as const) {
      const { barHeightPx: compactBar, ...compactData } = buildPerformanceReportData(compact, period);
      const { barHeightPx: fullBar, ...fullData } = buildPerformanceReportData(full, period);
      expect(compactData).toEqual(fullData);
      expect(compactData.visiblePeriods.map(p => compactBar(p.profit))).toEqual(fullData.visiblePeriods.map(p => fullBar(p.profit)));
    }
    for (const unit of ['ratio', 'money', 'headroom'] as CapitalHistoryUnit[]) {
      const selected = CAPITAL_HISTORY_MEASURES.filter(measure => measure.unit === unit).map(measure => measure.label);
      expect(buildCapitalHistoryData(compact, unit, selected, 'all')).toEqual(buildCapitalHistoryData(full, unit, selected, 'all'));
    }
    const args = { bankState: state, simConfig: config, timeline, events: eventLog };
    expect(buildPlayerRunExtract({ ...args, stateHistory: compact })).toEqual(buildPlayerRunExtract({ ...args, stateHistory: full }));
  }, 60000);
});
