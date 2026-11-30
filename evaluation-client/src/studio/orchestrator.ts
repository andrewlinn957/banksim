import { chmodSync, existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { loadClientConfig } from '../config.js';
import { createProvider } from '../providers.js';
import { EvaluationRunner } from '../runner.js';
import { composePrompt } from './definition.js';
import { StudioAdminApi } from './adminApi.js';
import { loadStoredEval, updateStoredEval, type StoredEval } from './persistence.js';
import { estimateUsageCost } from './pricing.js';
import type { StudioCandidateState, StudioProgressSample } from './types.js';

const safeName = (value: string): string => value.replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 80) || 'candidate';
const savePrivate = (path: string, value: string): void => {
  writeFileSync(path, value, { mode: 0o600 });
  chmodSync(path, 0o600);
};

const phaseFor = (state: ReturnType<EvaluationRunner['getState']>): string => {
  if (state.pendingProviderRequest) return 'Waiting for model response';
  if (state.pendingProviderResponse) return 'Processing model response';
  if (state.outstandingCommand) return 'Waiting for BankSim command';
  if (state.pendingToolTurn) {
    const call = state.pendingToolTurn.calls[state.pendingToolTurn.nextToolIndex];
    return call ? `Running ${call.function.name}` : 'Processing model tools';
  }
  if (state.terminalReason) return 'Finalising run';
  return 'Refreshing BankSim state';
};

const captureTelemetry = (
  item: StudioCandidateState,
  candidate: StoredEval['definition']['candidates'][number],
  runner: EvaluationRunner,
  maxNoProgressTurns: number,
): boolean => {
  const state = runner.getState();
  const previous = item.telemetry;
  const phase = phaseFor(state);
  const changed = !previous || previous.phase !== phase || previous.serverStatus !== state.serverStatus ||
    previous.simulationStep !== state.simulationStep || previous.monthsRemaining !== state.monthsRemaining ||
    previous.modelTurns !== state.modelTurns || previous.toolCalls !== state.toolCalls ||
    previous.noProgressTurns !== state.noProgressTurns;
  if (!changed) return false;
  const now = new Date().toISOString();
  const usage = estimateUsageCost(state.usageRecords, candidate.model);
  item.telemetry = {
    phase,
    phaseStartedAt: previous?.phase === phase ? previous.phaseStartedAt : now,
    lastActivityAt: now,
    checkedAt: now,
    serverStatus: state.serverStatus,
    simulationStep: state.simulationStep,
    monthsRemaining: state.monthsRemaining,
    modelTurns: state.modelTurns,
    toolCalls: state.toolCalls,
    noProgressTurns: state.noProgressTurns,
    maxNoProgressTurns,
    estimatedUsd: usage.estimatedUsd,
  };
  const sample: StudioProgressSample = {
    at: now,
    simulationStep: state.simulationStep,
    modelTurns: state.modelTurns,
    toolCalls: state.toolCalls,
  };
  item.progressSamples = [...(item.progressSamples ?? []), sample].slice(-160);
  return true;
};

export class StudioOrchestrator {
  private active = new Set<string>();
  private runners = new Map<string, EvaluationRunner>();
  private stopRequested = new Set<string>();

  constructor(private readonly root: string, private readonly adminTokenEnv: string) {}

  isRunning(id: string): boolean { return this.active.has(id); }

  stop(id: string): boolean {
    const runner = this.runners.get(id);
    if (runner) {
      runner.requestStop();
      return true;
    }
    if (!this.active.has(id)) return false;
    this.stopRequested.add(id);
    return true;
  }

  stopAll(): void {
    for (const id of this.active) this.stopRequested.add(id);
    for (const runner of this.runners.values()) runner.requestStop();
  }

  async deleteCandidateRun(id: string, candidateId: string): Promise<void> {
    if (this.active.has(id)) throw new Error('Stop the Eval and wait for it to finish before deleting a run');
    const stored = loadStoredEval(this.root, id);
    const state = stored.manifest.candidates.find((item) => item.candidateId === candidateId);
    if (!state?.runId || state.status === 'deleted') throw new Error('No BankSim database run is attached to this candidate');
    const adminToken = process.env[this.adminTokenEnv];
    if (!adminToken) throw new Error(`Admin token environment variable ${this.adminTokenEnv} is not set`);
    const admin = new StudioAdminApi(stored.definition.serverUrl, adminToken);
    await admin.deleteRun(state.runId);
  }

  async run(id: string, resume = false): Promise<void> {
    if (this.active.has(id)) throw new Error('This Eval is already running');
    const stored = loadStoredEval(this.root, id);
    this.stopRequested.delete(id);
    this.active.add(id);
    try {
      const adminToken = process.env[this.adminTokenEnv];
      if (!adminToken) throw new Error(`Admin token environment variable ${this.adminTokenEnv} is not set`);
      for (const candidate of stored.definition.candidates) {
        if (candidate.adapter !== 'mock' && !candidate.apiKeyEnv) throw new Error(`${candidate.label} needs an API-key environment-variable name`);
        if (candidate.adapter !== 'mock' && !process.env[candidate.apiKeyEnv!]) throw new Error(`API-key environment variable ${candidate.apiKeyEnv} for ${candidate.label} is not set`);
      }
      await this.runSequentially(stored, adminToken, resume);
    } catch (error) {
      const current = loadStoredEval(this.root, id);
      const message = error instanceof Error ? error.message : 'Eval orchestration failed';
      for (const state of current.manifest.candidates) {
        if (state.status === 'pending' || state.status === 'provisioning') {
          state.status = 'failed';
          state.error = message;
        }
      }
      current.manifest.status = current.manifest.candidates.some((state) => state.status === 'completed') ? 'partial' : 'failed';
      updateStoredEval(current);
      throw error;
    } finally {
      this.active.delete(id);
      this.stopRequested.delete(id);
    }
  }

  private async runSequentially(stored: StoredEval, adminToken: string, resume: boolean): Promise<void> {
    const { definition, manifest, directory } = stored;
    const admin = new StudioAdminApi(definition.serverUrl, adminToken);
    const runtime = await admin.runtime();
    const scenarios = await admin.scenarios();
    if (definition.horizonMonths > runtime.maxHorizonMonths) throw new Error(`Selected horizon exceeds the server limit of ${runtime.maxHorizonMonths} months`);
    if (definition.scenarioId !== null && !scenarios.some((scenario) => scenario.id === definition.scenarioId)) throw new Error('Selected scenario is no longer available on the BankSim server');
    const composed = composePrompt(definition);
    manifest.status = 'running';
    const queueTime = new Date().toISOString();
    for (const candidate of definition.candidates) {
      let item = manifest.candidates.find((state) => state.candidateId === candidate.id);
      if (!item) {
        item = { candidateId: candidate.id, status: 'pending' };
        manifest.candidates.push(item);
      }
      if (item.status === 'pending') {
        item.telemetry = {
          phase: 'Waiting for its turn', phaseStartedAt: queueTime, lastActivityAt: queueTime, checkedAt: queueTime,
          serverStatus: 'not started', simulationStep: 0, monthsRemaining: definition.horizonMonths,
          modelTurns: 0, toolCalls: 0, noProgressTurns: 0, maxNoProgressTurns: definition.maxNoProgressTurns,
          estimatedUsd: null,
        };
      }
    }
    updateStoredEval(stored);

    for (const [index, candidate] of definition.candidates.entries()) {
      if (this.stopRequested.has(definition.id)) break;
      let item = manifest.candidates.find((state) => state.candidateId === candidate.id);
      if (!item) {
        item = { candidateId: candidate.id, status: 'pending' };
        manifest.candidates.push(item);
      }
      if (item.status === 'completed' || item.status === 'deleted') continue;
      if (item.status === 'failed' && !resume) continue;
      if (item.runId && !resume) {
        item.status = 'failed';
        item.error = 'A BankSim run already exists for this candidate; choose Resume to continue it.';
        updateStoredEval(stored);
        continue;
      }
      const hadExistingRun = Boolean(item.runId);
      const hadClientState = Boolean(item.runId && item.outputDirectory && existsSync(join(item.outputDirectory, 'client-run', safeName(item.runId), 'client-state.json')));
      item.status = 'provisioning';
      delete item.error;
      item.telemetry = {
        phase: 'Provisioning BankSim run', phaseStartedAt: new Date().toISOString(), lastActivityAt: new Date().toISOString(), checkedAt: new Date().toISOString(),
        serverStatus: 'not started', simulationStep: item.telemetry?.simulationStep ?? 0,
        monthsRemaining: item.telemetry?.monthsRemaining ?? definition.horizonMonths,
        modelTurns: item.telemetry?.modelTurns ?? 0, toolCalls: item.telemetry?.toolCalls ?? 0,
        noProgressTurns: item.telemetry?.noProgressTurns ?? 0, maxNoProgressTurns: definition.maxNoProgressTurns,
        estimatedUsd: item.telemetry?.estimatedUsd ?? null,
      };
      updateStoredEval(stored);
      try {
        if (!item.runId) {
          const created = await admin.createRun({
            engineVersion: runtime.engineVersion,
            scenarioId: definition.scenarioId,
            seed: definition.seed,
            startDate: definition.startDate,
            horizonMonths: definition.horizonMonths,
            limits: { maxModelTurns: definition.maxModelTurns, maxToolCalls: definition.maxToolCalls },
          });
          item.runId = created.runId;
          updateStoredEval(stored);
        }

        if (resume && hadExistingRun && item.runId) {
          const info = await admin.runInfo(item.runId);
          for (const credential of info.credentials ?? []) {
            if (credential.revokedAt === null || credential.revokedAt === undefined) await admin.revokeCredential(item.runId, credential.credentialId);
          }
        }
        const credential = await admin.issuePlayerToken(item.runId);
        item.credentialId = credential.credentialId;
        const playerEnv = `BANKSIM_STUDIO_PLAYER_${safeName(definition.id)}_${index}`.toUpperCase();
        process.env[playerEnv] = credential.token;
        item.outputDirectory = join(directory, 'artifacts', safeName(candidate.id));
        updateStoredEval(stored);
        mkdirSync(item.outputDirectory, { recursive: true, mode: 0o700 });
        const promptPath = join(item.outputDirectory, 'prompt.txt');
        savePrivate(promptPath, composed.text);
        const configPath = join(item.outputDirectory, 'client-config.json');
        const config = {
          serverUrl: definition.serverUrl,
          runId: item.runId,
          playerTokenEnv: playerEnv,
          provider: {
            adapter: candidate.adapter,
            ...(candidate.providerName ? { providerName: candidate.providerName } : {}),
            model: candidate.model,
            ...(candidate.baseUrl ? { baseUrl: candidate.baseUrl } : {}),
            ...(candidate.apiKeyEnv ? { apiKeyEnv: candidate.apiKeyEnv } : {}),
            ...(candidate.temperature !== undefined ? { temperature: candidate.temperature } : {}),
            ...(candidate.topP !== undefined ? { topP: candidate.topP } : {}),
            ...(candidate.seed !== undefined ? { seed: candidate.seed } : {}),
            ...(candidate.reasoningEffort !== undefined ? { reasoningEffort: candidate.reasoningEffort } : {}),
            requestTimeoutMs: 120_000,
            maxProviderRetries: 2,
          },
          systemInstruction: definition.systemInstruction,
          openingBriefingTemplate: definition.openingBriefingTemplate,
          toolDefinitionOverrides: definition.toolDefinitionOverrides,
          promptFile: 'prompt.txt',
          limits: { maxModelTurns: definition.maxModelTurns, maxToolCalls: definition.maxToolCalls, maxNoProgressTurns: definition.maxNoProgressTurns },
          outputDirectory: 'client-run',
        };
        savePrivate(configPath, `${JSON.stringify(config, null, 2)}\n`);
        const loaded = loadClientConfig(configPath, process.env);
        const provider = createProvider({ adapter: loaded.config.provider.adapter, ...(loaded.config.provider.baseUrl ? { baseUrl: loaded.config.provider.baseUrl } : {}), ...(loaded.modelApiKey ? { apiKey: loaded.modelApiKey } : {}), ...(loaded.config.provider.providerName ? { providerName: loaded.config.provider.providerName } : {}) });
        const runner = resume && hadClientState
          ? await EvaluationRunner.resume(loaded, provider)
          : await EvaluationRunner.start(loaded, provider);
        this.runners.set(definition.id, runner);
        if (this.stopRequested.has(definition.id)) runner.requestStop();
        item.status = 'running';
        captureTelemetry(item, candidate, runner, definition.maxNoProgressTurns);
        updateStoredEval(stored);
        let state: ReturnType<EvaluationRunner['getState']>;
        const telemetryTimer = setInterval(() => {
          if (captureTelemetry(item, candidate, runner, definition.maxNoProgressTurns)) updateStoredEval(stored);
        }, 1000);
        try { state = await runner.run(); }
        finally {
          clearInterval(telemetryTimer);
          captureTelemetry(item, candidate, runner, definition.maxNoProgressTurns);
          updateStoredEval(stored);
          if (this.runners.get(definition.id) === runner) this.runners.delete(definition.id);
        }
        try { await runner.collectPlayerExport(); } catch { /* retain the core result even if optional collection fails */ }
        try { await runner.collectScenarioEvaluation(); } catch { /* report unavailable collection in the client artifacts */ }
        const scoreReport = state.scenarioEvaluation?.score;
        const scenarioScore = scoreReport && typeof scoreReport === 'object'
          ? (scoreReport as Record<string, unknown>).score ?? null
          : typeof scoreReport === 'number' ? scoreReport : null;
        item.result = {
          terminalReason: state.terminalReason,
          serverStatus: state.serverStatus,
          simulationStep: state.simulationStep,
          modelTurns: state.modelTurns,
          toolCalls: state.toolCalls,
          returnedModels: state.providerModels,
          evaluationProvenance: state.evaluationProvenance ?? null,
          tokenUsage: estimateUsageCost(state.usageRecords, candidate.model),
          scenarioScore,
          usage: estimateUsageCost(state.usageRecords, candidate.model),
        };
        item.status = state.terminalReason && ['model_finished', 'horizon_reached', 'bank_failure', 'owner_stopped'].includes(state.terminalReason) ? 'completed' : 'failed';
        await admin.revokeCredential(item.runId, credential.credentialId);
        updateStoredEval(stored);
      } catch (error) {
        item.status = 'failed';
        item.error = error instanceof Error ? error.message : 'Candidate run failed';
        item.telemetry = { ...(item.telemetry ?? {
          phase: 'Failed', phaseStartedAt: new Date().toISOString(), lastActivityAt: new Date().toISOString(), checkedAt: new Date().toISOString(),
          serverStatus: 'unknown', simulationStep: 0, monthsRemaining: definition.horizonMonths, modelTurns: 0, toolCalls: 0,
          noProgressTurns: 0, maxNoProgressTurns: definition.maxNoProgressTurns, estimatedUsd: null,
        }), phase: 'Failed', phaseStartedAt: new Date().toISOString(), lastActivityAt: new Date().toISOString(), checkedAt: new Date().toISOString() };
        if (item.runId && item.credentialId) {
          try { await admin.revokeCredential(item.runId, item.credentialId); } catch { /* preserve candidate failure; resume will rotate any still-active token */ }
        }
        updateStoredEval(stored);
      } finally {
        const playerEnv = `BANKSIM_STUDIO_PLAYER_${safeName(definition.id)}_${index}`.toUpperCase();
        delete process.env[playerEnv];
      }
    }
    const statuses = manifest.candidates.map((candidate) => candidate.status);
    manifest.status = statuses.every((status) => status === 'completed') ? 'completed' : statuses.some((status) => status === 'completed') ? 'partial' : 'failed';
    updateStoredEval(stored);
  }
}
