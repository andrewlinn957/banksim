import { describe, expect, it } from 'vitest';
import { baseConfig } from '../config/baseConfig';
import { initialState } from '../config/initialState';
import { createSimulationEngine } from '../engine/simulation';
import { buildPlayerRunExtract } from './playerExport';

describe('shared player run export', () => {
  it('builds the existing player extract without exposing hidden seed or scenario fields', () => {
    const state = structuredClone(initialState);
    state.market.macroModel.rngSeed = 7654321;
    const config = structuredClone(baseConfig) as typeof baseConfig & { privateMarker?: string };
    config.global.initialPortfolioSeed = 1234567;
    config.privateMarker = 'PRIVATE-CONFIG-MARKER';
    (config.behaviour.ifrs9 as unknown as Record<string, unknown>).privateMarker = 'PRIVATE-ECL-CONFIG-MARKER';
    (config.behaviour.sharePriceModel as unknown as Record<string, unknown>).privateMarker = 'PRIVATE-VALUATION-CONFIG-MARKER';

    const extract = buildPlayerRunExtract({
      bankState: state,
      stateHistory: [state],
      simConfig: config,
      timeline: [],
      events: [],
    });
    const serialized = JSON.stringify(extract);

    expect(extract.format).toBe('banksim-run-extract');
    expect(extract.formatVersion).toBe(7);
    expect(extract.run.decisions).toEqual([]);
    expect(serialized).not.toContain('PRIVATE-CONFIG-MARKER');
    expect(serialized).not.toContain('PRIVATE-ECL-CONFIG-MARKER');
    expect(serialized).not.toContain('PRIVATE-VALUATION-CONFIG-MARKER');
    expect(serialized).not.toContain('7654321');
    expect(serialized).not.toContain('1234567');
    expect(serialized).not.toContain('scheduledShocks');
    expect(serialized).not.toContain('arcStages');
  });

  it('reconstructs price moves from the export without inventing contributions for older months', () => {
    const engine = createSimulationEngine();
    const close = (state: typeof initialState) =>
      engine.step({ state, config: baseConfig, actions: [], shocks: [] }).nextState;
    const previous = close(initialState);
    const current = close(previous);
    const old = previous.periodFlows!.shareValuation!;
    delete old.fundamentalLogReturn;
    delete old.sentimentLogReturn;
    const { series } = buildPlayerRunExtract({
      bankState: current,
      stateHistory: [initialState, previous, current],
      simConfig: baseConfig,
      timeline: [],
      events: [],
    }).run;
    const { fundamentalLogReturn, sentimentLogReturn } = series.sharePriceMoves;
    expect(fundamentalLogReturn).toEqual([null, null, expect.any(Number)]);
    expect(sentimentLogReturn).toEqual([null, null, expect.any(Number)]);
    const estimate = previous.equityMarket.sharePrice * Math.exp(fundamentalLogReturn[2]! + sentimentLogReturn[2]!);
    expect(estimate).toBeCloseTo(current.periodFlows!.shareValuation!.unconstrainedSharePrice, 9);
    const labels = series.valuationDiagnostics.legend.slice(1, -1).split(', ');
    expect(series.valuationDiagnostics.rows[2]).toHaveLength(34);
    expect(series.valuationDiagnostics.rows[2]![labels.indexOf('closing share price')])
      .toBeCloseTo(current.equityMarket.sharePrice, 4);
  });
});
