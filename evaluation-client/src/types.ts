export type JsonObject = Record<string, unknown>;

export interface ToolCall {
  id: string;
  type: 'function';
  function: { name: string; arguments: string };
}

export interface ChatMessage {
  role: 'system' | 'user' | 'assistant' | 'tool';
  content: string | null;
  name?: string;
  tool_call_id?: string;
  tool_calls?: ToolCall[];
  refusal?: string | null;
  [key: string]: unknown;
}

export interface FunctionToolDefinition {
  type: 'function';
  function: {
    name: string;
    description: string;
    parameters: JsonObject;
  };
}

export interface SamplingSettings {
  temperature?: number;
  topP?: number;
  seed?: number;
  reasoningEffort?: 'none' | 'minimal' | 'low' | 'medium' | 'high' | 'xhigh' | 'max';
  requestTimeoutMs: number;
  maxProviderRetries: number;
  /** Per-request output ceiling; does not include provider-metered input tokens. */
  maxOutputTokens?: number;
}

export interface ProviderRequest {
  model: string;
  messages: ChatMessage[];
  tools: FunctionToolDefinition[];
  sampling: SamplingSettings;
}

export interface ProviderAdapterInfo {
  name: string;
  api: string;
  adapter: string;
  adapterVersion: string;
}

export interface EvaluationProvenance {
  provider: ProviderAdapterInfo;
  model: string;
  reasoningEffort: SamplingSettings['reasoningEffort'] | null;
  contextManagementPolicy: string;
  runBudget: RunLimits;
  tokenBudget: { enforced: boolean; maxInputTokens: number | null; maxOutputTokens: number | null; maxTotalTokens: number | null; maxMonthlyTokens?: number | null };
}

export interface ProviderResponse {
  id: string;
  requestedModel: string;
  returnedModel: string | null;
  message: ChatMessage;
  finishReason: string | null;
  usage: JsonObject | null;
  systemFingerprint: string | null;
  serviceTier: string | null;
  rawResponse: JsonObject;
  requestPayload?: JsonObject;
  latencyMs: number;
}

export interface ModelProvider {
  readonly info: ProviderAdapterInfo;
  complete(request: ProviderRequest): Promise<ProviderResponse>;
}

export interface RunLimits {
  maxModelTurns: number;
  maxToolCalls: number;
  maxNoProgressTurns: number;
  /** Provider-reported input + output across all calls, including cached input and reasoning output. */
  maxTotalTokens?: number;
  /** Provider-reported input + output in one simulated month. */
  maxMonthlyTokens?: number;
}

export interface ProviderConfig {
  adapter: 'openai-compatible' | 'openai-responses' | 'anthropic-messages' | 'mock';
  providerName?: string;
  baseUrl?: string;
  apiKeyEnv?: string;
  model: string;
  temperature?: number;
  topP?: number;
  seed?: number;
  reasoningEffort?: SamplingSettings['reasoningEffort'];
  requestTimeoutMs: number;
  maxProviderRetries: number;
}

export interface ToolDefinitionOverride {
  enabled?: boolean;
  description?: string;
  parameters?: JsonObject;
}
export type ToolDefinitionOverrides = Record<string, ToolDefinitionOverride>;

export interface ClientConfig {
  serverUrl: string;
  runId: string;
  playerTokenEnv: string;
  provider: ProviderConfig;
  promptFile: string;
  systemInstruction?: string;
  openingBriefingTemplate?: string;
  toolDefinitionOverrides?: ToolDefinitionOverrides;
  enableNotes?: boolean;
  enableRules?: boolean;
  limits: RunLimits;
  outputDirectory: string;
}

export interface LoadedConfig {
  config: ClientConfig;
  configPath: string;
  promptPath: string;
  outputPath: string;
  playerToken: string;
  modelApiKey?: string;
  promptText: string;
  promptBytesBase64: string;
  promptSha256: string;
}

export interface ApiEnvelope<T = unknown> {
  requestId?: string;
  data?: T;
  error?: { code?: string; message?: string; issues?: unknown[] };
  [key: string]: unknown;
}

export interface ClientOutcome {
  terminalReason: string;
  serverStatus: string;
  simulationStep: number;
  revision: number;
  modelTurns: number;
  toolCalls: number;
  transcriptGaps: Array<{ code: string; detail: string; at: string }>;
  startedAt: string;
  endedAt: string;
}
