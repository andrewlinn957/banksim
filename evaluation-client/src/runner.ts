import { randomUUID } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { isDeepStrictEqual } from 'node:util';
import type { LoadedConfig, ChatMessage, EvaluationProvenance, FunctionToolDefinition, JsonObject, ModelProvider, ProviderRequest, ProviderResponse, ToolCall } from './types.js';
import { BankSimApiClient, ApiTransportError, type HttpResult } from './api.js';
import { applyPlayerToolDefinitionOverrides, buildPlayerTools } from './tools.js';
import { DEFAULT_OPENING_BRIEFING_TEMPLATE, PLAYER_PROTOCOL_INSTRUCTIONS, SYSTEM_INSTRUCTION_VERSION } from './protocol.js';
import { publicConfigSnapshot } from './config.js';
import { deleteRule, evaluateRule, MAX_EVALUATED_IDS_PER_STEP, readNotes, searchNotes, setRule, writeNotes } from './agentWorkspace.js';
import { tokenBudgetSnapshot, tokenBudgetProvenance, tokenBudgetMessage, reportedTotalTokens, providerOutputTokenLimit } from './token-budget.js';
import {
  appendTranscript,
  hashProviderInput,
  makeOutcome,
  openRunFiles,
  readRunState,
  recordGap,
  savePlayerResponse,
  saveRunState,
  hasTranscriptEvent,
  type ClientRunState,
  type PendingCommand,
  type PendingToolTurn,
  type RunFiles,
} from './state.js';

export const CLIENT_VERSION = '0.2.0';
const CONTEXT_GAP_NOTICE_VERSION = 'resume-gap-note-v1';
const PROVIDER_GAP_NOTICE_VERSION = 'provider-gap-v1';
const ANTHROPIC_CONTEXT_POLICY = 'anthropic-append-only-v1';
const LEGACY_CONTEXT_POLICY = 'manual-transcript-windowed-tool-results-v1';
export const CONTEXT_MANAGEMENT_POLICY = 'manual-transcript-windowed-tool-results-v2';

type RecordValue = Record<string, unknown>;
const isRecord = (value: unknown): value is RecordValue => Boolean(value) && typeof value === 'object' && !Array.isArray(value);
const asRecord = (value: unknown): RecordValue => isRecord(value) ? value : {};
const now = () => new Date().toISOString();
const json = (value: unknown) => JSON.stringify(value);
const successful = (result: HttpResult) => result.status >= 200 && result.status < 300;
const finiteNumber = (value: unknown, fallback = 0) => typeof value === 'number' && Number.isFinite(value) ? value : fallback;

const evaluationProvenance = (loaded: LoadedConfig, provider: ModelProvider): EvaluationProvenance => ({
  provider: structuredClone(provider.info),
  model: loaded.config.provider.model,
  reasoningEffort: loaded.config.provider.reasoningEffort ?? null,
  contextManagementPolicy: loaded.config.provider.adapter === 'anthropic-messages' ? ANTHROPIC_CONTEXT_POLICY : CONTEXT_MANAGEMENT_POLICY,
  runBudget: structuredClone(loaded.config.limits),
  tokenBudget: tokenBudgetProvenance(loaded.config.limits),
});

interface BootstrapData {
  overview: RecordValue;
  controls: RecordValue;
  reports: Array<{ id: string; title: string; available: boolean; queryFields?: string[]; querySchema?: JsonObject }>;
  scenarioBriefing: unknown | null;
}

const safeContents = (value: unknown): string => {
  try { return JSON.stringify(value); } catch { return '[unserializable tool result]'; }
};

const presentationKeys = new Set(['ariaLabel', 'guiLocation', 'axisLabels', 'currentWidth', 'targetLeft', 'points', 'svg', 'chartPath']);
const compactValue = (value: unknown, path = ''): unknown => {
  if (Array.isArray(value)) {
    // Auction history is chronological. Give the model the latest settlements.
    const sample = path === 'iltr.history' ? value.slice(-6) : value.slice(0, 6);
    const values = sample.map(item => compactValue(item));
    return value.length > 6 ? { items_returned: values, items_total: value.length, items_omitted: value.length - values.length, detail_available: true } : values;
  }
  if (!isRecord(value)) return value;
  return Object.fromEntries(Object.entries(value).filter(([key]) => !presentationKeys.has(key)).map(([key, item]) => [key, compactValue(item, path ? path + '.' + key : key)]));
};

const compactControls = (value: RecordValue): RecordValue => {
  const controls = Array.isArray(value.controls) ? value.controls.map((raw) => {
    const item = asRecord(raw);
    return Object.fromEntries(Object.entries(item).filter(([key]) => !['guiLocation', 'inputFields', 'sliderStep', 'exactInputAllowsIntermediateValues', 'persistent'].includes(key)));
  }) : [];
  return { ...value, controls };
};

const OPENING_MESSAGE_COUNT = 3;
const MAX_CONTEXT_TURNS = 24;
const MAX_FULL_TOOL_RESULTS = 6;

const prepareMessagesForProvider = (messages: ChatMessage[], policy: string | undefined): ChatMessage[] => {
  const legacy = policy === LEGACY_CONTEXT_POLICY;
  // Keep each assistant message (including Responses reasoning items) with all
  // its function outputs. Only the provider input is shortened.
  let turns = 0;
  let start = OPENING_MESSAGE_COUNT;
  let fullResults = 0;
  let firstFullResult = messages.length;
  for (let index = messages.length - 1; index >= OPENING_MESSAGE_COUNT; index -= 1) {
    const message = messages[index];
    if (!legacy && message?.role === 'assistant') {
      turns += 1;
      if (turns > MAX_CONTEXT_TURNS) break;
      if (turns === MAX_CONTEXT_TURNS) start = index;
    }
    if (message?.role === 'tool' && fullResults < MAX_FULL_TOOL_RESULTS) {
      firstFullResult = index;
      fullResults += 1;
    }
  }
  const context = structuredClone(messages.slice(0, OPENING_MESSAGE_COUNT));
  if (turns > MAX_CONTEXT_TURNS) {
    context.push({
      role: 'system',
      content: `Only the latest ${MAX_CONTEXT_TURNS} turns are shown. Earlier turns are omitted. Re-read current BankSim information as needed.`,
    });
  } else start = OPENING_MESSAGE_COUNT;
  const omitted = legacy
    ? '[Earlier read result omitted to save context. Re-read with the matching BankSim player tool if needed.]'
    : '[Earlier tool result omitted to save context. Re-read current BankSim information if needed.]';
  for (let index = start; index < messages.length; index += 1) {
    const message = messages[index]!;
    context.push(message.role === 'tool' && index < firstFullResult
      ? { ...message, content: omitted }
      : structuredClone(message));
  }
  return context;
};

export class EvaluationRunner {
  readonly api: BankSimApiClient;
  readonly files: RunFiles;
  private tools: FunctionToolDefinition[] = [];
  private currentOverview: RecordValue = {};
  private stopRequested = false;
  private state: ClientRunState;

  private constructor(readonly loaded: LoadedConfig, private readonly provider: ModelProvider, files: RunFiles, state: ClientRunState) {
    this.api = new BankSimApiClient(loaded.config.serverUrl, loaded.config.runId, loaded.playerToken, 300_000);
    this.files = files;
    this.state = state;
    this.tools = state.pinnedTools ?? applyPlayerToolDefinitionOverrides(buildPlayerTools({ ...(loaded.config.enableNotes ? { enableNotes: true } : {}), ...(loaded.config.enableRules ? { enableRules: true } : {}) }), loaded.config.toolDefinitionOverrides);
    if (loaded.config.provider.adapter === 'anthropic-messages') state.pinnedTools ??= structuredClone(this.tools);
  }

  private get noticeRole(): 'user' | 'system' {
    return this.loaded.config.provider.adapter === 'anthropic-messages' ? 'user' : 'system';
  }

  static async start(loaded: LoadedConfig, provider: ModelProvider): Promise<EvaluationRunner> {
    const files = openRunFiles(loaded.outputPath, loaded.config.runId, false);
    writeFileSync(files.promptFile, Buffer.from(loaded.promptBytesBase64, 'base64'), { mode: 0o600 });
    const runner = new EvaluationRunner(loaded, provider, files, {
      format: 'banksim-client-run', formatVersion: 1, clientVersion: CLIENT_VERSION,
      runId: loaded.config.runId, startedAt: now(), updatedAt: now(), terminalReason: null,
      serverStatus: 'unknown', simulationStep: 0, revision: 0, monthsRemaining: null,
      config: publicConfigSnapshot(loaded.config),
      evaluationProvenance: evaluationProvenance(loaded, provider),
      prompt: { text: loaded.promptText, bytesBase64: loaded.promptBytesBase64, sha256: loaded.promptSha256 },
      systemInstructionVersion: SYSTEM_INSTRUCTION_VERSION,
      messages: [], modelTurns: 0, toolCalls: 0, noProgressTurns: 0,
      transcriptGaps: [], providerModels: [loaded.config.provider.model], usageRecords: [],
    });
    await runner.bootstrap();
    return runner;
  }

  static async resume(loaded: LoadedConfig, provider: ModelProvider): Promise<EvaluationRunner> {
    const files = openRunFiles(loaded.outputPath, loaded.config.runId, true);
    const state = readRunState(files);
    if (state.prompt.sha256 !== loaded.promptSha256) throw new Error('Prompt file hash differs from the saved attempt; resume with the original prompt file.');
    const resumable = ['interrupted', 'provider_error', 'provider_timeout', 'budget_exhausted'];
    if (state.terminalReason === 'server_error' && state.serverStatus === 'active') resumable.push('server_error');
    if (state.terminalReason && !resumable.includes(state.terminalReason)) {
      throw new Error(`This attempt is terminal (${state.terminalReason}) and cannot be resumed.`);
    }
    if (state.runId !== loaded.config.runId) throw new Error('Saved client state belongs to a different run ID.');
    const previousConfig = asRecord(state.config);
    const nextConfig = publicConfigSnapshot(loaded.config);
    const nextProvenance = evaluationProvenance(loaded, provider);
    const previousProvenance = state.evaluationProvenance;
    // Continue existing evaluations under their recorded context policy.
    if (previousProvenance?.contextManagementPolicy === LEGACY_CONTEXT_POLICY) {
      nextProvenance.contextManagementPolicy = LEGACY_CONTEXT_POLICY;
    }
    const previousProvider = asRecord(previousConfig.provider);
    const nextProvider = asRecord(nextConfig.provider);
    if (state.messages[0]?.content !== (loaded.config.systemInstruction ?? PLAYER_PROTOCOL_INSTRUCTIONS) ||
        (previousConfig.openingBriefingTemplate !== undefined && previousConfig.openingBriefingTemplate !== loaded.config.openingBriefingTemplate)) {
      throw new Error('System instruction or briefing template differs from the saved attempt.');
    }
    if (json(previousConfig.serverUrl) !== json(nextConfig.serverUrl) ||
        json(previousConfig.runId) !== json(nextConfig.runId) ||
        !isDeepStrictEqual(previousProvider, nextProvider) ||
        (previousProvenance !== undefined && json({ ...previousProvenance, runBudget: undefined }) !== json({ ...nextProvenance, runBudget: undefined })) ||
        !isDeepStrictEqual(previousConfig.toolDefinitionOverrides ?? {}, nextConfig.toolDefinitionOverrides ?? {}) ||
        Boolean(previousConfig.enableNotes) !== Boolean(nextConfig.enableNotes) || Boolean(previousConfig.enableRules) !== Boolean(nextConfig.enableRules)) {
      throw new Error('Server, run ID, provider settings, adapter provenance or player-tool definitions differ from the saved attempt; resume with the original settings.');
    }
    const previousLimits = asRecord(previousConfig.limits);
    const nextLimits = asRecord(nextConfig.limits);
    if (previousLimits.maxTotalTokens !== nextLimits.maxTotalTokens || previousLimits.maxMonthlyTokens !== nextLimits.maxMonthlyTokens) throw new Error('Token budgets are fixed for an attempt; resume with original caps.');
    const limitsChanged = json(previousLimits) !== json(nextLimits);
    if (limitsChanged) {
      for (const key of ['maxModelTurns', 'maxToolCalls', 'maxNoProgressTurns']) {
        if (finiteNumber(nextLimits[key]) < finiteNumber(previousLimits[key])) throw new Error('Resume limits may be raised, but not lowered, within an attempt.');
      }
      if (state.assignedLimits && (loaded.config.limits.maxModelTurns > state.assignedLimits.maxModelTurns ||
          loaded.config.limits.maxToolCalls > state.assignedLimits.maxToolCalls)) {
        throw new Error("Local limits exceed the run's assigned budget.");
      }
      state.config = nextConfig;
    }
    nextProvenance.runBudget = structuredClone(loaded.config.limits);
    state.evaluationProvenance ??= nextProvenance;
    if (limitsChanged) state.evaluationProvenance.runBudget = structuredClone(loaded.config.limits);
    const previousTerminalReason = state.terminalReason;
    state.terminalReason = null;
    delete state.endedAt;
    delete state.outcome;
    const runner = new EvaluationRunner(loaded, provider, files, state);
    await runner.reconcileAtResume();
    if (limitsChanged) appendTranscript(files, 'client_budget_extended', { previousLimits, newLimits: nextLimits, version: 'budget-policy-v1' });
    if (previousTerminalReason) appendTranscript(files, 'client_resumed', { previousTerminalReason });
    saveRunState(files, state);
    return runner;
  }

  static attach(loaded: LoadedConfig, provider: ModelProvider, options: { verifyPrompt?: boolean } = {}): EvaluationRunner {
    const files = openRunFiles(loaded.outputPath, loaded.config.runId, true);
    const state = readRunState(files);
    if (options.verifyPrompt !== false && state.prompt.sha256 !== loaded.promptSha256) throw new Error('Prompt file hash differs from the saved attempt.');
    if (state.runId !== loaded.config.runId || state.config.serverUrl !== loaded.config.serverUrl) throw new Error('Saved client state belongs to a different server or run ID.');
    return new EvaluationRunner(loaded, provider, files, state);
  }

  requestStop(): void {
    this.stopRequested = true;
  }

  getState(): ClientRunState { return this.state; }

  private async read(path: string, body?: unknown): Promise<HttpResult> {
    const method = body === undefined ? 'GET' : 'POST';
    const result = body === undefined ? await this.api.get(path) : await this.api.post(path, body);
    appendTranscript(this.files, 'player_request', {
      method, path: `/api/v1/runs/${this.loaded.config.runId}${path}`,
      ...(body !== undefined ? { requestBody: body } : {}),
      responseStatus: result.status,
      responseBody: result.data,
    });
    return result;
  }

  private requireRead(result: HttpResult, label: string): RecordValue {
    if (!successful(result)) throw new Error(`${label} failed with HTTP ${result.status}`);
    return asRecord(result.data);
  }

  private observe(data: RecordValue): void {
    const revision = data.revision;
    const step = data.simulationStep;
    if (Number.isSafeInteger(revision)) this.state.revision = revision as number;
    if (Number.isSafeInteger(step)) this.state.simulationStep = step as number;
    if (typeof data.status === 'string') this.state.serverStatus = data.status;
    if (typeof data.monthsRemaining === 'number' || data.monthsRemaining === null) this.state.monthsRemaining = data.monthsRemaining;
    if (typeof data.controlContractVersion === 'string') {
      if (this.state.toolContractVersion && this.state.toolContractVersion !== data.controlContractVersion) {
        throw new Error(`Player tool contract changed during this attempt (${this.state.toolContractVersion} to ${data.controlContractVersion}).`);
      }
      this.state.toolContractVersion = data.controlContractVersion;
    }
    if (typeof data.reportContractVersion === 'string') {
      if (this.state.reportContractVersion && this.state.reportContractVersion !== data.reportContractVersion) {
        throw new Error(`Player report contract changed during this attempt (${this.state.reportContractVersion} to ${data.reportContractVersion}).`);
      }
      this.state.reportContractVersion = data.reportContractVersion;
    }
    if (typeof data.contractVersion === 'string') {
      if (this.state.agentContractVersion && this.state.agentContractVersion !== data.contractVersion) {
        throw new Error(`BankSim agent data contract changed during this attempt (${this.state.agentContractVersion} to ${data.contractVersion}).`);
      }
      this.state.agentContractVersion = data.contractVersion;
    }
    this.state.lastOverview = data;
  }

  private validateAssignedLimits(data: RecordValue): { maxModelTurns: number; maxToolCalls: number } {
    const limits = asRecord(data.evaluationLimits);
    const maxModelTurns = limits.maxModelTurns;
    const maxToolCalls = limits.maxToolCalls;
    if (!Number.isSafeInteger(maxModelTurns) || !Number.isSafeInteger(maxToolCalls) || (maxModelTurns as number) < 1 || (maxToolCalls as number) < 1) {
      throw new Error('BankSim overview omitted valid administrator-assigned model and tool-call budgets.');
    }
    const assigned = { maxModelTurns: maxModelTurns as number, maxToolCalls: maxToolCalls as number };
    if (this.loaded.config.limits.maxModelTurns > assigned.maxModelTurns || this.loaded.config.limits.maxToolCalls > assigned.maxToolCalls) {
      throw new Error(`Local limits exceed the run's assigned budget (maxModelTurns=${assigned.maxModelTurns}, maxToolCalls=${assigned.maxToolCalls}).`);
    }
    if (this.state.assignedLimits && json(this.state.assignedLimits) !== json(assigned)) {
      throw new Error('Administrator-assigned run budgets changed after the attempt started.');
    }
    this.state.assignedLimits = assigned;
    return assigned;
  }

  private async bootstrap(): Promise<void> {
    const runId = this.loaded.config.runId;
    const overviewResponse = await this.read('/agent/overview');
    const overview = this.requireRead(overviewResponse, 'Opening overview');
    const assignedLimits = this.validateAssignedLimits(overview);
    this.observe(overview);
    const controlsResponse = await this.read('/controls');
    const controls = this.requireRead(controlsResponse, 'Opening controls');
    const reportResponse = await this.read('/reports');
    const reportData = this.requireRead(reportResponse, 'Report catalogue');
    const reports = Array.isArray(reportData.reports) ? reportData.reports as BootstrapData['reports'] : [];
    this.state.latestControls = controls;
    this.state.reportCatalog = reports;
    this.currentOverview = asRecord(overview.agentOverview);
    const openingBriefing = {
      overview: this.currentOverview,
      runStatus: { status: this.state.serverStatus, simulationStep: this.state.simulationStep, monthsRemaining: this.state.monthsRemaining, ...assignedLimits },
    };
    const briefingTemplate = this.loaded.config.openingBriefingTemplate ?? DEFAULT_OPENING_BRIEFING_TEMPLATE;
    this.state.messages = [
      { role: 'system', content: this.loaded.config.systemInstruction ?? PLAYER_PROTOCOL_INSTRUCTIONS },
      { role: 'user', content: briefingTemplate.replaceAll('{{briefing}}', () => JSON.stringify(openingBriefing)) },
      { role: 'user', content: this.loaded.promptText },
    ];
    appendTranscript(this.files, 'client_run_started', {
      runId, clientVersion: CLIENT_VERSION, adapter: this.provider.info.adapter,
      evaluationProvenance: this.state.evaluationProvenance,
      model: this.loaded.config.provider.model,
      toolContractVersion: this.state.toolContractVersion ?? null,
      reportContractVersion: this.state.reportContractVersion ?? null,
      agentContractVersion: this.state.agentContractVersion ?? null,
      prompt: { text: this.loaded.promptText, bytesBase64: this.loaded.promptBytesBase64, sha256: this.loaded.promptSha256 },
      systemInstructionVersion: SYSTEM_INSTRUCTION_VERSION,
      openingBriefing,
      messages: this.state.messages,
      toolDefinitions: this.tools,
      config: this.state.config,
    });
    saveRunState(this.files, this.state);
  }

  async inspect(): Promise<RecordValue> {
    const result = await this.read('/overview');
    const data = this.requireRead(result, 'Overview');
    this.observe(data);
    saveRunState(this.files, this.state);
    return data;
  }

  async collectPlayerExport(): Promise<RecordValue> {
    const result = await this.read('/export');
    const data = this.requireRead(result, 'Player export');
    writeFileSync(this.files.exportFile, `${JSON.stringify(data, null, 2)}\n`, { mode: 0o600 });
    appendTranscript(this.files, 'player_export_collected', { path: 'player-export.json', responseStatus: result.status });
    saveRunState(this.files, this.state);
    return data;
  }

  async collectScenarioEvaluation(): Promise<RecordValue | null> {
    const scenarioReport = this.state.reportCatalog?.find((report) => report.id === 'report.scenario' && report.available);
    if (!scenarioReport) return null;
    const result = await this.read('/reports/report.scenario');
    const envelope = this.requireRead(result, 'Scenario evaluation report');
    if (!isRecord(envelope.data)) return null;
    const data = envelope.data;
    this.state.scenarioEvaluation = data;
    writeFileSync(this.files.scenarioFile, `${JSON.stringify(data, null, 2)}\n`, { mode: 0o600 });
    appendTranscript(this.files, 'scenario_evaluation_collected', {
      path: 'scenario-evaluation.json', responseStatus: result.status,
      scenarioId: asRecord(data.scenario).id ?? null,
      score: data.score ?? null,
    });
    saveRunState(this.files, this.state);
    return data;
  }

  async run(): Promise<ClientRunState> {
    if (this.state.terminalReason) return this.state;
    if (this.state.pendingProviderRequest && !this.state.pendingProviderResponse) {
      recordGap(this.state, 'provider_response_missing', `Provider request for turn ${this.state.pendingProviderRequest.turnNumber} started but no response was durably recorded; resuming does not assume whether it completed.`);
      appendTranscript(this.files, 'transcript_gap', { ...this.state.transcriptGaps.at(-1)! });
      this.state.messages.push({
        role: this.noticeRole,
        content: `Resume notice (${PROVIDER_GAP_NOTICE_VERSION}): the previous provider request may have completed, but its response was not saved. No tool call from that missing response was executed by this client. Do not infer what it said; continue from the saved messages and current BankSim information.`,
      });
      const unknownStep = this.state.pendingProviderRequest.simulationStep ?? this.state.simulationStep;
      delete this.state.pendingProviderRequest;
      if (tokenBudgetSnapshot(this.loaded.config.limits, this.state.usageRecords, this.state.simulationStep).enforced) {
        this.state.usageRecords.push({ usage: null, simulationStep: unknownStep, reason: 'provider_response_missing' });
        // Clearing a missing request and recording unknown usage must be one durable save.
        await this.finish('token_usage_unknown', { phase: 'resume_provider_gap' });
        return this.state;
      }
      saveRunState(this.files, this.state);
    }
    if (this.state.pendingToolTurn) await this.processPendingToolTurn();

    while (!this.state.terminalReason) {
      if (this.stopRequested) {
        await this.finish('interrupted');
        break;
      }
      if (this.isTerminalServerStatus()) {
        await this.finish(this.state.serverStatus);
        break;
      }
      if (!this.state.pendingProviderResponse && this.state.noProgressTurns >= this.loaded.config.limits.maxNoProgressTurns) {
        await this.finish('budget_exhausted', { budget: 'maxNoProgressTurns', simulationStep: this.state.simulationStep });
        break;
      }
      if (!this.state.pendingProviderResponse && this.state.modelTurns >= this.loaded.config.limits.maxModelTurns) {
        await this.finish('budget_exhausted', { budget: 'maxModelTurns' });
        break;
      }
      if (!this.state.pendingProviderResponse && this.state.toolCalls >= this.loaded.config.limits.maxToolCalls) {
        await this.finish('budget_exhausted', { budget: 'maxToolCalls' });
        break;
      }

      let turnId: string;
      let response = this.state.pendingProviderResponse;
      if (!response) {
        try {
          await this.refreshContextForTurn();
        } catch (error) {
          appendTranscript(this.files, 'player_refresh_failed', { message: error instanceof Error ? error.message : 'Unknown refresh error' });
          await this.finish('server_error', { phase: 'pre_model_refresh' });
          break;
        }
        if (this.isTerminalServerStatus()) {
          await this.finish(this.state.serverStatus);
          break;
        }

        if (this.stopRequested) { await this.finish('interrupted'); break; }
        const tokenBudget = tokenBudgetSnapshot(this.loaded.config.limits, this.state.usageRecords, this.state.simulationStep);
        if (tokenBudget.enforced && tokenBudget.unknownUsageRecords > 0) { await this.finish('token_usage_unknown', { tokenBudget }); break; }
        const minimumProviderOutput = this.loaded.config.provider.adapter === 'openai-responses' ? 16 : 1;
        if (tokenBudget.remainingTotalTokens !== null && tokenBudget.remainingTotalTokens < minimumProviderOutput) { await this.finish('budget_exhausted', { budget: 'maxTotalTokens', tokenBudget }); break; }
        if (tokenBudget.remainingMonthlyTokens !== null && tokenBudget.remainingMonthlyTokens < minimumProviderOutput) {
          await this.advanceForMonthlyTokenLockout(tokenBudget);
          continue;
        }
        const outputTokenLimit = providerOutputTokenLimit(tokenBudget.remainingTokens);
        const nativeClaude = this.loaded.config.provider.adapter === 'anthropic-messages';
        const budgetMessage = tokenBudgetMessage(tokenBudget);
        // Signed thinking blocks depend on the complete, unchanged prefix. Persist
        // new notices at the end instead of editing older messages on each turn.
        if (nativeClaude && budgetMessage) this.state.messages.push({ ...budgetMessage, role: 'user' });
        const requestMessages = nativeClaude ? structuredClone(this.state.messages)
          : prepareMessagesForProvider(this.state.messages, this.state.evaluationProvenance?.contextManagementPolicy);
        if (!nativeClaude && budgetMessage) requestMessages.push(budgetMessage);
        turnId = randomUUID();
        const turnNumber = this.state.modelTurns + 1;
        const request: ProviderRequest = {
          model: this.loaded.config.provider.model,
          messages: requestMessages,
          tools: structuredClone(this.tools),
          sampling: {
            ...(this.loaded.config.provider.temperature !== undefined ? { temperature: this.loaded.config.provider.temperature } : {}),
            ...(this.loaded.config.provider.topP !== undefined ? { topP: this.loaded.config.provider.topP } : {}),
            ...(this.loaded.config.provider.seed !== undefined ? { seed: this.loaded.config.provider.seed } : {}),
            ...(this.loaded.config.provider.reasoningEffort !== undefined ? { reasoningEffort: this.loaded.config.provider.reasoningEffort } : {}),
            requestTimeoutMs: this.loaded.config.provider.requestTimeoutMs,
            maxProviderRetries: tokenBudget.enforced ? 0 : this.loaded.config.provider.maxProviderRetries,
            ...(outputTokenLimit !== undefined ? { maxOutputTokens: outputTokenLimit } : {}),
          },
        };
        const inputHash = hashProviderInput(request);
        const messageChars = JSON.stringify(request.messages).length;
        const toolSchemaChars = JSON.stringify(request.tools).length;
        this.state.modelTurns += 1;
        this.state.pendingProviderRequest = { turnId, turnNumber, messages: request.messages, tools: request.tools, startedAt: now(), inputHash, simulationStep: this.state.simulationStep };
        saveRunState(this.files, this.state);
        appendTranscript(this.files, 'model_request', {
          turnId, turnNumber, adapter: this.provider.info.adapter, requestedModel: request.model,
          evaluationProvenance: this.state.evaluationProvenance,
          messages: request.messages, tools: request.tools,
          sampling: request.sampling, inputHash,
          contextSize: { messageChars, toolSchemaChars, totalChars: messageChars + toolSchemaChars, note: 'Character counts are size proxies; provider usage below is authoritative token accounting.' },
        });

        const received = await this.callProviderWithRetries(request, turnId, turnNumber);
        if (!received) break;
        response = received;
        this.state.pendingProviderResponse = response;
        saveRunState(this.files, this.state);
        savePlayerResponse(this.files, this.state, response);
      } else {
        const pendingRequest = this.state.pendingProviderRequest;
        if (!pendingRequest) throw new Error('Saved provider response has no matching request metadata');
        turnId = pendingRequest.turnId;
        const eventId = `model-response-${turnId}`;
        if (!hasTranscriptEvent(this.files, eventId)) savePlayerResponse(this.files, this.state, response);
      }
      const providerSimulationStep = this.state.pendingProviderRequest?.simulationStep ?? this.state.simulationStep;
      delete this.state.pendingProviderResponse;
      delete this.state.pendingProviderRequest;
      if (response.returnedModel && !this.state.providerModels.includes(response.returnedModel)) this.state.providerModels.push(response.returnedModel);
      this.state.usageRecords.push({
        turnId, provider: this.state.evaluationProvenance?.provider,
        requestedModel: response.requestedModel, returnedModel: response.returnedModel,
        reasoningEffort: this.state.evaluationProvenance?.reasoningEffort ?? null,
        contextManagementPolicy: this.state.evaluationProvenance?.contextManagementPolicy,
        usage: response.usage, latencyMs: response.latencyMs, simulationStep: providerSimulationStep,
      });
      const budgetAfterResponse = tokenBudgetSnapshot(this.loaded.config.limits, this.state.usageRecords, this.state.simulationStep);
      if (budgetAfterResponse.enforced && reportedTotalTokens(response.usage, this.loaded.config.provider.adapter) === null) {
        await this.finish('token_usage_unknown', { tokenBudget: budgetAfterResponse });
        break;
      }
      if (response.finishReason === 'token_budget_truncated') {
        saveRunState(this.files, this.state);
        const minimumProviderOutput = this.loaded.config.provider.adapter === 'openai-responses' ? 16 : 1;
        if (budgetAfterResponse.remainingTokens !== null && budgetAfterResponse.remainingTokens < minimumProviderOutput) continue;
        await this.finish('budget_exhausted', { budget: 'provider_output_limit', tokenBudget: budgetAfterResponse });
        break;
      }
      // A response may cross the cap due to its input tokens; do not execute
      // any decisions from a response beyond the configured budget.
      if (budgetAfterResponse.enforced && ((budgetAfterResponse.maxTotalTokens !== null && budgetAfterResponse.usedTotalTokens > budgetAfterResponse.maxTotalTokens) ||
        (budgetAfterResponse.maxMonthlyTokens !== null && budgetAfterResponse.usedMonthlyTokens > budgetAfterResponse.maxMonthlyTokens))) {
        appendTranscript(this.files, 'model_tool_calls_not_executed', { turnId, reason: 'token_budget_exceeded', tokenBudget: budgetAfterResponse });
        saveRunState(this.files, this.state);
        continue;
      }
      const calls = response.message.tool_calls ?? [];
      if (calls.length === 0) {
        this.state.messages.push(response.message);
        await this.finish('model_finished', { finishReason: response.finishReason });
        break;
      }
      this.state.pendingToolTurn = {
        turnId, assistantMessage: response.message, calls, nextToolIndex: 0, toolResponses: [],
        countedCallIds: [], simulationStepAtStart: this.state.simulationStep,
      };
      saveRunState(this.files, this.state);
      await this.processPendingToolTurn();
      if (this.state.terminalReason) break;
    }
    return this.state;
  }

  private async callProviderWithRetries(request: ProviderRequest, turnId: string, turnNumber: number): Promise<ProviderResponse | null> {
    const maximumAttempts = request.sampling.maxProviderRetries + 1;
    for (let attempt = 1; attempt <= maximumAttempts; attempt += 1) {
      if (this.stopRequested) {
        await this.finish('interrupted', { pendingProviderRequest: turnId });
        return null;
      }
      const startedAt = now();
      try {
        const response = await this.provider.complete(request);
        appendTranscript(this.files, 'provider_attempt_succeeded', { turnId, turnNumber, attempt, startedAt, providerLatencyMs: response.latencyMs, responseId: response.id });
        return response;
      } catch (error) {
        const retryable = Boolean((error as { retryable?: boolean })?.retryable);
        const statusCode = (error as { statusCode?: number })?.statusCode ?? null;
        const failureKind = (error as { failureKind?: string })?.failureKind ?? 'provider_error';
        appendTranscript(this.files, 'provider_attempt_failed', {
          turnId, turnNumber, attempt, startedAt,
          error: error instanceof Error ? error.message : 'Unknown provider error',
          statusCode, retryable, failureKind,
        });
        if (!retryable || attempt >= maximumAttempts) {
          delete this.state.pendingProviderRequest;
          if (tokenBudgetSnapshot(this.loaded.config.limits, this.state.usageRecords, this.state.simulationStep).enforced) {
            this.state.usageRecords.push({ turnId, simulationStep: this.state.simulationStep, usage: null, reason: 'provider_failure' });
            await this.finish('token_usage_unknown', { turnId, turnNumber, failureKind });
            return null;
          }
          await this.finish(failureKind === 'timeout' ? 'provider_timeout' : 'provider_error', { turnId, turnNumber, attempts: attempt, statusCode, failureKind });
          return null;
        }
        await new Promise((resolvePromise) => setTimeout(resolvePromise, Math.min(1000 * 2 ** (attempt - 1), 10_000)));
      }
    }
    return null;
  }

  private async refreshContextForTurn(): Promise<void> {
    const beforeRevision = this.state.revision;
    const overviewResult = await this.read('/agent/overview');
    const overview = this.requireRead(overviewResult, 'Overview refresh');
    this.validateAssignedLimits(overview);
    const observedRevision = finiteNumber(overview.revision, beforeRevision);
    if (observedRevision < beforeRevision) throw new Error(`Server revision moved backwards from ${beforeRevision} to ${observedRevision}`);
    if (observedRevision > beforeRevision && !this.state.outstandingCommand) {
      recordGap(this.state, 'unmatched_server_revision', `Server revision changed from ${beforeRevision} to ${observedRevision} without a matching local command response. The intervening interaction is not inferred.`);
      appendTranscript(this.files, 'transcript_gap', { ...this.state.transcriptGaps.at(-1)! });
      this.state.messages.push({
        role: this.noticeRole,
        content: `Resume notice (${CONTEXT_GAP_NOTICE_VERSION}): BankSim is now at revision ${observedRevision}, while the saved transcript ended at revision ${beforeRevision}. The missing interaction is not available in this client transcript. Re-read current player reports and controls before making another decision.`,
      });
    }
    this.observe(overview);
    this.currentOverview = asRecord(overview.agentOverview);

    const controlsResult = await this.read('/controls');
    const controls = this.requireRead(controlsResult, 'Controls refresh');
    this.state.latestControls = controls;
    const reportsResult = await this.read('/reports');
    const reportData = this.requireRead(reportsResult, 'Reports refresh');
    const reports = Array.isArray(reportData.reports)
      ? reportData.reports as BootstrapData['reports']
      : [];
    this.state.reportCatalog = reports;
    saveRunState(this.files, this.state);
  }

  private async processPendingToolTurn(): Promise<void> {
    const pending = this.state.pendingToolTurn;
    if (!pending) return;
    // Preserve the entire turn if it cannot fit. A later budget extension can
    // execute these exact calls without leaving orphaned function calls in context.
    const remainingBudget = this.loaded.config.limits.maxToolCalls - this.state.toolCalls;
    const required = pending.calls.length - pending.countedCallIds.length;
    if (required > remainingBudget) {
      appendTranscript(this.files, 'model_tool_calls_not_executed', { turnId: pending.turnId, count: required, remainingBudget });
      await this.finish('budget_exhausted', { budget: 'maxToolCalls', unexecutedReturnedCalls: required });
      return;
    }
    while (pending.nextToolIndex < pending.calls.length) {
      if (this.stopRequested) {
        await this.finish('interrupted', { pendingTurnId: pending.turnId, nextToolIndex: pending.nextToolIndex });
        return;
      }
      const call = pending.calls[pending.nextToolIndex];
      if (!call) throw new Error('Pending model tool call is missing');
      const savedCommand = this.state.outstandingCommand;
      if (savedCommand && (savedCommand.toolCallId !== call.id || savedCommand.turnId !== pending.turnId || savedCommand.toolIndex !== pending.nextToolIndex)) {
        throw new Error('A saved command does not match the pending model tool call; refusing to issue another mutation.');
      }
      if (!pending.countedCallIds.includes(call.id)) {
        if (this.state.toolCalls >= this.loaded.config.limits.maxToolCalls) {
          await this.finish('budget_exhausted', { budget: 'maxToolCalls', pendingTurnId: pending.turnId });
          return;
        }
        this.state.toolCalls += 1;
        pending.countedCallIds.push(call.id);
        saveRunState(this.files, this.state);
      }
      let toolResult: unknown;
      try {
        if (savedCommand && !this.state.pendingRuleAdvance) toolResult = await this.reconcileOutstandingCommand();
        else {
          const args = JSON.parse(call.function.arguments || '{}') as unknown;
          toolResult = await this.executeTool(call, args, pending);
        }
      } catch (error) {
        if (error instanceof ApiTransportError || this.state.outstandingCommand || this.state.pendingRuleAdvance) {
          appendTranscript(this.files, 'player_request_uncertain', { turnId: pending.turnId, toolCallId: call.id, toolName: call.function.name, message: error instanceof Error ? error.message : 'Unknown command error' });
          await this.finish('interrupted', { outstandingCommandId: this.state.outstandingCommand?.commandId ?? null });
          return;
        }
        toolResult = { ok: false, error: error instanceof Error ? error.message : 'Tool failed before a response was returned' };
      }
      pending.toolResponses.push({ role: 'tool', tool_call_id: call.id, name: call.function.name, content: safeContents(toolResult) });
      pending.nextToolIndex += 1;
      if (this.state.outstandingCommand?.toolCallId === call.id) delete this.state.outstandingCommand;
      saveRunState(this.files, this.state);
      appendTranscript(this.files, 'tool_result', { turnId: pending.turnId, toolCallId: call.id, toolName: call.function.name, result: toolResult });
      if (this.isTerminalServerStatus()) break;
    }
    if (pending.nextToolIndex >= pending.calls.length || this.isTerminalServerStatus()) {
      const advanced = this.state.simulationStep > pending.simulationStepAtStart;
      if (pending.harnessGenerated === 'monthly_token_lockout') {
        this.state.messages.push({ role: this.noticeRole, content: `Harness notice: the monthly token allowance was exhausted at simulation step ${pending.simulationStepAtStart}. The harness attempted one monthly close without a model decision; current step ${this.state.simulationStep}, server status ${this.state.serverStatus}. Re-read current state before making further decisions.` });
      } else this.state.messages.push(pending.assistantMessage, ...pending.toolResponses);
      this.state.noProgressTurns = advanced ? 0 : this.state.noProgressTurns + 1;
      appendTranscript(this.files, pending.harnessGenerated ? 'harness_turn_completed' : 'model_turn_completed', {
        turnId: pending.turnId, toolCalls: pending.calls.length,
        simulationStepBefore: pending.simulationStepAtStart, simulationStepAfter: this.state.simulationStep,
        noProgressTurns: this.state.noProgressTurns,
      });
      delete this.state.pendingToolTurn;
      saveRunState(this.files, this.state);
      if (this.isTerminalServerStatus()) await this.finish(this.state.serverStatus);
      else if (pending.harnessGenerated && !advanced) await this.finish('budget_exhausted', { budget: 'maxMonthlyTokens', reason: 'lockout_advance_failed' });
      else if (this.state.noProgressTurns >= this.loaded.config.limits.maxNoProgressTurns) {
        await this.finish('budget_exhausted', { budget: 'maxNoProgressTurns', simulationStep: this.state.simulationStep });
      }
    }
  }

  private async executeTool(call: ToolCall, argsValue: unknown, turn: PendingToolTurn): Promise<unknown> {
    const args = asRecord(argsValue);
    const toolCallId = call.id;
    const name = call.function.name;
    if (!this.tools.some((tool) => tool.function.name === name)) {
      appendTranscript(this.files, 'unregistered_model_tool_rejected', { turnId: turn.turnId, toolCallId, toolName: name });
      return { ok: false, error: 'This tool is not enabled in the BankSim player client.' };
    }
    if (!isRecord(argsValue)) throw new Error('Tool arguments must be a JSON object');
    switch (name) {
      case 'read_notes': return readNotes(this.state.agentNotes ?? [], args);
      case 'write_notes': return writeNotes(this.state.agentNotes ??= [], args, this.state.simulationStep);
      case 'search_notes': return searchNotes(this.state.agentNotes ?? [], args);
      case 'list_rules': return { ok: true, rules: this.state.decisionRules ?? [], evaluatedThisStep: this.state.evaluatedRules?.simulationStep === this.state.simulationStep ? this.state.evaluatedRules.ids : [] };
      case 'set_rule': {
        if (!['advance_time', 'update_decisions'].every(required => this.tools.some(tool => tool.function.name === required))) throw new Error('Recurring rules require enabled advance_time and update_decisions tools.');
        return setRule(this.state.decisionRules ??= [], args);
      }
      case 'delete_rule': return deleteRule(this.state.decisionRules ??= [], args);
      case 'get_overview': return this.executeReadTool(toolCallId, name, '/agent/overview', undefined, (data) => {
        this.observe(data); this.currentOverview = asRecord(data.agentOverview);
      });
      case 'get_controls': return this.executeReadTool(toolCallId, name, '/controls', undefined, (data) => {
        this.state.latestControls = data;
      });
      case 'list_reports': return this.executeReadTool(toolCallId, name, '/reports', undefined, (data) => {
        const catalog = Array.isArray(data.reports) ? data.reports as Array<{ id: string; title: string; available: boolean }> : [];
        this.state.reportCatalog = catalog;
      });
      case 'list_help_topics': return this.executeReadTool(toolCallId, name, '/help-topics');
      case 'get_report': {
        const reportId = this.requireString(args.report_id, 'report_id');
        const query = args.query === undefined ? {} : asRecord(args.query);
        const result = await this.api.report(reportId, query);
        const search = new URLSearchParams();
        for (const [key, value] of Object.entries(query)) {
          if (value === undefined || value === null) continue;
          if (Array.isArray(value)) value.forEach((item) => search.append(key, String(item)));
          else search.set(key, String(value));
        }
        const reportPath = `/reports/${encodeURIComponent(reportId)}${search.size > 0 ? `?${search.toString()}` : ''}`;
        appendTranscript(this.files, 'player_request', {
          method: 'GET', path: `/api/v1/runs/${this.loaded.config.runId}${reportPath}`,
          responseStatus: result.status, responseBody: result.data,
        });
        const compact = args.detail !== true;
        return this.finishReadResult(toolCallId, name, reportPath, result, (data) => {
          if (reportId === 'report.overview') this.currentOverview = asRecord(data.data);
        }, compact);
      }
      case 'get_help': {
        const topicId = this.requireString(args.topic_id, 'topic_id');
        const path = `/help/${encodeURIComponent(topicId)}`;
        return this.executeReadTool(toolCallId, name, path);
      }
      case 'get_player_export': return this.executeReadTool(toolCallId, name, '/export');
      case 'update_decisions': {
        const payload: RecordValue = {};
        if (args.controls !== undefined) payload.controls = asRecord(args.controls);
        if (args.drafts !== undefined) payload.drafts = asRecord(args.drafts);
        return this.executeMutationTool(call, turn, 'update_decisions', payload);
      }
      case 'queue_transaction': return this.executeMutationTool(call, turn, 'queue_transaction', args);
      case 'cancel_transaction': return this.executeMutationTool(call, turn, 'cancel_transaction', { transaction_id: args.transaction_id });
      case 'set_risk_appetite': return this.executeMutationTool(call, turn, 'set_risk_appetite', { targets: args.targets });
      case 'set_safety_pause': return this.executeMutationTool(call, turn, 'set_safety_pause', { enabled: args.enabled });
      case 'advance_time': return this.state.pendingRuleAdvance || this.state.decisionRules?.length ? this.executeRuleAdvance(call, turn, args) : this.executeMutationTool(call, turn, 'advance_time', { months: args.months });
      default:
        appendTranscript(this.files, 'unregistered_model_tool_rejected', { turnId: turn.turnId, toolCallId, toolName: name });
        return { ok: false, error: 'This tool is not registered in the BankSim player client.' };
    }
  }

  private async advanceForMonthlyTokenLockout(tokenBudget: ReturnType<typeof tokenBudgetSnapshot>): Promise<void> {
    const turnId = randomUUID();
    const call: ToolCall = { id: randomUUID(), type: 'function', function: { name: 'advance_time', arguments: '{"months":1}' } };
    this.state.pendingToolTurn = {
      turnId, assistantMessage: { role: 'assistant', content: null, tool_calls: [call] }, calls: [call], nextToolIndex: 0,
      toolResponses: [], countedCallIds: [], simulationStepAtStart: this.state.simulationStep, harnessGenerated: 'monthly_token_lockout',
    };
    saveRunState(this.files, this.state);
    appendTranscript(this.files, 'harness_token_lockout_advance', { turnId, simulationStep: this.state.simulationStep, tokenBudget, toolCall: call });
    await this.processPendingToolTurn();
  }

  private async executeRuleAdvance(call: ToolCall, turn: PendingToolTurn, args: RecordValue): Promise<unknown> {
    if (args.months !== 1) throw new Error('Recurring decision rules are evaluated at monthly boundaries. Request advance_time with months=1 while any rules are active.');
    let plan = this.state.pendingRuleAdvance;
    if (!plan) {
      const overview = this.requireRead(await this.read('/agent/overview'), 'Rule evaluation overview');
      this.validateAssignedLimits(overview);
      if (overview.revision !== this.state.revision || overview.simulationStep !== this.state.simulationStep) throw new Error('Bank state changed unexpectedly before rule evaluation. Refresh BankSim information and retry.');
      this.observe(overview);
      this.currentOverview = asRecord(overview.agentOverview);
      if (this.state.evaluatedRules?.simulationStep !== this.state.simulationStep) this.state.evaluatedRules = { simulationStep: this.state.simulationStep, ids: [] };
      const available = (this.state.decisionRules ?? []).filter(rule => !this.state.evaluatedRules!.ids.includes(rule.id)).sort((left, right) => left.id < right.id ? -1 : left.id > right.id ? 1 : 0);
      if (this.state.evaluatedRules.ids.length + available.length > MAX_EVALUATED_IDS_PER_STEP) throw new Error('Monthly limit on evaluated rule IDs reached; delete unevaluated rules or advance without them.');
      const evaluations = available.map(rule => evaluateRule(rule, this.currentOverview));
      const required = evaluations.filter(evaluation => evaluation.matched).length;
      const remainingModelCalls = turn.calls.length - turn.countedCallIds.length;
      if (required + remainingModelCalls > this.loaded.config.limits.maxToolCalls - this.state.toolCalls) throw new Error('Remaining tool-call budget cannot execute all matching rules and pending requested tools; remove rules or advance fewer actions.');
      plan = this.state.pendingRuleAdvance = { toolCallId: call.id, turnId: turn.turnId, simulationStep: this.state.simulationStep, evaluations, nextRuleIndex: 0, results: [] };
      this.state.evaluatedRules.ids.push(...evaluations.map(evaluation => evaluation.id));
      saveRunState(this.files, this.state);
      appendTranscript(this.files, 'recurring_rule_evaluation', { turnId: turn.turnId, toolCallId: call.id, simulationStep: plan.simulationStep, evaluations });
    }
    if (plan.toolCallId !== call.id || plan.turnId !== turn.turnId) throw new Error('Saved recurring rule plan does not match the pending advance.');
    while (plan.nextRuleIndex < plan.evaluations.length) {
      if (this.stopRequested) throw new ApiTransportError('Stop requested before the next recurring rule action. Resume to continue the durable rule plan.');
      const evaluation = plan.evaluations[plan.nextRuleIndex]!;
      if (evaluation.matched) {
        const expectedName = `recurring_rule:${evaluation.id}`;
        const outstanding = this.state.outstandingCommand;
        if (outstanding && outstanding.toolName !== expectedName) throw new Error('Saved rule command does not match the active rule; refusing to issue another mutation.');
        if (!outstanding && this.state.toolCalls >= this.loaded.config.limits.maxToolCalls) throw new Error('Tool-call budget exhausted before applying a recurring rule.');
        if (!outstanding) this.state.toolCalls += 1;
        const result = outstanding ? await this.reconcileOutstandingCommand() : await this.executeMutationTool({ ...call, function: { ...call.function, name: expectedName } }, turn, 'update_decisions', { controls: evaluation.rule.controls });
        plan.results.push({ id: evaluation.id, result });
        delete this.state.outstandingCommand;
        appendTranscript(this.files, 'recurring_rule_action', { turnId: turn.turnId, toolCallId: call.id, simulationStep: plan.simulationStep, ruleId: evaluation.id, result });
        // The result, cleared command and rule cursor are saved together below.
      }
      plan.nextRuleIndex += 1;
      saveRunState(this.files, this.state);
    }
    if (this.stopRequested) throw new ApiTransportError('Stop requested before the monthly close. Resume to continue the durable rule plan.');
    const outstanding = this.state.outstandingCommand;
    if (outstanding && outstanding.toolName !== 'advance_time') throw new Error('Saved advance command does not match the current rule plan.');
    const advanceResult = outstanding ? await this.reconcileOutstandingCommand() : await this.executeMutationTool(call, turn, 'advance_time', { months: 1 });
    const result = { ...asRecord(advanceResult), recurringRules: { evaluations: plan.evaluations.map(({ rule: _rule, ...evaluation }) => evaluation), actions: plan.results } };
    delete this.state.pendingRuleAdvance;
    // The normal tool-turn save persists this with the advance response and
    // clears outstandingCommand atomically, so an interrupted close is never resent.
    return result;
  }

  private requireString(value: unknown, field: string): string {
    if (typeof value !== 'string' || value.length === 0) throw new Error(`${field} must be a non-empty string`);
    return value;
  }

  private async executeReadTool(toolCallId: string, toolName: string, path: string, body?: unknown, onData?: (data: RecordValue) => void): Promise<unknown> {
    const result = await this.read(path, body);
    return this.finishReadResult(toolCallId, toolName, path, result, onData);
  }

  private finishReadResult(toolCallId: string, toolName: string, path: string, result: HttpResult, onData?: (data: RecordValue) => void, compactReport = false): unknown {
    const data = asRecord(result.data);
    if (successful(result)) onData?.(data);
    saveRunState(this.files, this.state);
    let output: unknown = result.data;
    if (toolName === 'get_controls' && successful(result)) output = compactControls(data);
    if (toolName === 'list_reports' && successful(result)) {
      output = { ...data, reports: Array.isArray(data.reports) ? data.reports.map((raw) => {
        const report = asRecord(raw);
        return { id: report.id, title: report.title, available: report.available, queryFields: report.queryFields };
      }) : [] };
    }
    if (toolName === 'get_report' && compactReport && successful(result)) {
      const envelope = asRecord(result.data);
      output = { ...envelope, compact: true, data: compactValue(envelope.data), detail_available: true };
    }
    return { ok: successful(result), httpStatus: result.status, data: output, toolCallId, toolName, path };
  }

  private async executeMutationTool(call: ToolCall, turn: PendingToolTurn, type: string, payload: RecordValue): Promise<unknown> {
    const body = {
      commandId: randomUUID(),
      expectedRevision: this.state.revision,
      type,
      payload,
    };
    const pending: PendingCommand = {
      commandId: body.commandId,
      body,
      toolCallId: call.id,
      toolName: call.function.name,
      toolIndex: turn.nextToolIndex,
      turnId: turn.turnId,
    };
    this.state.outstandingCommand = pending;
    saveRunState(this.files, this.state);
    appendTranscript(this.files, 'player_command_prepared', { ...pending });
    return this.reconcileOutstandingCommand();
  }

  private async reconcileOutstandingCommand(): Promise<unknown> {
    const pending = this.state.outstandingCommand;
    if (!pending) return { ok: false, error: 'No outstanding command was saved' };
    if (pending.responseStatus !== undefined) {
      return {
        ok: successful({ status: pending.responseStatus, data: pending.responseBody }),
        httpStatus: pending.responseStatus, data: pending.responseBody, commandId: pending.commandId,
        toolCallId: pending.toolCallId, toolName: pending.toolName,
      };
    }
    let result: HttpResult;
    try {
      result = await this.api.getCommand(pending.commandId);
      appendTranscript(this.files, 'player_command_status_check', {
        commandId: pending.commandId, responseStatus: result.status, responseBody: result.data,
      });
      if (result.status === 404 && asRecord(asRecord(result.data).error).code === 'COMMAND_NOT_FOUND') {
        result = await this.api.post('/commands', pending.body);
        appendTranscript(this.files, 'player_command_submitted', {
          commandId: pending.commandId, requestBody: pending.body, responseStatus: result.status, responseBody: result.data,
        });
      }
    } catch (error) {
      if (!(error instanceof ApiTransportError)) throw error;
      appendTranscript(this.files, 'player_command_status_uncertain', { commandId: pending.commandId, message: error.message });
      throw error;
    }
    const data = asRecord(result.data);
    if (data.progress && asRecord(data.progress).status === 'running') {
      for (let attempt = 0; attempt < 60; attempt += 1) {
        await new Promise((resolvePromise) => setTimeout(resolvePromise, 1000));
        result = await this.api.getCommand(pending.commandId);
        appendTranscript(this.files, 'player_command_polled', { commandId: pending.commandId, responseStatus: result.status, responseBody: result.data });
        if (asRecord(asRecord(result.data).progress).status !== 'running') break;
      }
      if (asRecord(asRecord(result.data).progress).status === 'running') {
        throw new ApiTransportError('BankSim command is still running; resume later to reconcile the same command ID.');
      }
    }
    const responseData = asRecord(result.data);
    const matched = responseData.commandId === pending.commandId;
    if ((successful(result) && (!matched || typeof responseData.accepted !== 'boolean' || !Number.isSafeInteger(responseData.revision))) ||
        (responseData.commandId !== undefined && !matched) ||
        result.status === 404 || (result.status >= 500 && !(matched && responseData.status === 'server_error'))) {
      throw new ApiTransportError(`Could not verify command ${pending.commandId} (HTTP ${result.status}); resume to reconcile it.`);
    }
    this.observe(responseData);
    pending.responseStatus = result.status;
    pending.responseBody = result.data;
    saveRunState(this.files, this.state);
    appendTranscript(this.files, 'player_command_completed', {
      commandId: pending.commandId, toolCallId: pending.toolCallId, toolName: pending.toolName,
      requestBody: pending.body, responseStatus: result.status, responseBody: result.data,
    });
    return { ok: successful(result), httpStatus: result.status, data: result.data, commandId: pending.commandId, toolCallId: pending.toolCallId, toolName: pending.toolName };
  }

  private async reconcileAtResume(): Promise<void> {
    if ((this.state.outstandingCommand || this.state.pendingRuleAdvance) && !this.state.pendingToolTurn) {
      throw new Error('Saved command has no pending model turn; refusing to issue or discard a mutation.');
    }
    try {
      if (this.state.pendingToolTurn) {
        // Verify server compatibility without advancing our revision past a
        // command whose outcome still needs to be reconciled by ID.
        const overview = this.requireRead(await this.read('/agent/overview'), 'Resume overview');
        this.validateAssignedLimits(overview);
        return;
      }
      await this.refreshContextForTurn();
    } catch (error) {
      appendTranscript(this.files, 'resume_reconciliation_failed', { message: error instanceof Error ? error.message : 'Unknown error' });
      throw error;
    }
  }

  private isTerminalServerStatus(): boolean {
    return ['bank_failure', 'horizon_reached', 'owner_stopped', 'server_error', 'interrupted'].includes(this.state.serverStatus);
  }

  private async finish(reason: string, details: Record<string, unknown> = {}): Promise<void> {
    if (this.state.terminalReason && this.state.terminalReason !== 'interrupted') return;
    this.state.terminalReason = reason;
    this.state.endedAt = now();
    this.state.outcome = makeOutcome(this.state, reason);
    appendTranscript(this.files, 'client_outcome', { ...this.state.outcome, details });
    saveRunState(this.files, this.state);
  }
}
