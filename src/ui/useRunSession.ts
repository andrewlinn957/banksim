import { useCallback, useState } from 'react';
import { PlayerAction } from '../domain/actions';
import { BankState } from '../domain/bankState';
import { ActionTimelineEntry, RunRecord, RunSnapshot } from '../domain/runHistory';
import { Shock } from '../domain/shocks';
import { SimulationController } from '../application/simulationController';

interface SaveRunArgs {
  runId: string;
  scenarioId: string | null;
  initialState: BankState;
  finalState: BankState;
}

export const useRunSession = (controller: SimulationController, initialState: BankState, restored?: { timeline: ActionTimelineEntry[]; snapshots: RunSnapshot[] }) => {
  const [savedRuns, setSavedRuns] = useState<RunRecord[]>([]);
  const [currentTimeline, setCurrentTimeline] = useState<ActionTimelineEntry[]>(() => restored?.timeline ?? []);
  const [currentSnapshots, setCurrentSnapshots] = useState<RunSnapshot[]>(() => restored?.snapshots ?? [controller.createSnapshot(initialState)]);
  const [runCounter, setRunCounter] = useState(1);

  const appendStep = useCallback((nextState: BankState, actions: PlayerAction[], shocks: Shock[]) => {
    setCurrentTimeline((previous) => [
      ...previous,
      {
        step: nextState.time.step,
        actions: actions.map((action) => ({ ...action })),
        shocks: shocks.map((shock) => ({ ...shock })),
      },
    ]);
    setCurrentSnapshots((previous) => [...previous, controller.createSnapshot(nextState)]);
  }, [controller]);

  const reset = useCallback((state: BankState) => {
    setCurrentTimeline([]);
    setCurrentSnapshots([controller.createSnapshot(state)]);
  }, [controller]);

  const saveCurrent = useCallback(({ runId, scenarioId, initialState: runInitialState, finalState }: SaveRunArgs): RunRecord | null => {
    if (currentTimeline.length === 0 || currentSnapshots.length === 0) return null;
    const record = controller.toRunRecord({
      id: runId,
      label: `${scenarioId ?? 'sandbox'} run ${runCounter}`,
      initialState: runInitialState,
      finalState,
      timeline: currentTimeline,
      snapshots: currentSnapshots,
    });
    setSavedRuns((previous) => [record, ...previous]);
    setRunCounter((previous) => previous + 1);
    return record;
  }, [controller, currentSnapshots, currentTimeline, runCounter]);

  return {
    savedRuns,
    currentTimeline,
    currentSnapshots,
    appendStep,
    reset,
    saveCurrent,
  };
};
