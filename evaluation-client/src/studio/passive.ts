import { randomUUID } from 'node:crypto';
import { existsSync, writeFileSync } from 'node:fs';
import { BankSimApiClient, type HttpResult } from '../api.js';
import { publicConfigSnapshot } from '../config.js';
import { CLIENT_VERSION } from '../runner.js';
import { appendTranscript, makeOutcome, openRunFiles, readRunState, saveRunState, hasTranscriptEvent, type ClientRunState, type RunFiles } from '../state.js';
import type { LoadedConfig } from '../types.js';

const record = (value: unknown): Record<string, unknown> => value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
const terminal = (status: string) => ['horizon_reached', 'bank_failure', 'owner_stopped', 'server_error', 'interrupted'].includes(status);

/**
 * The baseline is an owner-controlled deterministic player. It makes no provider
 * requests and never changes a policy, submits a transaction or disables the
 * safety pause. One ordinary validated advance_time command closes each month.
 * The model/agent budgets apply to model candidates, not this reference run.
 */
export class PassiveBaselineRunner {
  readonly files: RunFiles;
  private readonly api: BankSimApiClient;
  private state: ClientRunState;
  private stopping = false;

  constructor(private readonly loaded: LoadedConfig, allowExisting: boolean, private readonly hasScenario: boolean) {
    const config = loaded.config;
    this.files = openRunFiles(loaded.outputPath, config.runId, allowExisting);
    this.api = new BankSimApiClient(config.serverUrl, config.runId, loaded.playerToken);
    if (existsSync(this.files.stateFile)) {
      this.state = readRunState(this.files);
      if (this.state.runId !== config.runId || this.state.evaluationProvenance?.provider.adapter !== 'passive') {
        throw new Error('Saved client state does not belong to this passive baseline run');
      }
    } else {
      const now = new Date().toISOString();
      this.state = {
        format: 'banksim-client-run', formatVersion: 1, clientVersion: CLIENT_VERSION,
        runId: config.runId, startedAt: now, updatedAt: now, terminalReason: null,
        serverStatus: 'active', simulationStep: 0, revision: 0, monthsRemaining: null,
        config: { ...publicConfigSnapshot(config), baseline: true },
        evaluationProvenance: {
          provider: { name: 'BankSim passive baseline', api: 'validated-player-api', adapter: 'passive', adapterVersion: '1.0.0' },
          model: 'banksim-passive', reasoningEffort: null, contextManagementPolicy: 'none',
          runBudget: config.limits, tokenBudget: { enforced: false, maxInputTokens: null, maxOutputTokens: null, maxTotalTokens: null },
        },
        prompt: { text: loaded.promptText, bytesBase64: loaded.promptBytesBase64, sha256: loaded.promptSha256 },
        systemInstructionVersion: 'passive-v1', messages: [], modelTurns: 0, toolCalls: 0,
        noProgressTurns: 0, transcriptGaps: [], providerModels: [], usageRecords: [],
      };
      writeFileSync(this.files.promptFile, Buffer.from(loaded.promptBytesBase64, 'base64'), { mode: 0o600 });
      appendTranscript(this.files, 'client_run_started', {
        runId: config.runId, clientVersion: CLIENT_VERSION, adapter: 'passive',
        evaluationProvenance: this.state.evaluationProvenance, model: 'banksim-passive', prompt: this.state.prompt,
        systemInstructionVersion: this.state.systemInstructionVersion, messages: [], toolDefinitions: [], config: this.state.config,
      });
      saveRunState(this.files, this.state);
    }
  }

  getState(): ClientRunState { return structuredClone(this.state); }
  requestStop(): void { this.stopping = true; }

  private async read(path: string): Promise<Record<string, unknown>> {
    const response = await this.api.get(path);
    appendTranscript(this.files, 'player_request', {
      method: 'GET', path: `/api/v1/runs/${this.loaded.config.runId}${path}`,
      responseStatus: response.status, responseBody: response.data,
    });
    if (response.status < 200 || response.status >= 300) throw new Error(`Passive baseline read ${path} failed (HTTP ${response.status})`);
    return record(response.data);
  }

  private observe(data: Record<string, unknown>): void {
    if (!Number.isSafeInteger(data.revision) || !Number.isSafeInteger(data.simulationStep) || typeof data.status !== 'string') {
      throw new Error('BankSim returned an incomplete passive baseline status');
    }
    this.state.revision = Number(data.revision);
    this.state.simulationStep = Number(data.simulationStep);
    this.state.serverStatus = data.status;
    this.state.monthsRemaining = typeof data.monthsRemaining === 'number' ? data.monthsRemaining : null;
  }

  private async reconcile(): Promise<void> {
    const pending = this.state.outstandingCommand;
    if (!pending) return;
    let response: HttpResult = await this.api.getCommand(pending.commandId);
    appendTranscript(this.files, 'player_command_status_check', { commandId: pending.commandId, responseStatus: response.status, responseBody: response.data });
    if (response.status === 404 && record(record(response.data).error).code === 'COMMAND_NOT_FOUND') {
      response = await this.api.post('/commands', pending.body);
      appendTranscript(this.files, 'player_command_submitted', {
        commandId: pending.commandId, requestBody: pending.body, responseStatus: response.status, responseBody: response.data,
      });
    }
    for (let attempt = 0; attempt < 60 && record(record(response.data).progress).status === 'running'; attempt++) {
      await new Promise(resolve => setTimeout(resolve, 1000));
      response = await this.api.getCommand(pending.commandId);
    }
    const data = record(response.data);
    if (data.commandId !== pending.commandId || record(data.progress).status === 'running' || typeof data.accepted !== 'boolean') {
      throw new Error('Passive baseline command outcome is uncertain; resume to reconcile the same command');
    }
    this.observe(data);
    const eventId = `passive-command-${pending.commandId}`;
    if (!hasTranscriptEvent(this.files, eventId)) appendTranscript(this.files, 'player_command_completed', {
      eventId, commandId: pending.commandId, toolCallId: pending.toolCallId, toolName: pending.toolName,
      requestBody: pending.body, responseStatus: response.status, responseBody: response.data,
    });
    // Increment exactly once alongside removing the durable pending command.
    this.state.toolCalls++;
    delete this.state.outstandingCommand;
    saveRunState(this.files, this.state);
    if (response.status >= 400 || data.accepted !== true || Number(data.monthsClosed) !== 1) {
      throw new Error('BankSim rejected or could not complete a passive baseline monthly close');
    }
  }

  async run(): Promise<ClientRunState> {
    if (terminal(this.state.serverStatus) && !this.state.outstandingCommand) {
      if (!this.state.terminalReason || this.state.terminalReason !== this.state.serverStatus) this.finish(this.state.serverStatus);
      return this.getState();
    }
    this.state.terminalReason = null;
    delete this.state.endedAt;
    delete this.state.outcome;
    try {
      // A crash after submission must reconcile that exact command, never issue a duplicate close.
      await this.reconcile();
      const overview = await this.read('/agent/overview');
      if (overview.revision !== this.state.revision) throw new Error('Passive baseline run was modified externally; refusing to continue');
      this.observe(overview);
      saveRunState(this.files, this.state);
      while (!terminal(this.state.serverStatus)) {
        if (this.stopping) { this.finish('interrupted'); return this.getState(); }
        const id = randomUUID();
        const body = { commandId: id, expectedRevision: this.state.revision, type: 'advance_time', payload: { months: 1 } };
        this.state.outstandingCommand = { commandId: id, body, toolCallId: id, toolName: 'advance_time', toolIndex: 0, turnId: 'passive' };
        saveRunState(this.files, this.state);
        appendTranscript(this.files, 'player_command_prepared', { ...this.state.outstandingCommand });
        await this.reconcile();
      }
      this.finish(this.state.serverStatus);
    } catch (error) {
      this.finish('server_error', { message: error instanceof Error ? error.message : 'Passive baseline error' });
    }
    return this.getState();
  }

  private finish(reason: string, details: Record<string, unknown> = {}): void {
    this.state.terminalReason = reason;
    this.state.endedAt = new Date().toISOString();
    this.state.outcome = makeOutcome(this.state, reason);
    appendTranscript(this.files, 'client_outcome', { ...this.state.outcome, details });
    saveRunState(this.files, this.state);
  }

  async collectPlayerExport(): Promise<Record<string, unknown>> {
    const data = await this.read('/export');
    writeFileSync(this.files.exportFile, `${JSON.stringify(data, null, 2)}\n`, { mode: 0o600 });
    appendTranscript(this.files, 'player_export_collected', { path: 'player-export.json', responseStatus: 200 });
    saveRunState(this.files, this.state);
    return data;
  }

  async collectScenarioEvaluation(): Promise<Record<string, unknown> | null> {
    if (!this.hasScenario) return null;
    const envelope = await this.read('/reports/report.scenario');
    if (!envelope.data || typeof envelope.data !== 'object') return null;
    const data = record(envelope.data);
    this.state.scenarioEvaluation = data;
    writeFileSync(this.files.scenarioFile, `${JSON.stringify(data, null, 2)}\n`, { mode: 0o600 });
    appendTranscript(this.files, 'scenario_evaluation_collected', { path: 'scenario-evaluation.json', responseStatus: 200, score: data.score ?? null });
    saveRunState(this.files, this.state);
    return data;
  }
}
