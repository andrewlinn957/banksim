import { createHash } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { loadClientConfig } from '../config.js';
import { createProvider } from '../providers.js';
import { EvaluationRunner } from '../runner.js';
import { composePrompt } from './definition.js';
import { checkProviderKey, StudioAdminApi } from './adminApi.js';
import { aggregateStatus, loadStoredEval, markStoredCandidateDeleted, updateStoredEval, type StoredEval } from './persistence.js';
import { estimateUsageCost } from './pricing.js';
import type { StudioCandidateState, StudioProgressSample } from './types.js';

const safeName = (value: string): string => value.replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 80) || 'candidate';
const savePrivate = (path: string, value: string): void => {
  writeFileSync(path, value, { mode: 0o600 });
  chmodSync(path, 0o600);
};

const completed = (reason: string | null): boolean =>
  reason === 'model_finished' || reason === 'horizon_reached' || reason === 'bank_failure';

const checkRunManifest = (stored: StoredEval, runManifest: Record<string, unknown>): void => {
  const hash = createHash('sha256').update(JSON.stringify(runManifest)).digest('hex');
  if (stored.manifest.runManifestHash && stored.manifest.runManifestHash !== hash) {
    throw new Error('BankSim produced a different opening, build or configuration. Start a new Eval to compare matched runs.');
  }
  stored.manifest.runManifestHash = hash;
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
  private deleting = new Set<string>();
  private runners = new Map<string, EvaluationRunner>();
  private stopRequested = new Set<string>();

  constructor(private readonly root: string, private readonly adminTokenEnv: string) {}

  isRunning(id: string): boolean { return this.active.has(id) || this.deleting.has(id); }

  stop(id: string): boolean {
    if (!this.active.has(id)) return false;
    this.stopRequested.add(id);
    this.runners.get(id)?.requestStop();
    return true;
  }

  stopAll(): void {
    for (const id of this.active) this.stopRequested.add(id);
    for (const runner of this.runners.values()) runner.requestStop();
  }

  async deleteCandidateRun(id: string, candidateId: string): Promise<void> {
    if (this.isRunning(id)) throw new Error('Stop the Eval and wait for it to finish before deleting a run');
    const stored = loadStoredEval(this.root, id);
    const state = stored.manifest.candidates.find((item) => item.candidateId === candidateId);
    if (!state?.runId || state.status === 'deleted') throw new Error('No BankSim database run is attached to this candidate');
    const adminToken = process.env[this.adminTokenEnv];
    if (!adminToken) throw new Error(`Admin token environment variable ${this.adminTokenEnv} is not set`);
    const admin = new StudioAdminApi(stored.definition.serverUrl, adminToken);
    this.deleting.add(id);
    try {
      const info = await admin.runInfo(state.runId);
      if (info.status === 'active') await admin.stopRun(state.runId, 'Studio owner requested deletion');
      const result = await admin.deleteRun(state.runId);
      if (!result.deleted) throw new Error('BankSim did not confirm deletion');
      markStoredCandidateDeleted(this.root, id, candidateId);
    } finally {
      this.deleting.delete(id);
    }
  }

  async run(id: string, resume = false): Promise<void> {
    if (this.isRunning(id)) throw new Error('This Eval is already running');
    const stored = loadStoredEval(this.root, id);
    const unfinished = stored.manifest.candidates.filter((item) => item.status !== 'completed' && item.status !== 'deleted');
    if (!unfinished.length) return;
    if (!resume && unfinished.some((item) => item.runId)) throw new Error('Choose Resume to continue an existing Eval');
    this.stopRequested.delete(id);
    this.active.add(id);
    try {
      const adminToken = process.env[this.adminTokenEnv];
      if (!adminToken) throw new Error(`Admin token environment variable ${this.adminTokenEnv} is not set`);
      for (const candidate of stored.definition.candidates) {
        if (!unfinished.some((item) => item.candidateId === candidate.id)) continue;
        if (candidate.apiKeyEnv) checkProviderKey(candidate.apiKeyEnv, this.adminTokenEnv);
        if (candidate.adapter !== 'mock' && !candidate.apiKeyEnv) throw new Error(`${candidate.label} needs an API-key environment-variable name`);
        if (candidate.adapter !== 'mock' && !process.env[candidate.apiKeyEnv!]) throw new Error(`API-key environment variable ${candidate.apiKeyEnv} for ${candidate.label} is not set`);
      }
      await this.runSequentially(stored, adminToken, resume);
    } catch (error) {
      const current = loadStoredEval(this.root, id);
      const message = error instanceof Error ? error.message : 'Eval orchestration failed';
      for (const state of current.manifest.candidates) {
        if (state.status !== 'completed' && state.status !== 'deleted') {
          state.status = 'failed';
          state.error = message;
        }
      }
      current.manifest.status = aggregateStatus(current.manifest);
      updateStoredEval(current);
      throw error;
    } finally {
      this.active.delete(id);
      this.stopRequested.delete(id);
    }
  }

  private async runSequentially(stored: StoredEval, adminToken: string, resume: boolean): Promise<void> {
    const { definition, manifest, directory } = stored;
    const definitionHash = createHash('sha256').update(JSON.stringify(definition)).digest('hex');
    if (manifest.definitionHash && manifest.definitionHash !== definitionHash) throw new Error('The saved Eval definition changed after launch. Restore the original definition or start a new Eval.');
    manifest.definitionHash = definitionHash;
    const admin = new StudioAdminApi(definition.serverUrl, adminToken);
    const runtime = await admin.runtime();
    const scenarios = await admin.scenarios();
    if (definition.horizonMonths > runtime.maxHorizonMonths) throw new Error(`Selected horizon exceeds the server limit of ${runtime.maxHorizonMonths} months`);
    if (definition.scenarioId !== null && !scenarios.some((scenario) => scenario.id === definition.scenarioId)) throw new Error('Selected scenario is no longer available on the BankSim server');
    const pinned = manifest.runtime;
    if (pinned && (pinned.engineVersion !== runtime.engineVersion || pinned.scenarioVersion !== runtime.scenarioVersion ||
        pinned.scenarioCatalogHash !== runtime.scenarioCatalogHash || pinned.maxAdvanceMonths !== runtime.maxAdvanceMonths)) {
      throw new Error('BankSim runtime changed since this Eval started. Start a new Eval for the new runtime.');
    }
    manifest.runtime = runtime;
    const existing = manifest.candidates.find((item) => item.runId);
    if (!manifest.runManifestHash && existing?.runId) checkRunManifest(stored, (await admin.runInfo(existing.runId)).manifest);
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
      const hadExistingRun = Boolean(item.runId);
      const hadClientState = Boolean(item.runId && item.outputDirectory && existsSync(join(item.outputDirectory, 'client-run', safeName(item.runId), 'client-state.json')));
      item.status = 'provisioning';
      delete item.error;
      delete item.result;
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
          checkRunManifest(stored, created.manifest);
          updateStoredEval(stored);
        }

        let serverStatus: string | undefined;
        if (resume && hadExistingRun && item.runId) {
          const info = await admin.runInfo(item.runId);
          checkRunManifest(stored, info.manifest);
          serverStatus = info.status;
          if (!hadClientState && info.revision !== 0) throw new Error('Cannot resume a modified BankSim run without its saved client state.');
          for (const credential of info.credentials ?? []) {
            if (credential.credentialId !== item.credentialId) continue;
            if (credential.revokedAt === null || credential.revokedAt === undefined) await admin.revokeCredential(item.runId, credential.credentialId);
          }
        }
        const credential = await admin.issuePlayerToken(item.runId);
        item.credentialId = credential.credentialId;
        const playerEnv = `BANKSIM_STUDIO_PLAYER_${safeName(definition.id).replace(/-/g, '_')}_${index}`.toUpperCase();
        if (candidate.apiKeyEnv === playerEnv) throw new Error('Provider API key conflicts with the Studio player token name');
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
        const loaded = loadClientConfig(configPath, { ...process.env, [playerEnv]: credential.token });
        const provider = createProvider({ adapter: loaded.config.provider.adapter, ...(loaded.config.provider.baseUrl ? { baseUrl: loaded.config.provider.baseUrl } : {}), ...(loaded.modelApiKey ? { apiKey: loaded.modelApiKey } : {}), ...(loaded.config.provider.providerName ? { providerName: loaded.config.provider.providerName } : {}) });
        // A crash during export or cleanup can leave the client complete and Studio unfinished.
        const attached = resume && hadClientState ? EvaluationRunner.attach(loaded, provider) : undefined;
        const runner = attached && completed(attached.getState().terminalReason) ? attached : resume && hadClientState
          ? await EvaluationRunner.resume(loaded, provider)
          : await EvaluationRunner.start(loaded, provider);
        this.runners.set(definition.id, runner);
        if (this.stopRequested.has(definition.id)) runner.requestStop();
        item.status = 'running';
        captureTelemetry(item, candidate, runner, definition.maxNoProgressTurns);
        updateStoredEval(stored);
        let state: ReturnType<EvaluationRunner['getState']>;
        let telemetryError: Error | undefined;
        const telemetryTimer = setInterval(() => {
          try {
            if (captureTelemetry(item, candidate, runner, definition.maxNoProgressTurns)) updateStoredEval(stored);
          } catch (error) {
            telemetryError = error instanceof Error ? error : new Error('Could not save telemetry');
            runner.requestStop();
          }
        }, 1000);
        try {
          state = runner === attached ? runner.getState() : await runner.run();
          if (telemetryError) throw telemetryError;
        }
        finally {
          clearInterval(telemetryTimer);
          captureTelemetry(item, candidate, runner, definition.maxNoProgressTurns);
          updateStoredEval(stored);
          if (this.runners.get(definition.id) === runner) this.runners.delete(definition.id);
        }
        if (runner !== attached || !serverStatus) serverStatus = state.serverStatus;
        if (state.terminalReason === 'model_finished' && serverStatus === 'active') {
          serverStatus = (await admin.stopRun(item.runId, 'Studio model finished its attempt')).status;
        }
        const warnings: string[] = [];
        try { await runner.collectPlayerExport(); } catch { warnings.push('Player export unavailable'); }
        // A resumed client may still hold a score from an earlier checkpoint.
        let scoreReport: unknown;
        try {
          const report = await runner.collectScenarioEvaluation();
          scoreReport = report?.score;
          if (!report && definition.scenarioId !== null) warnings.push('Scenario evaluation unavailable');
        } catch { warnings.push('Scenario evaluation unavailable'); }
        const usage = estimateUsageCost(state.usageRecords, candidate.model);
        const scenarioScore = scoreReport && typeof scoreReport === 'object'
          ? (scoreReport as Record<string, unknown>).score ?? null
          : typeof scoreReport === 'number' ? scoreReport : null;
        item.result = {
          terminalReason: state.terminalReason,
          serverStatus,
          warnings,
          simulationStep: state.simulationStep,
          modelTurns: state.modelTurns,
          toolCalls: state.toolCalls,
          returnedModels: state.providerModels,
          evaluationProvenance: state.evaluationProvenance ?? null,
          tokenUsage: usage,
          scenarioScore,
          usage,
        };
        item.status = completed(state.terminalReason) ? 'completed' : 'failed';
        if (item.status === 'failed') item.error = `Run stopped: ${state.terminalReason ?? 'unknown reason'}`;
        if (item.telemetry) {
          item.telemetry.phase = item.status === 'completed' ? 'Completed' : 'Stopped';
          item.telemetry.serverStatus = serverStatus;
        }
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
        this.runners.delete(definition.id);
      }
    }
    manifest.status = aggregateStatus(manifest);
    updateStoredEval(stored);
  }
}
