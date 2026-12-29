import type { ToolDefinitionOverrides } from '../types.js';
import type { TokenBudgetSnapshot } from '../token-budget.js';

export interface StudioCandidate {
  id: string;
  label: string;
  adapter: 'openai-compatible' | 'openai-responses' | 'anthropic-messages' | 'mock';
  providerName?: string;
  model: string;
  baseUrl?: string;
  apiKeyEnv?: string;
  temperature?: number;
  topP?: number;
  seed?: number;
  reasoningEffort?: 'none' | 'minimal' | 'low' | 'medium' | 'high' | 'xhigh' | 'max';
}

export interface StudioDefinition {
  id: string;
  name: string;
  prompt: string;
  systemInstruction: string;
  openingBriefingTemplate: string;
  toolDefinitionOverrides: ToolDefinitionOverrides;
  objectives: string[];
  serverUrl: string;
  scenarioId: string | null;
  seed: number;
  /** Sequential seeds starting at seed; omitted legacy definitions have one trial. */
  trialCount?: number;
  includePassiveBaseline?: boolean;
  enableNotes?: boolean;
  enableRules?: boolean;
  maxTotalTokens?: number;
  maxMonthlyTokens?: number;
  startDate: string;
  horizonMonths: number;
  maxModelTurns: number;
  maxToolCalls: number;
  maxNoProgressTurns: number;
  candidates: StudioCandidate[];
}

export interface StudioCandidateState {
  /** Unique run-entry ID for artifacts, deletion and history. */
  candidateId: string;
  /** Configured model ID; candidateId is the fallback on legacy definitions. */
  modelCandidateId?: string;
  trialIndex?: number;
  seed?: number;
  baseline?: boolean;
  status: 'pending' | 'provisioning' | 'running' | 'completed' | 'failed' | 'deleted';
  runId?: string;
  credentialId?: string;
  outputDirectory?: string;
  error?: string;
  result?: Record<string, unknown>;
  telemetry?: StudioCandidateTelemetry;
  progressSamples?: StudioProgressSample[];
}

export interface StudioCandidateTelemetry {
  phase: string;
  phaseStartedAt: string;
  lastActivityAt: string;
  checkedAt: string;
  serverStatus: string;
  simulationStep: number;
  monthsRemaining: number | null;
  modelTurns: number;
  toolCalls: number;
  noProgressTurns: number;
  maxNoProgressTurns: number;
  estimatedUsd: number | null;
  tokenBudget?: TokenBudgetSnapshot;
}

export interface StudioProgressSample {
  at: string;
  simulationStep: number;
  modelTurns: number;
  toolCalls: number;
}

export interface StudioManifest {
  format: 'banksim-eval-studio';
  version: 1;
  evalId: string;
  runtime?: StudioRuntimeInfo;
  runManifestHash?: string;
  runManifestHashes?: Record<string, string>;
  definitionHash?: string;
  createdAt: string;
  updatedAt: string;
  status: 'draft' | 'running' | 'completed' | 'partial' | 'failed';
  candidates: StudioCandidateState[];
}

export interface StudioRuntimeInfo {
  engineVersion: string;
  maxAdvanceMonths: number;
  maxHorizonMonths: number;
  scenarioVersion: string;
  scenarioCatalogHash: string;
}

export interface StudioScenario {
  id: string;
  name: string;
  description: string;
  source: 'public' | 'private';
}


/** Player export series, money in £m, ratios in %, price per share in £. */
export interface StudioEconomicPoint {
  step: number;
  month: string;
  netIncome: number | null;
  totalAssets: number | null;
  marketCap: number | null;
  sharePrice: number | null;
  cet1: number | null;
  lcr: number | null;
  nsfr: number | null;
  leverage: number | null;
  totalCapital: number | null;
  customerDeposits: number | null;
  grossLoans: number | null;
  dividends: number | null;
  cumulativeProfit: number | null;
  cumulativeDividends: number | null;
  cet1Headroom: number | null;
}
export type StudioEconomicMetric = Exclude<keyof StudioEconomicPoint, 'step' | 'month'>;
export interface StudioMetricStats {
  n: number; mean: number; median: number; min: number; max: number; stdDev: number;
}
export interface StudioAggregate {
  modelCandidateId: string;
  label: string;
  model: string;
  baseline: boolean;
  totalRuns: number;
  completedRuns: number;
  survivedRuns: number;
  bankFailures: number;
  earlyFinishes: number;
  budgetExhausted: number;
  failedRuns: number;
  /** Economic endpoint distributions are restricted to completed full-horizon runs. */
  metrics: Partial<Record<StudioEconomicMetric, StudioMetricStats>>;
  /** Full-horizon matched model minus baseline endpoints, same seed, in native units. */
  pairedVsBaseline: Partial<Record<StudioEconomicMetric, StudioMetricStats>>;
}
