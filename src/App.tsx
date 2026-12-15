import type { MonthlyReportingRecord } from './domain/monthlyReportingRecord';
import { createMonthlyReportingRecord } from './presentation/monthlyReporting';
import DepartmentOffice from './components/DepartmentOffice';
import RiskAppetiteEditor, { RiskAppetite } from './components/RiskAppetiteEditor';
import PerformanceReport from './components/PerformanceReport';
import { Department } from './game/departments';
import { attentionReason, customerDeposits } from './game/management';
import Boardroom from './components/Boardroom';
import FunctionalNavigation from './components/FunctionalNavigation';
import FunctionalReportNavigation from './components/FunctionalReportNavigation';
import { useEffect, useMemo, useRef, useState } from 'react';
import { captureSparseMonth, type SparseMonth } from './application/replaySavePrototype';
import { postClosePolicy, type LoadedBrowserSession } from './application/productionReplaySave';
import { baseConfig } from './config/baseConfig';
import { BankState } from './domain/bankState';
import { PlayerAction } from './domain/actions';
import {
  BalanceSheetSide,
} from './domain/enums';
import RiskDashboard from './components/RiskDashboard';
import type { ActionFormState } from './application/playerControls';
import { buildDraftTransactionLabels, parseActionFormInputs } from './application/playerControls';
import { clearOneOffTransactions, createActionFormState } from './application/actionFormState';
import { useSimulationClock } from './ui/useSimulationClock';
import { prepareScenarioSession } from './application/scenarioSession';
import { useRunSession } from './ui/useRunSession';
import EventLog from './components/EventLog';
import ScenarioSelector from './components/ScenarioSelector';
import ScenarioBriefingPanel from './components/ScenarioBriefingPanel';
import { buildScenarioBriefing } from './game/scenarioBriefing';
import { scenarios, type Scenario } from './config/scenarios';
import { SimulationEvent } from './engine/simulation';
import { ComplianceStatus, RiskMetrics } from './domain/risks';
import RegMetricsPanel, { type RegulatoryMetric } from './components/RegMetricsPanel';
import LoansPanel from './components/LoansPanel';
import CreditLossesPanel from './components/CreditLossesPanel';
import CostsPanel from './components/CostsPanel';
import ReconciliationPanel from './components/ReconciliationPanel';
import { SimulationConfig } from './domain/config';
import { SimulationController } from './application/simulationController';
import AccountsPanel from './components/AccountsPanel';
import { formatCurrency, formatPct } from './utils/formatters';
import { buildScenarioProgressReport } from './presentation/reports/scenario';
import RunComparisonPanel from './components/RunComparisonPanel';
import { AttributionLineSelection, StepAttribution } from './domain/attribution';
import SharePricePanel from './components/SharePricePanel';
import HelpCenterPanel from './components/HelpCenterPanel';
import AttributionMechanicExplainer from './components/AttributionMechanicExplainer';
import { createDefaultThreeYearPlan } from './config/threeYearPlan';
import { buildCapitalMarketsPlanImpactText, buildPlayerCapitalMarketsQuote } from './presentation/quotes';
import { getCapitalMarketsInstrument } from './capitalMarkets/catalogue';
import { PRODUCTS } from './products/catalogue';
import { loanCarryingAmounts } from './products/loanBalances';
import { capitalReconciliation } from './engine/capitalReconciliation';
import { creditStageDiagnostics } from './engine/creditStageDiagnostics';
import { buildPlayerRunExtract } from './application/playerExport';
import { closePlayerSessionMonth, type BrowserPlayerSession } from './application/playerSession';
import { cancelPlayerSessionTransaction, queuePlayerSessionTransaction } from './application/playerSessionCommands';
import { summarizeQueuedPlayerTransactions, type QueuedPlayerTransaction, type PlayerTransactionKind } from './application/playerTransactions';
import { monthsForPlayerAdvance } from './application/playerTime';
import { SEED_SCHEME_VERSION } from './engine/seedScheme';
import { useBrowserAutosave } from './ui/browserAutosave';
import SaveCodeDialog from './components/SaveCodeDialog';
import { FinishRunDialog, LeaderboardPage } from './components/LeaderboardDialog';
import { leaderboardAvailable } from './ui/leaderboardClient';
import { LEADERBOARD_MONTH_LIMIT } from './application/leaderboard';

// Use the same seeded opening as the scenario/replay application layer.
const initialState = prepareScenarioSession(null).state;
let fallbackRunIdSequence = 0;
const createBrowserRunId = (): string => `browser-${globalThis.crypto?.randomUUID?.() ?? `${Date.now()}-${++fallbackRunIdSequence}`}`;


const App = ({ initialSession, onRestore }: { initialSession?: LoadedBrowserSession; onRestore?: (session: LoadedBrowserSession) => void } = {}) => {
  const [theme, setTheme] = useState<'light' | 'dark'>('light');
  const [simConfig, setSimConfig] = useState<SimulationConfig>(initialSession?.config ?? baseConfig);
  const controller = useMemo(() => new SimulationController(simConfig), [simConfig]);
  const [pendingRiskAppetite, setPendingRiskAppetite] = useState<RiskAppetite|null|undefined>(initialSession?.pendingRiskAppetite);
  const [bankState, setBankState] = useState<BankState>(initialSession?.bankState ?? initialState);
  const [browserRunId, setBrowserRunId] = useState(() => initialSession?.runId ?? createBrowserRunId());
  const [openingState, setOpeningState] = useState<BankState>(initialSession?.openingState ?? initialState);
  const [stateHistory, setStateHistory] = useState<MonthlyReportingRecord[]>(() => initialSession?.stateHistory ?? [createMonthlyReportingRecord(initialState)]);
  const [sparseJournal, setSparseJournal] = useState<SparseMonth[] | undefined>(() =>
    initialSession?.replayPolicy ?? (initialSession?.timeline.length ? undefined : []));
  const postCloseForm = useRef(initialSession
    ? postClosePolicy(initialSession, initialSession.replayPolicy)
    : createActionFormState(initialState, baseConfig));
  const [eventLog, setEventLog] = useState<SimulationEvent[]>(initialSession?.eventLog ?? []);
  const [actionForm, setActionForm] = useState<ActionFormState>(() => initialSession?.actionForm ?? createActionFormState(initialState, baseConfig));
  const [queuedTransactions, setQueuedTransactions] = useState<QueuedPlayerTransaction[]>(initialSession?.queuedTransactions ?? []);
  const [nextTransactionId, setNextTransactionId] = useState(initialSession?.nextTransactionId ?? 1);
  const [sessionRevision, setSessionRevision] = useState(initialSession?.revision ?? 0);
  const [capitalMarketsDraftArea, setCapitalMarketsDraftArea] = useState<'Capital' | 'Treasury' | null>(initialSession?.capitalMarketsDraftArea ?? null);
  const parsedActionForm = useMemo(() => parseActionFormInputs(actionForm, { bankState }), [actionForm, bankState]);
  const clockTickRef = useRef<() => void>(() => {});
  const clock = useSimulationClock({
    canRun: !bankState.status.hasFailed && !parsedActionForm.hasErrors,
    onTick: () => clockTickRef.current(),
    restoredSafetyPause: initialSession?.safetyPause,
  });
  const { autoRemaining, clockRunning, clockSpeed, setClockSpeed, pauseReason, safetyPause, setSafetyPause } = clock;
  const [lastAttribution, setLastAttribution] = useState<StepAttribution | null>(initialSession?.lastAttribution ?? null);
  const [selectedScenarioId, setSelectedScenarioId] = useState<string | null>(initialSession?.scenarioId ?? null);
  const [activeScenarioId, setActiveScenarioId] = useState<string | null>(initialSession?.scenarioId ?? null);
  const [scenarioDefinition, setScenarioDefinition] = useState<Scenario | null>(() => initialSession?.scenarioDefinition ?? scenarios.find(s => s.id === initialSession?.scenarioId) ?? null);
  const [sessionSeed, setSessionSeed] = useState(initialSession?.seed ?? baseConfig.global.initialPortfolioSeed ?? 123456789);
  const [saveDialog, setSaveDialog] = useState<'save' | 'load' | null>(null);
  const leaderboardHash = () => leaderboardAvailable && window.location.hash === '#leaderboard';
  const [showLeaderboard, setShowLeaderboard] = useState(leaderboardHash);
  useEffect(() => {
    const sync = () => setShowLeaderboard(leaderboardHash());
    window.addEventListener('hashchange', sync);
    return () => window.removeEventListener('hashchange', sync);
  }, []);
  useEffect(() => {
    if (showLeaderboard && clockRunning) clock.pause();
  }, [showLeaderboard, clockRunning, clock.pause]);
  const leaveLeaderboard = () => {
    if (!leaderboardHash()) return;
    window.history.replaceState(window.history.state, '', window.location.pathname + window.location.search);
    setShowLeaderboard(false);
  };
  const [finishRun, setFinishRun] = useState<{restart:boolean; scenario:string | null} | null>(null);
  const [activeTab, setActiveTab] = useState<string>('Boardroom');
  const [regulatoryMetric, setRegulatoryMetric] = useState<RegulatoryMetric>('capital');
  const [reportOriginDepartment, setReportOriginDepartment] = useState<Department|null>(null);
  const [helpSectionFocus, setHelpSectionFocus] = useState<string | null>(null);
  const [highlightedEventIds, setHighlightedEventIds] = useState<string[]>([]);
  const [selectedAttributionLine, setSelectedAttributionLine] = useState<AttributionLineSelection | null>(null);
  const [extractStatus, setExtractStatus] = useState<'idle'|'copied'|'failed'>('idle');
  const responsibleDepartment:Department = bankState.risk.riskMetrics.internalCet1Headroom<0 || bankState.risk.riskMetrics.cet1Ratio<=bankState.risk.riskMetrics.cet1Requirement || bankState.risk.riskMetrics.praBufferBreached || bankState.risk.compliance.ownFundsBreached || bankState.risk.riskMetrics.leverageRatio<=Math.max(simConfig.riskLimits.minLeverageRatio,bankState.behaviour.riskAppetite?.leverage??simConfig.riskLimits.minLeverageRatio*1.05) ? 'Capital':'Treasury';
  const openDepartment = (department: Department) => { leaveLeaderboard(); setReportOriginDepartment(null); setActiveDepartment(department); setIsActionsOpen(true); setActiveTab('Boardroom'); };
  const goToBoardroom = () => { leaveLeaderboard(); setReportOriginDepartment(null); setIsActionsOpen(false); setActiveTab('Boardroom'); };
  const openReport = (tab: string, metric?: RegulatoryMetric, origin: Department|null = null) => { leaveLeaderboard(); setIsActionsOpen(false); setReportOriginDepartment(origin); if(tab==='Regulatory'&&metric)setRegulatoryMetric(metric); setActiveTab(tab); };

  const startClock = (months: number) => clock.start(months);
  const pauseClock = () => clock.pause();

  const [isActionsOpen, setIsActionsOpen] = useState(false);
  const [activeDepartment, setActiveDepartment] = useState<Department>('Customers');
  const [runPeriod, setRunPeriod] = useState<'month' | 'quarter' | 'year' | 'auto'>('quarter');
  const navigationDepartment: Department | null = activeTab==='Boardroom' ? (isActionsOpen ? activeDepartment : null) : ['Loans','Credit Losses'].includes(activeTab) ? 'Lending' : ['Performance','Accounts','Share Price','Costs'].includes(activeTab) ? 'Capital' : activeTab==='Regulatory' ? reportOriginDepartment : null;
  const transactionSummaries = summarizeQueuedPlayerTransactions(queuedTransactions);
  const pendingActions = [
    ...transactionSummaries.map((transaction) => transaction.label),
    pendingRiskAppetite !== undefined ? 'Update internal risk appetite' : null,
  ].filter((item): item is string => item !== null);
  const draftTransactions = buildDraftTransactionLabels(actionForm);
  const runSession = useRunSession(controller, initialSession?.openingState ?? initialState, initialSession);
  const { savedRuns, currentTimeline, currentSnapshots } = runSession;
  const currentPlayerSession = useMemo<BrowserPlayerSession>(() => ({
    runId: browserRunId,
    revision: sessionRevision,
    seed: sessionSeed,
    seedSchemeVersion: SEED_SCHEME_VERSION,
    scenarioId: activeScenarioId,
    scenarioDefinition,
    config: simConfig,
    openingState,
    bankState,
    stateHistory,
    eventLog,
    lastAttribution,
    actionForm,
    capitalMarketsDraftArea,
    queuedTransactions,
    nextTransactionId,
    pendingRiskAppetite,
    timeline: currentTimeline,
    snapshots: currentSnapshots,
    safetyPause,
    safetyPauseDisableArmed: false,
    status: bankState.status.hasFailed ? 'bank_failure' : 'active',
  }), [browserRunId, sessionRevision, sessionSeed, activeScenarioId, scenarioDefinition, simConfig, openingState, stateHistory, bankState, eventLog, lastAttribution, actionForm, capitalMarketsDraftArea, queuedTransactions, nextTransactionId, pendingRiskAppetite, currentTimeline, currentSnapshots, safetyPause]);
  const autosave = useBrowserAutosave(currentPlayerSession, sparseJournal);
  const openSaveDialog = (mode: 'save' | 'load') => { pauseClock(); setSaveDialog(mode); };
  const threeYearPlanEnabled = Boolean(bankState.threeYearPlan?.enabled);
  const canToggleThreeYearPlan = activeScenarioId === null && bankState.time.step === stateHistory[0].time.step;
  const setThreeYearPlanMode = (enabled: boolean) => {
    if (!canToggleThreeYearPlan) return;
    const nextConfig: SimulationConfig = { ...simConfig, featureFlags: { ...(simConfig.featureFlags ?? {}), threeYearPlan: enabled } };
    const nextState: BankState = { ...bankState, threeYearPlan: enabled ? createDefaultThreeYearPlan(bankState) : undefined };
    setSimConfig(nextConfig); setBankState(nextState); setOpeningState(nextState); setStateHistory([createMonthlyReportingRecord(nextState)]); setBrowserRunId(createBrowserRunId());
    setQueuedTransactions([]); setNextTransactionId(1); setActionForm((current) => clearOneOffTransactions(current)); setSessionRevision(0); runSession.reset(nextState);
    setSparseJournal([]); postCloseForm.current = createActionFormState(nextState, nextConfig);
  };

  const totalEquity = useMemo(
    () =>
      bankState.financial.capital.cet1 +
      bankState.financial.capital.at1 +
      bankState.financial.capital.accumulatedOCI,
    [bankState.financial.capital]
  );
  const totalAssets = useMemo(
    () =>
      bankState.financial.balanceSheet.items
        .filter((i) => i.side === BalanceSheetSide.Asset)
        .reduce((sum, i) => sum + i.balance, 0),
    [bankState.financial.balanceSheet]
  );

  const roe = totalEquity > 0 ? bankState.financial.incomeStatement.netIncome * 12 / totalEquity : 0;
  const nim = totalAssets > 0 ? bankState.financial.incomeStatement.netInterestIncome * 12 / totalAssets : 0;

  const activeScenario = useMemo(
    () => scenarioDefinition ?? scenarios.find((s) => s.id === activeScenarioId) ?? null,
    [activeScenarioId, scenarioDefinition]
  );
  const selectedScenario = useMemo(
    () => scenarios.find((s) => s.id === selectedScenarioId) ?? null,
    [selectedScenarioId]
  );
  const scenarioBriefing = useMemo(
    () => buildScenarioBriefing(selectedScenario ?? activeScenario),
    [activeScenario, selectedScenario]
  );

  const failureSummary = buildFailureSummary(bankState.risk.compliance, bankState.risk.riskMetrics);
  const capitalMarketsQuote = useMemo(() => {
    const instrument=actionForm.capitalMarketsInstrument;
    const target=parsedActionForm.values.capitalMarketsTargetAmount;
    if(instrument==='none'||parsedActionForm.hasErrors||target===undefined||target<=0) return undefined;
    const definition=getCapitalMarketsInstrument(instrument);
    return buildPlayerCapitalMarketsQuote(bankState,simConfig,{
      instrument,
      targetAmount:target,
      maxDiscount:definition.pricingKind==='discount'?parsedActionForm.values.capitalMarketsMaxDiscount:undefined,
      maxSpreadBps:definition.pricingKind==='spread'?parsedActionForm.values.capitalMarketsMaxSpreadBps:undefined,
      tenorMonths:definition.permittedTenorMonths?.length?parsedActionForm.values.capitalMarketsTenorMonths:undefined,
    });
  },[actionForm.capitalMarketsInstrument,bankState,parsedActionForm,simConfig]);

  useEffect(() => {
    document.documentElement.setAttribute('data-theme', theme);
  }, [theme]);

  const recommendations = useMemo(() => {
    return controller.recommend(bankState);
  }, [bankState, simConfig]);
  const scenarioReport = useMemo(
    () => buildScenarioProgressReport({
      scenario: activeScenario,
      state: bankState,
      openingStep: stateHistory[0].time.step,
      config: simConfig,
      attribution: lastAttribution,
      recommendationTitles: recommendations.map((rec) => rec.title),
    }),
    [activeScenario, bankState, lastAttribution, recommendations, simConfig, stateHistory]
  );
  const scenarioScore = scenarioReport?.score ?? null;
  const scenarioDebrief = scenarioReport?.debrief ?? null;
  const handleRunNextMonth = (automatic = false) => {
    if (!automatic) clock.stop();
    if (bankState.status.hasFailed) return;
    const currentSession = currentPlayerSession;
    const close = closePlayerSessionMonth(currentSession, controller);
    if (close.accepted === false) {
      if (close.reason === 'terminal') return;
      setEventLog((prev) => [
        ...prev,
        {
          id: `ui-${Date.now()}`,
          severity: 'error',
          message: close.issues.length > 0
            ? `Cannot run step: ${close.issues[0].message}`
            : 'Cannot run step: fix action input validation errors first.',
          timestamp: Date.now(),
        },
      ]);
      return;
    }
    const { session, actions, shocks } = close;
    if (sparseJournal) {
      const row = captureSparseMonth({ ...currentSession, actionForm: postCloseForm.current }, currentSession);
      setSparseJournal([...sparseJournal, row]);
    }
    postCloseForm.current = session.actionForm;
    if (automatic) clock.afterAutomaticStep(session.bankState, simConfig);
    else clock.afterManualStep();
    setPendingRiskAppetite(undefined);
    setActionForm(session.actionForm);
    setCapitalMarketsDraftArea(session.capitalMarketsDraftArea ?? null);
    setQueuedTransactions(session.queuedTransactions);
    setNextTransactionId(session.nextTransactionId);
    setSessionRevision(session.revision);
    setBankState(session.bankState);
    setStateHistory(session.stateHistory.map(createMonthlyReportingRecord));
    setEventLog(session.eventLog);
    setLastAttribution(close.attribution);
    setHighlightedEventIds([]);
    setSelectedAttributionLine(null);
    runSession.appendStep(session.bankState, actions, shocks);
  };

  const queueTransaction = (kind: PlayerTransactionKind) => {
    pauseClock();
    const result = queuePlayerSessionTransaction(currentPlayerSession, kind);
    if (result.accepted === false) {
      setEventLog((previous) => [...previous, {
        id: `ui-queue-${Date.now()}`,
        severity: 'error',
        message: `Cannot queue transaction: ${result.issues[0]?.message ?? 'Check the transaction draft.'}`,
        timestamp: Date.now(),
      }]);
      return;
    }
    setActionForm(result.session.actionForm);
    setCapitalMarketsDraftArea(result.session.capitalMarketsDraftArea ?? null);
    setQueuedTransactions(result.session.queuedTransactions);
    setNextTransactionId(result.session.nextTransactionId);
    setSessionRevision(result.session.revision);
  };

  const cancelQueuedTransaction = (id: number) => {
    pauseClock();
    const result = cancelPlayerSessionTransaction(currentPlayerSession, id);
    if (!result.accepted) return;
    setQueuedTransactions(result.session.queuedTransactions);
    setSessionRevision(result.session.revision);
  };

  clockTickRef.current = () => handleRunNextMonth(true);

  // Screen navigation does not pause the run. Editing a policy still pauses in its onChange handler.

  const handleSaveCurrentRun = () => {
    const record = runSession.saveCurrent({
      runId: browserRunId,
      scenarioId: activeScenarioId,
      initialState: openingState,
      finalState: bankState,
    });
    if (!record) return;
    setEventLog((prev) => [
      ...prev,
      {
        id: `ui-save-${Date.now()}`,
        severity: 'info',
        message: `Saved run "${record.label}" with ${record.timeline.length} decisions.`,
        timestamp: Date.now(),
      },
    ]);
  };

  const handleExtractRun = async () => {
    const extract = buildPlayerRunExtract({ bankState, stateHistory, simConfig, timeline: currentTimeline, events: eventLog });
    const text = JSON.stringify(extract);
    try {
      await navigator.clipboard.writeText(text);
      setExtractStatus('copied');
    } catch {
      const textarea = document.createElement('textarea');
      textarea.value = text;
      textarea.style.position = 'fixed';
      textarea.style.opacity = '0';
      document.body.appendChild(textarea);
      textarea.select();
      const copied = document.execCommand('copy');
      textarea.remove();
      setExtractStatus(copied ? 'copied' : 'failed');
    }
    window.setTimeout(() => setExtractStatus('idle'), 2500);
  };

  const startNewSession = (scenarioId: string | null) => { leaveLeaderboard();
    pauseClock();
    if (bankState.time.step > stateHistory[0].time.step) handleSaveCurrentRun();
    clock.reset();
    setActiveTab('Boardroom');
    setIsActionsOpen(false);
    const prepared = prepareScenarioSession(scenarioId);
    const scenarioConfig = prepared.config;
    const scenarioState = prepared.state;
    setSimConfig(scenarioConfig);
    setPendingRiskAppetite(undefined);
    setCapitalMarketsDraftArea(null);
    setQueuedTransactions([]);
    setNextTransactionId(1);
    setSessionRevision(0);
    setBankState(scenarioState);
    setOpeningState(scenarioState);
    setStateHistory([createMonthlyReportingRecord(scenarioState)]);
    setEventLog([]);
    setLastAttribution(null);
    setHighlightedEventIds([]);
    setSelectedAttributionLine(null);
    setActiveScenarioId(scenarioId);
    setScenarioDefinition(prepared.scenarioDefinition);
    setSessionSeed(prepared.seed);
    setSelectedScenarioId(scenarioId);
    setBrowserRunId(createBrowserRunId());
    runSession.reset(scenarioState);
    setSparseJournal([]); postCloseForm.current = prepared.actionForm;
    setActionForm(prepared.actionForm);
  };

  const eligibleJournal = sparseJournal && sparseJournal.length === currentTimeline.length
    && sparseJournal.length > 0 && sparseJournal.length <= LEADERBOARD_MONTH_LIMIT ? sparseJournal : undefined;
  const handleStartScenario = (scenarioId: string | null = selectedScenarioId, confirmNewGame = false) => {
    pauseClock();
    if (leaderboardAvailable && currentTimeline.length > 0) {
      setFinishRun({restart:true, scenario:scenarioId});
      return;
    }
    if ((confirmNewGame || sessionRevision > 0 || currentTimeline.length > 0) &&
      !window.confirm('Start a new game? This replaces your browser autosave. Any existing save codes remain usable.')) return;
    startNewSession(scenarioId);
  };

  const openHelpSection = (sectionId: string) => {
    setHelpSectionFocus(sectionId);
    setActiveTab('Help');
  };


  return (
    <div className="app-shell">
      <header className="masthead">
        <button className="brand" onClick={goToBoardroom} aria-label="BankSim bank overview"><span className="brand-symbol">B</span><span>BANKSIM<small>BANK MANAGEMENT SIMULATOR</small></span></button>
        <div className="masthead-actions"><button className="button" onClick={() => handleStartScenario(null, true)}>New game</button><button className="button ghost" onClick={() => void handleExtractRun()}>{extractStatus==='copied'?'Copied JSON':extractStatus==='failed'?'Copy failed':'Export run'}</button><details className="settings-menu"><summary>Settings</summary><div><small role="status" aria-label="Browser autosave">{autosave}</small><button className="button" onClick={() => openSaveDialog('save')}>Generate save code</button><button className="button" onClick={() => openSaveDialog('load')}>Load save code</button><button className="button ghost" onClick={handleSaveCurrentRun}>Save run for comparison</button><button className="button ghost" onClick={()=>openReport('Events')}>Event log</button><button className="button ghost" onClick={()=>openReport('Reconciliations')}>Reconciliations</button><button className="button ghost" onClick={()=>setTheme(t=>t==='light'?'dark':'light')}>Use {theme==='light'?'dark':'light'} theme</button><label className="clock-safety"><input type="checkbox" checked={threeYearPlanEnabled} disabled={!canToggleThreeYearPlan} onChange={e=>setThreeYearPlanMode(e.target.checked)}/>Three-year plan mode</label><label>Speed<select value={clockSpeed} onChange={e=>setClockSpeed(Number(e.target.value))}><option value={1500}>1×</option><option value={450}>3×</option></select></label><label className="clock-safety"><input type="checkbox" checked={safetyPause} onChange={e=>setSafetyPause(e.target.checked)}/>Pause when buffers need attention</label></div></details></div>
      </header>
      {autosave.startsWith('Autosave failed') && <p role="alert" className="browser-save-warning">{autosave}</p>}
      {finishRun && <FinishRunDialog session={currentPlayerSession} journal={eligibleJournal}
        cause={bankState.status.hasFailed ? 'bank_failure' : 'retired'} restart={finishRun.restart}
        onClose={() => setFinishRun(null)} onEnd={() => {
          if (finishRun.restart) startNewSession(finishRun.scenario);
          setFinishRun(null);
        }}/>}
      {saveDialog && <SaveCodeDialog mode={saveDialog} session={currentPlayerSession} sparse={sparseJournal} onClose={() => setSaveDialog(null)} onRestore={restored => { if (window.confirm('Load this game? It replaces your browser autosave.')) onRestore?.(restored); }}/>}
      <FunctionalNavigation
        activeTab={showLeaderboard ? 'Leaderboard' : activeTab}
        showLeaderboard={leaderboardAvailable}
        activeDepartment={showLeaderboard ? null : navigationDepartment}
        onBoardroom={goToBoardroom}
        onDepartment={openDepartment}
        onReport={openReport}
      />
      {showLeaderboard ? <LeaderboardPage/> : <>
      <section className="time-console compact-clock" aria-label="Simulation time controls">
       <div className="clock-date"><strong>Year {Math.floor((bankState.time.step-stateHistory[0].time.step)/12)+1} · Q{Math.floor((bankState.time.step-stateHistory[0].time.step)%12/3)+1}</strong><span>{bankState.time.date.toLocaleDateString('en-GB',{month:'short',year:'numeric',timeZone:'UTC'})}</span></div>
       <div className="clock-buttons"><button className="button" onClick={pauseClock} disabled={!clockRunning} aria-label="Pause simulation">Ⅱ Pause</button><label><span className="sr-only">Advance time</span><select aria-label="Advance time" value={runPeriod} disabled={clockRunning} onChange={e=>setRunPeriod(e.target.value as 'month' | 'quarter' | 'year' | 'auto')}><option value="month">One month</option><option value="quarter">To quarter end</option><option value="year">To year end</option><option value="auto">Continuous</option></select></label><button className="button primary" disabled={bankState.status.hasFailed||parsedActionForm.hasErrors||clockRunning} onClick={()=>startClock(runPeriod==='auto'?Infinity:monthsForPlayerAdvance(stateHistory[0].time.step,bankState.time.step,runPeriod))}>▶ Run</button></div>
       <div className="clock-status" role="status">{clockRunning?Number.isFinite(autoRemaining)?`Running · ${autoRemaining} months remaining`:'Running continuously':pauseReason}</div>
      </section>

      {stateHistory.length>1&&<nav className="post-close-links" aria-label="Review last close"><strong>Review last close</strong><button className="button ghost" onClick={()=>openReport('Events')}>Event log</button><button className="button ghost" onClick={()=>openReport('Reconciliations')}>Reconciliations</button></nav>}
      {attentionReason(bankState,simConfig)&&!bankState.status.hasFailed&&<div className="attention-banner"><div><strong>Needs your attention</strong><span>{attentionReason(bankState,simConfig)}</span></div><button className="button" onClick={()=>openDepartment(responsibleDepartment)}>Manage {responsibleDepartment.toLowerCase()} →</button></div>}


      {bankState.status.hasFailed && (
        <div className="alert danger">
          <div style={{ fontWeight: 700 }}>Your mandate has ended.</div>
          <div className="muted" style={{ marginTop: 6 }}>{failureSummary}</div>
          {leaderboardAvailable && eligibleJournal && <button className="button" onClick={() => setFinishRun({restart:false, scenario:null})}>Submit failed run</button>}
          <div className="muted" style={{ marginTop: 8 }}>
            <strong>Final metrics:</strong> CET1 {formatPct(bankState.risk.riskMetrics.cet1Ratio)}, Leverage {formatPct(bankState.risk.riskMetrics.leverageRatio)}, LCR {formatPct(bankState.risk.riskMetrics.lcr)}, NSFR {formatPct(bankState.risk.riskMetrics.nsfr)}.
          </div>
          <div className="muted" style={{ marginTop: 8 }}>
            <strong>Recent events:</strong>
            <ul style={{ margin: '6px 0 0 16px', padding: 0 }}>
              {eventLog.slice(-5).map((e) => (
                <li key={e.id}>[{e.severity.toUpperCase()}] {e.message}</li>
              ))}
            </ul>
          </div>
        </div>
      )}

      <FunctionalReportNavigation activeTab={activeTab} activeDepartment={navigationDepartment} regulatoryMetric={regulatoryMetric} onReport={openReport} onManage={openDepartment}/>


      {activeTab === 'Boardroom' && <Boardroom attribution={lastAttribution} pendingActions={pendingActions} draftTransactions={draftTransactions} state={bankState} history={stateHistory} department={isActionsOpen?activeDepartment:null} hasErrors={parsedActionForm.hasErrors} onDepartment={openDepartment} onRisk={()=>openReport('Regulatory')} onClose={()=>setIsActionsOpen(false)} >
        <DepartmentOffice department={activeDepartment} state={bankState} history={stateHistory} form={actionForm} errors={parsedActionForm.errors} hasErrors={parsedActionForm.hasErrors} onChange={next=>{pauseClock();if(next.capitalMarketsInstrument==='none')setCapitalMarketsDraftArea(null);else if(actionForm.capitalMarketsInstrument==='none'&&(activeDepartment==='Capital'||activeDepartment==='Treasury'))setCapitalMarketsDraftArea(activeDepartment);setActionForm(next);setSessionRevision((revision)=>revision+1);}} onReport={openReport} onHelp={openHelpSection} capitalMarketsQuote={capitalMarketsQuote} config={simConfig} queuedTransactions={queuedTransactions} onQueueTransaction={queueTransaction} onCancelQueuedTransaction={cancelQueuedTransaction}/>
        {activeDepartment==='Capital'&&<details className="department-advanced risk-appetite-disclosure"><summary>Board risk appetite</summary><RiskAppetiteEditor state={bankState} config={simConfig} pending={pendingRiskAppetite} onQueue={t=>{pauseClock();setPendingRiskAppetite(t);setSessionRevision((revision)=>revision+1);}}/></details>}
      </Boardroom>}
      {activeTab === 'Performance' && <PerformanceReport history={stateHistory}/>}

      {activeTab === 'Overview' && (
        <RiskDashboard state={bankState} config={simConfig} attribution={lastAttribution} />
      )}

      {activeTab === 'Share Price' && (
        <section className="stack">
          <h2>Share Price</h2>
          <SharePricePanel state={bankState} history={stateHistory} config={simConfig} />
        </section>
      )}

      {activeTab === 'Scenarios' && (
        <section className="scenario-screen stack">
          <header className="scenario-page-heading"><div><div className="eyebrow">Optional scenarios</div><h2>Choose the pressure</h2></div><span>Start a challenge from the bank simulator.</span></header>
          <div className="scenario-layout">
            <ScenarioSelector scenarios={scenarios} selectedId={selectedScenarioId} onSelect={setSelectedScenarioId}/>
            <ScenarioBriefingPanel
              scenario={selectedScenario ?? activeScenario}
              briefing={scenarioBriefing}
              isCurrent={!!activeScenario && (selectedScenario?.id ?? activeScenario.id) === activeScenario.id}
              hasSelection={!!selectedScenario}
              onStart={() => handleStartScenario(selectedScenarioId)}
            />
          </div>
          {activeScenario && <section className="scenario-run-card" aria-label={`Current run: ${activeScenario.name}`}>
            <div className="scenario-run-heading">
              <div><div className="eyebrow">Current run</div><h3>{activeScenario.name}</h3></div>
              {scenarioScore&&<div className="scenario-run-score"><strong>{(scenarioScore.completionPct*100).toFixed(0)}%</strong><span>Objective progress · {scenarioScore.passed?'On track':'At risk'}</span></div>}
            </div>
            {scenarioScore&&<>
              <div className="scenario-run-horizon">Month {scenarioReport?.month ?? 0} of {scenarioScore.horizonMonths}</div>
              <table className="data-table">
                <thead><tr><th>Objective</th><th className="numeric">Current</th><th className="numeric">Target</th><th className="numeric">Progress</th></tr></thead>
                <tbody>{scenarioReport?.objectiveRows.map((row)=><tr key={row.label}><td>{row.label}</td><td className="numeric">{row.current}</td><td className="numeric">{row.target}</td><td className="numeric">{row.progress}</td></tr>)}</tbody>
              </table>
            </>}
            {scenarioDebrief&&<div className={`alert ${scenarioDebrief.severity}`}><strong>{scenarioDebrief.title}</strong><p>{scenarioDebrief.summary}</p>{scenarioDebrief.topDrivers.length>0&&<p><strong>Top drivers:</strong> {scenarioDebrief.topDrivers.join(' · ')}</p>}{scenarioDebrief.recommendedLevers.length>0&&<p><strong>Try next:</strong> {scenarioDebrief.recommendedLevers.join(' · ')}</p>}</div>}
          </section>}
        </section>
      )}

      {activeTab === 'Accounts' && (
        <section className="stack">
          <h2>Accounts</h2>
          <AccountsPanel state={bankState} history={stateHistory} />
        </section>
      )}

      {activeTab === 'Regulatory' && (
        <section className="stack">
      <RegMetricsPanel
        state={bankState}
        history={stateHistory}
        config={simConfig}
        metric={regulatoryMetric}
        pendingRiskAppetite={pendingRiskAppetite}
        onRiskAppetite={t=>{pauseClock();setPendingRiskAppetite(t);}}
        attribution={lastAttribution}
        onAttributionLineSelect={(selection) => {
          setHighlightedEventIds(selection.eventIds);
          setSelectedAttributionLine(selection);
          if (selection.eventIds.length > 0) {
            setActiveTab('Events');
          }
        }}
      />
    </section>
  )}

      {activeTab === 'Loans' && (
        <section className="stack">
          <h2>Loans</h2>
          <LoansPanel
            items={bankState.financial.balanceSheet.items}
            loanCohorts={bankState.loanCohorts}
            loanPipelines={bankState.loanPipelines}
            workoutPipelines={bankState.workoutPipelines}
          />
        </section>
      )}

      {activeTab === 'Credit Losses' && <CreditLossesPanel history={stateHistory} />}

      {activeTab === 'Costs' && (
        <section className="stack">
          <h2>Costs</h2>
          <CostsPanel income={bankState.financial.incomeStatement} />
        </section>
      )}

      {activeTab === 'Events' && (
        <section className="stack">
          <h2>Event Log</h2>
          {selectedAttributionLine && (
            <AttributionMechanicExplainer
              selection={selectedAttributionLine}
            />
          )}
          <EventLog
            events={eventLog}
            highlightEventIds={highlightedEventIds}
            onClearHighlight={() => {
              setHighlightedEventIds([]);
              setSelectedAttributionLine(null);
            }}
          />
        </section>
      )}

      {activeTab === 'Reconciliations' && (
        <section className="stack">
          <h2>Reconciliations</h2>
          <ReconciliationPanel state={bankState} />
        </section>
      )}

      {activeTab === 'Past games' && (
        <section className="stack">
          <h2>Past games</h2>
          <RunComparisonPanel
            runs={savedRuns}
            currentSummary={{
              timelineLength: currentTimeline.length,
              snapshots: currentSnapshots.length,
            }}
            onReplay={(run) => {
              const replay = controller.replay(run.initialState, run.timeline, run.id);
              const final = replay.finalState;
              const mismatch =
                Math.abs(final.risk.riskMetrics.cet1Ratio - run.finalState.risk.riskMetrics.cet1Ratio) +
                Math.abs(final.risk.riskMetrics.lcr - run.finalState.risk.riskMetrics.lcr) +
                Math.abs(final.risk.riskMetrics.nsfr - run.finalState.risk.riskMetrics.nsfr);
              setEventLog((prev) => [
                ...prev,
                {
                  id: `ui-replay-${Date.now()}`,
                  severity: mismatch <= 1e-9 ? 'info' : 'warning',
                  message:
                    mismatch <= 1e-9
                      ? `Replay deterministic for "${run.label}".`
                      : `Replay mismatch for "${run.label}" (diff ${mismatch.toExponential(2)}).`,
                  timestamp: Date.now(),
                },
              ]);
            }}
          />
        </section>
      )}

      {activeTab === 'Help' && (
        <section className="stack">
          <h2>Help</h2>
          <HelpCenterPanel
            state={bankState}
            config={simConfig}
            focusSectionId={helpSectionFocus}
            onFocusHandled={() => setHelpSectionFocus(null)}
          />
        </section>
      )}

      </>}

    </div>
  );
};

export default App;

const buildFailureSummary = (compliance: ComplianceStatus, risk: RiskMetrics): string => {
  if (!compliance) return '';
  if (compliance.lcrBreached) {
    return `Liquidity Coverage Ratio dropped below requirement; HQLA was insufficient versus net outflows (LCR=${formatPct(risk.lcr)}).`;
  }
  if (compliance.nsfrBreached) {
    return `Stable funding shortfall; NSFR dipped below 1.0 (NSFR=${formatPct(risk.nsfr)}).`;
  }
  if (compliance.cet1Breached) {
    return `CET1 ratio fell under the minimum buffer (CET1 ratio=${formatPct(risk.cet1Ratio)}).`;
  }
  if (compliance.leverageBreached) {
    return `Leverage backstop breached (Leverage ratio=${formatPct(risk.leverageRatio)}).`;
  }
  return `The bank failed due to unspecified breach.`;
};
