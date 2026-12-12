import type { ToolDefinitionOverrides } from '../types.js';

export interface StudioCandidate {
  id: string;
  label: string;
  adapter: 'openai-compatible' | 'openai-responses' | 'mock';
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
  startDate: string;
  horizonMonths: number;
  maxModelTurns: number;
  maxToolCalls: number;
  maxNoProgressTurns: number;
  candidates: StudioCandidate[];
}

export interface StudioCandidateState {
  candidateId: string;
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
