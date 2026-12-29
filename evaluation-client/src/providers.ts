import { randomUUID } from 'node:crypto';
import { ANTHROPIC_BASE_URL, anthropicEndpoint, anthropicRequestSettings, validateAnthropicSettings } from './anthropic-settings.js';
import type { ChatMessage, ModelProvider, ProviderAdapterInfo, ProviderRequest, ProviderResponse, ToolCall } from './types.js';

export class ProviderError extends Error {
  constructor(
    message: string,
    readonly statusCode?: number,
    readonly retryable = false,
    readonly failureKind: 'timeout' | 'transport' | 'http' | 'invalid_response' = 'http',
  ) {
    super(message);
    this.name = 'ProviderError';
  }
}

const providerEndpoint = (baseUrl: string): string => {
  const url = new URL(baseUrl);
  const path = url.pathname.replace(/\/+$/, '');
  url.pathname = path.endsWith('/chat/completions') ? path : `${path}/chat/completions`;
  return url.toString();
};

const responsesEndpoint = (baseUrl: string): string => {
  const url = new URL(baseUrl);
  const path = url.pathname.replace(/\/+$/, '');
  url.pathname = path.endsWith('/responses') ? path : `${path}/responses`;
  return url.toString();
};

const responseInput = (messages: ChatMessage[]): Array<Record<string, unknown>> => messages.flatMap((message) => {
  if (message.role === 'tool') {
    if (!message.tool_call_id) throw new ProviderError('Tool result is missing its function call ID', undefined, false, 'invalid_response');
    return [{ type: 'function_call_output', call_id: message.tool_call_id, output: message.content ?? '' }];
  }
  const preservedOutput = message.responsesOutputItems;
  if (message.role === 'assistant' && Array.isArray(preservedOutput)) {
    return preservedOutput.filter((item): item is Record<string, unknown> => Boolean(item && typeof item === 'object' && !Array.isArray(item)));
  }
  const items: Array<Record<string, unknown>> = [];
  if (message.content !== null && message.content !== undefined) items.push({ role: message.role, content: message.content });
  for (const call of message.tool_calls ?? []) {
    items.push({ type: 'function_call', call_id: call.id, name: call.function.name, arguments: call.function.arguments });
  }
  return items;
});

const isRecord = (value: unknown): value is Record<string, unknown> =>
  Boolean(value && typeof value === 'object' && !Array.isArray(value));

const providerErrorDetail = (body: unknown, apiKey: string | undefined): string => {
  if (!isRecord(body) || !isRecord(body.error)) return '';
  const redact = (value: unknown): string => {
    if (typeof value !== 'string') return '';
    const text = apiKey ? value.replaceAll(apiKey, '[redacted]') : value;
    return text.replace(/Bearer\s+\S+/gi, '[redacted]').replace(/sk-[A-Za-z0-9_-]{12,}/g, '[redacted]');
  };
  const code = redact(body.error.code).replace(/[^A-Za-z0-9_.-]/g, '').slice(0, 80);
  const detail = redact(body.error.message).slice(0, 500);
  return (code ? ` (${code})` : '') + (detail ? `: ${detail}` : '');
};

const requestModel = async (
  endpoint: string, apiKey: string | undefined, payload: unknown, timeoutMs: number,
  authHeaders?: Record<string, string>,
) => {
  const signal = AbortSignal.timeout(timeoutMs);
  let response: Response | undefined;
  let body: unknown;
  try {
    response = await fetch(endpoint, {
      method: 'POST', redirect: 'error', signal,
      headers: {
        accept: 'application/json', 'content-type': 'application/json',
        ...(authHeaders ?? (apiKey ? { authorization: `Bearer ${apiKey}` } : {})),
      },
      body: JSON.stringify(payload),
    });
    try {
      body = await response.json();
    } catch (error) {
      // An HTTP failure can have a non-JSON response. Preserve its status for retry policy.
      if (response.ok || signal.aborted) throw error;
    }
  } catch (error) {
    const timedOut = signal.aborted || (error instanceof Error && error.name === 'TimeoutError');
    if (timedOut) throw new ProviderError('Model provider request timed out', undefined, true, 'timeout');
    if (error instanceof SyntaxError) throw new ProviderError('Model provider returned an invalid JSON response', response?.status, false, 'invalid_response');
    throw new ProviderError('Model provider request failed before a complete response was received', undefined, true, 'transport');
  }
  const status = response.status;
  if (!response.ok) {
    const retryable = status === 408 || status === 409 || status === 429 || status >= 500;
    throw new ProviderError(`Model provider returned HTTP ${status}${providerErrorDetail(body, apiKey)}`, status, retryable, status === 408 ? 'timeout' : 'http');
  }
  if (!isRecord(body) || body.error != null) {
    throw new ProviderError(`Model provider returned an invalid response${providerErrorDetail(body, apiKey)}`, status, false, 'invalid_response');
  }
  return { raw: body, response };
};

const validateTurn = (calls: ToolCall[], content: unknown, refusal: unknown, status: number): void => {
  if (typeof refusal === 'string' && refusal.trim()) throw new ProviderError('Model declined the request', status, false, 'invalid_response');
  if (!calls.length && (typeof content !== 'string' || !content.trim())) {
    throw new ProviderError('Model returned neither text nor a tool call', status, false, 'invalid_response');
  }
  const ids = new Set<string>();
  for (const call of calls) {
    if (!call.id.trim() || !call.function.name.trim() || ids.has(call.id)) {
      throw new ProviderError('Model returned an empty tool name or a missing or repeated tool call ID', status, false, 'invalid_response');
    }
    ids.add(call.id);
  }
};

/**
 * A capped output can end before function arguments are complete. Keep the
 * metering response, but never execute any partial function calls or treat the
 * truncation as the model voluntarily finishing the evaluation.
 */
const cappedOutputResponse = (
  raw: Record<string, unknown>, request: ProviderRequest, started: number,
): ProviderResponse => ({
  id: typeof raw.id === 'string' ? raw.id : randomUUID(),
  requestedModel: request.model,
  returnedModel: typeof raw.model === 'string' ? raw.model : null,
  message: { role: 'assistant', content: '[Provider output reached the token ceiling; incomplete output was discarded.]' },
  finishReason: 'token_budget_truncated',
  usage: isRecord(raw.usage) ? raw.usage : null,
  systemFingerprint: typeof raw.system_fingerprint === 'string' ? raw.system_fingerprint : null,
  serviceTier: typeof raw.service_tier === 'string' ? raw.service_tier : null,
  rawResponse: raw,
  latencyMs: Math.max(0, performance.now() - started),
});

export class OpenAICompatibleProvider implements ModelProvider {
  readonly info: ProviderAdapterInfo;
  private readonly endpoint: string;

  constructor(baseUrl: string, private readonly apiKey: string | undefined, providerName?: string) {
    this.endpoint = providerEndpoint(baseUrl);
    this.info = {
      name: providerName?.trim() || new URL(baseUrl).hostname,
      api: 'chat-completions-compatible',
      adapter: 'openai-compatible',
      adapterVersion: '1.0.0',
    };
  }

  async complete(request: ProviderRequest): Promise<ProviderResponse> {
    const payload = {
      model: request.model,
      messages: request.messages,
      tools: request.tools,
      tool_choice: 'auto',
      ...(request.sampling.maxOutputTokens !== undefined ? { max_completion_tokens: request.sampling.maxOutputTokens } : {}),
      ...(request.sampling.temperature !== undefined ? { temperature: request.sampling.temperature } : {}),
      ...(request.sampling.topP !== undefined ? { top_p: request.sampling.topP } : {}),
      ...(request.sampling.seed !== undefined ? { seed: request.sampling.seed } : {}),
      ...(request.sampling.reasoningEffort !== undefined ? { reasoning_effort: request.sampling.reasoningEffort } : {}),
    };
    const started = performance.now();
    const { raw, response } = await requestModel(this.endpoint, this.apiKey, payload, request.sampling.requestTimeoutMs);
    const choices = raw.choices;
    const choice = Array.isArray(choices) ? choices[0] as Record<string, unknown> | undefined : undefined;
    if (choice?.finish_reason === 'length' && request.sampling.maxOutputTokens !== undefined) {
      return cappedOutputResponse(raw, request, started);
    }
    if (choice?.finish_reason === 'length' || choice?.finish_reason === 'content_filter') {
      throw new ProviderError(`Chat response was cut short (${choice.finish_reason})`, response.status, false, 'invalid_response');
    }
    const message = choice?.message;
    if (!message || typeof message !== 'object' || Array.isArray(message)) throw new ProviderError('Model provider response did not include a chat message', response.status, false, 'invalid_response');
    const normalizedMessage = message as Record<string, unknown>;
    if (normalizedMessage.role !== undefined && normalizedMessage.role !== 'assistant') {
      throw new ProviderError('Expected a message from the assistant', response.status, false, 'invalid_response');
    }
    const toolCalls = normalizedMessage.tool_calls;
    if (toolCalls != null && !Array.isArray(toolCalls)) throw new ProviderError('Model provider returned malformed tool calls', response.status, false, 'invalid_response');
    const returnedToolCalls: ToolCall[] = (Array.isArray(toolCalls) ? toolCalls : []).map((rawCall) => {
      if (!isRecord(rawCall) || (rawCall.type !== undefined && rawCall.type !== 'function')) {
        throw new ProviderError('Model provider returned a malformed function call', response.status, false, 'invalid_response');
      }
      const call = rawCall;
      const fn = call.function as Record<string, unknown> | undefined;
      if (typeof call.id !== 'string' || typeof fn?.name !== 'string' || typeof fn.arguments !== 'string') {
        throw new ProviderError('Model provider returned a malformed function call', response.status, false, 'invalid_response');
      }
      return { id: call.id, type: 'function', function: { name: fn.name, arguments: fn.arguments } };
    });
    if (choice?.finish_reason === 'tool_calls' && !returnedToolCalls.length) {
      throw new ProviderError('Chat response is missing its tool calls', response.status, false, 'invalid_response');
    }
    const content = normalizedMessage.content;
    validateTurn(returnedToolCalls, content, normalizedMessage.refusal, response.status);
    const normalized = {
      role: 'assistant' as const,
      content: typeof content === 'string' ? content : null,
      ...(returnedToolCalls.length > 0 ? { tool_calls: returnedToolCalls } : {}),
      ...(typeof normalizedMessage.refusal === 'string' || normalizedMessage.refusal === null ? { refusal: normalizedMessage.refusal } : {}),
    };
    const usage = raw.usage && typeof raw.usage === 'object' && !Array.isArray(raw.usage) ? raw.usage as Record<string, unknown> : null;
    return {
      id: typeof raw.id === 'string' ? raw.id : randomUUID(),
      requestedModel: request.model,
      returnedModel: typeof raw.model === 'string' ? raw.model : null,
      message: normalized,
      finishReason: typeof choice?.finish_reason === 'string' ? choice.finish_reason : null,
      usage,
      systemFingerprint: typeof raw.system_fingerprint === 'string' ? raw.system_fingerprint : null,
      serviceTier: typeof raw.service_tier === 'string' ? raw.service_tier : null,
      rawResponse: raw,
      latencyMs: Math.max(0, performance.now() - started),
    };
  }
}

/** Calls OpenAI's Responses API while leaving function execution and the game loop in this client. */
export class OpenAIResponsesProvider implements ModelProvider {
  readonly info: ProviderAdapterInfo;
  private readonly endpoint: string;

  constructor(baseUrl: string, private readonly apiKey: string | undefined, providerName = 'OpenAI') {
    this.endpoint = responsesEndpoint(baseUrl);
    this.info = {
      name: providerName,
      api: 'responses',
      adapter: 'openai-responses',
      adapterVersion: '1.0.0',
    };
  }

  async complete(request: ProviderRequest): Promise<ProviderResponse> {
    if (request.sampling.seed !== undefined) {
      throw new ProviderError('The Responses API adapter does not support a seed; remove the seed setting or use Chat Completions', undefined, false, 'invalid_response');
    }
    const tools = request.tools.map(({ function: fn }) => ({
      // Responses otherwise normalizes optional fields into required ones, breaking partial edits.
      type: 'function', name: fn.name, description: fn.description, parameters: fn.parameters, strict: false,
    }));
    const payload = {
      model: request.model,
      input: responseInput(request.messages),
      tools,
      tool_choice: 'auto',
      parallel_tool_calls: false,
      store: false,
      include: ['reasoning.encrypted_content'],
      ...(request.sampling.maxOutputTokens !== undefined ? { max_output_tokens: request.sampling.maxOutputTokens } : {}),
      ...(request.sampling.reasoningEffort !== undefined ? { reasoning: { effort: request.sampling.reasoningEffort } } : {}),
      ...(request.sampling.temperature !== undefined ? { temperature: request.sampling.temperature } : {}),
      ...(request.sampling.topP !== undefined ? { top_p: request.sampling.topP } : {}),
    };
    const started = performance.now();
    const { raw, response } = await requestModel(this.endpoint, this.apiKey, payload, request.sampling.requestTimeoutMs);
    if (request.sampling.maxOutputTokens !== undefined && raw.status === 'incomplete' &&
        isRecord(raw.incomplete_details) && raw.incomplete_details.reason === 'max_output_tokens') {
      return cappedOutputResponse(raw, request, started);
    }
    if (raw.status !== 'completed') {
      throw new ProviderError('Responses API did not return a completed response', response.status, false, 'invalid_response');
    }
    if (!Array.isArray(raw.output)) throw new ProviderError('Responses API response did not include output items', response.status, false, 'invalid_response');

    let text = '';
    let refusal: string | null = null;
    const returnedToolCalls: ToolCall[] = [];
    for (const rawItem of raw.output) {
      if (!isRecord(rawItem) || (rawItem.status !== undefined && rawItem.status !== 'completed')) {
        throw new ProviderError('Responses API returned a malformed or incomplete output item', response.status, false, 'invalid_response');
      }
      const item = rawItem;
      if (item.type === 'function_call') {
        if (typeof item.name !== 'string' || typeof item.arguments !== 'string' || typeof item.call_id !== 'string') {
          throw new ProviderError('Responses API returned a malformed function call', response.status, false, 'invalid_response');
        }
        returnedToolCalls.push({ id: item.call_id, type: 'function', function: { name: item.name, arguments: item.arguments } });
      } else if (item.type === 'message' && Array.isArray(item.content)) {
        for (const rawPart of item.content) {
          if (!rawPart || typeof rawPart !== 'object' || Array.isArray(rawPart)) continue;
          const part = rawPart as Record<string, unknown>;
          if (part.type === 'output_text' && typeof part.text === 'string') text += part.text;
          else if (part.type === 'refusal' && typeof part.refusal === 'string') refusal = part.refusal;
        }
      }
    }
    validateTurn(returnedToolCalls, text, refusal, response.status);
    const usage = raw.usage && typeof raw.usage === 'object' && !Array.isArray(raw.usage) ? raw.usage as Record<string, unknown> : null;
    return {
      id: typeof raw.id === 'string' ? raw.id : randomUUID(),
      requestedModel: request.model,
      returnedModel: typeof raw.model === 'string' ? raw.model : null,
      message: {
        role: 'assistant', content: text || null,
        ...(returnedToolCalls.length ? { tool_calls: returnedToolCalls, responsesOutputItems: raw.output } : {}),
        ...(refusal !== null ? { refusal } : {}),
      },
      finishReason: typeof raw.status === 'string' ? raw.status : null,
      usage,
      systemFingerprint: null,
      serviceTier: typeof raw.service_tier === 'string' ? raw.service_tier : null,
      rawResponse: raw,
      latencyMs: Math.max(0, performance.now() - started),
    };
  }
}

/** Rebuild native messages without changing assistant blocks. Signed thinking
 * and redacted data must survive both tool round trips and process restarts. */
const anthropicInput = (history: ChatMessage[]) => {
  type Block = Record<string, unknown>;
  const messages: Array<{ role: 'assistant' | 'user'; content: string | Block[] }> = [];
  const system: string[] = [];
  const pendingCalls = new Set<string>();
  let results: Block[] = [];
  const invalid = (detail: string) => new ProviderError(detail, undefined, false, 'invalid_response');
  for (const message of history) {
    if (message.role === 'tool') {
      if (!message.tool_call_id || !pendingCalls.delete(message.tool_call_id)) {
        throw invalid('Claude tool result has no matching tool call');
      }
      const content = message.content ?? '';
      let failed = false;
      try {
        const result: unknown = JSON.parse(content);
        failed = isRecord(result) && result.ok === false;
      } catch { /* Some status messages are plain text. */ }
      results.push({ type: 'tool_result', tool_use_id: message.tool_call_id, content, ...(failed ? { is_error: true } : {}) });
      if (!pendingCalls.size) {
        messages.push({ role: 'user', content: results });
        results = [];
      }
      continue;
    }
    if (pendingCalls.size) throw invalid('Claude tool calls require all results in the following user message');
    if (message.role === 'assistant') {
      let content: Block[];
      if (Array.isArray(message.anthropicContent)) {
        content = message.anthropicContent;
      } else {
        content = message.content ? [{ type: 'text', text: message.content }] : [];
        for (const call of message.tool_calls ?? []) {
          let input: unknown;
          try { input = JSON.parse(call.function.arguments); }
          catch { throw invalid('Invalid saved Claude tool arguments'); }
          if (!isRecord(input)) throw invalid('Claude tool arguments must be an object');
          content.push({ type: 'tool_use', id: call.id, name: call.function.name, input });
        }
      }
      for (const block of content) {
        if (block.type !== 'tool_use') continue;
        if (typeof block.id !== 'string' || !block.id.trim() || pendingCalls.has(block.id)) throw invalid('Invalid saved Claude tool call ID');
        pendingCalls.add(block.id);
      }
      messages.push({ role: 'assistant', content });
    } else if (message.role === 'system' && !messages.length) {
      if (message.content?.trim()) system.push(message.content);
    } else {
      // Keep later harness notices in sequence. Changing the initial system
      // instructions would invalidate thinking signatures on subsequent requests.
      if (message.content?.trim()) messages.push({ role: 'user', content: message.content });
    }
  }
  if (pendingCalls.size) throw invalid('Claude tool calls are missing results');
  return { ...(system.length ? { system: system.join('\n\n') } : {}), messages };
};

export class AnthropicMessagesProvider implements ModelProvider {
  readonly info: ProviderAdapterInfo;
  private readonly endpoint: string;

  constructor(baseUrl: string, private readonly apiKey: string | undefined, providerName?: string) {
    this.endpoint = anthropicEndpoint(baseUrl);
    this.info = {
      name: providerName?.trim() || 'Anthropic', api: 'messages',
      adapter: 'anthropic-messages', adapterVersion: '1.0.0',
    };
  }

  async complete(request: ProviderRequest): Promise<ProviderResponse> {
    if (!this.apiKey?.trim()) throw new ProviderError('Anthropic Messages requires an API key');
    const { sampling, model } = request;
    validateAnthropicSettings({ ...sampling, model });
    const tools = request.tools.map(({ function: fn }) => ({
      name: fn.name, description: fn.description, input_schema: fn.parameters,
    }));
    const payload = {
      model, ...anthropicRequestSettings(model, sampling.reasoningEffort, sampling.maxOutputTokens),
      ...anthropicInput(request.messages),
      ...(tools.length ? { tools, tool_choice: { type: 'auto' } } : {}),
    };
    const started = performance.now();
    const { raw, response } = await requestModel(this.endpoint, this.apiKey, payload, sampling.requestTimeoutMs, {
      'x-api-key': this.apiKey, 'anthropic-version': '2023-06-01',
    });
    const invalid = (detail: string) => new ProviderError(detail, response.status, false, 'invalid_response');
    if (raw.type !== 'message' || raw.role !== 'assistant' || !Array.isArray(raw.content)) {
      throw invalid('Anthropic did not return an assistant message');
    }
    if (raw.stop_reason === 'max_tokens') {
      return { ...cappedOutputResponse(raw, request, started), requestPayload: payload };
    }
    if (raw.stop_reason === 'refusal') throw invalid('Model declined the request');
    if (raw.stop_reason !== 'tool_use' && raw.stop_reason !== 'end_turn' && raw.stop_reason !== 'stop_sequence') {
      throw invalid('Anthropic returned an incomplete or unsupported turn');
    }
    const calls: ToolCall[] = [];
    const text: string[] = [];
    for (const block of raw.content) {
      if (!isRecord(block)) throw invalid('Malformed Anthropic content block');
      if (block.type === 'text' && typeof block.text === 'string') {
        text.push(block.text);
      } else if (block.type === 'tool_use') {
        if (typeof block.id !== 'string' || typeof block.name !== 'string' || !isRecord(block.input)) {
          throw invalid('Malformed Anthropic tool call');
        }
        calls.push({ type: 'function', id: block.id, function: { name: block.name, arguments: JSON.stringify(block.input) } });
      } else if (block.type !== 'thinking' && block.type !== 'redacted_thinking') {
        throw invalid('Unsupported Anthropic content block');
      }
    }
    if ((raw.stop_reason === 'tool_use') !== Boolean(calls.length)) throw invalid('Anthropic stop reason does not match tool calls');
    const content = text.join('\n');
    validateTurn(calls, content, null, response.status);
    const usage = isRecord(raw.usage) ? raw.usage : null;
    return {
      id: typeof raw.id === 'string' ? raw.id : randomUUID(),
      requestedModel: model, returnedModel: typeof raw.model === 'string' ? raw.model : null,
      message: {
        role: 'assistant', content: content || null, anthropicContent: raw.content,
        ...(calls.length ? { tool_calls: calls } : {}),
      },
      finishReason: raw.stop_reason, usage, systemFingerprint: null,
      serviceTier: typeof usage?.service_tier === 'string' ? usage.service_tier : null,
      rawResponse: raw, requestPayload: payload, latencyMs: Math.max(0, performance.now() - started),
    };
  }
}

export class DeterministicMockProvider implements ModelProvider {
  readonly info: ProviderAdapterInfo = {
    name: 'BankSim deterministic mock',
    api: 'deterministic-script',
    adapter: 'mock',
    adapterVersion: '1.0.0',
  };

  async complete(request: ProviderRequest): Promise<ProviderResponse> {
    // Resume from the persisted transcript even when a fresh process creates this provider.
    const index = request.messages.filter((message) => message.role === 'assistant').length;
    const assistant = index === 0
      ? {
          role: 'assistant' as const,
          content: 'I will inspect the opening position and available controls first.',
          tool_calls: [
            { id: 'mock-overview-1', type: 'function' as const, function: { name: 'get_overview', arguments: '{}' } },
            { id: 'mock-controls-1', type: 'function' as const, function: { name: 'get_controls', arguments: '{}' } },
          ],
        }
      : index === 1
        ? {
            role: 'assistant' as const,
            content: 'I will make one modest policy adjustment, edit and submit a gilt ticket, then advance one month.',
            tool_calls: [
              { id: 'mock-policy-1', type: 'function' as const, function: { name: 'update_decisions', arguments: JSON.stringify({ controls: { 'policy.deposit.corporate_rate': 0.025 }, drafts: { gilt: { direction: 'buy', amountGbp: 1_000_000, tenorMonths: 60 } } }) } },
              { id: 'mock-gilt-1', type: 'function' as const, function: { name: 'queue_transaction', arguments: JSON.stringify({ kind: 'giltTrade' }) } },
              { id: 'mock-advance-1', type: 'function' as const, function: { name: 'advance_time', arguments: JSON.stringify({ months: 1 }) } },
            ],
          }
        : { role: 'assistant' as const, content: 'The deterministic mock plan is complete.', tool_calls: [] };
    const toolCalls = assistant.tool_calls ?? [];
    return {
      id: `mock-completion-${index + 1}`,
      requestedModel: request.model,
      returnedModel: request.model,
      message: assistant,
      finishReason: toolCalls.length > 0 ? 'tool_calls' : 'stop',
      usage: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0, provider: 'deterministic-mock' },
      systemFingerprint: 'mock-v1',
      serviceTier: null,
      rawResponse: {
        id: `mock-completion-${index + 1}`,
        object: 'chat.completion',
        model: request.model,
        choices: [{ index: 0, message: assistant, finish_reason: toolCalls.length > 0 ? 'tool_calls' : 'stop' }],
        usage: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 },
      },
      latencyMs: 0,
    };
  }
}

export const createProvider = (args: { adapter: 'openai-compatible' | 'openai-responses' | 'anthropic-messages' | 'mock'; baseUrl?: string; apiKey?: string; providerName?: string }): ModelProvider => {
  if (args.adapter === 'mock') return new DeterministicMockProvider();
  if (args.adapter === 'anthropic-messages') return new AnthropicMessagesProvider(args.baseUrl ?? ANTHROPIC_BASE_URL, args.apiKey, args.providerName);
  const baseUrl = args.baseUrl ?? (() => { throw new Error('OpenAI provider requires baseUrl'); })();
  return args.adapter === 'openai-responses'
    ? new OpenAIResponsesProvider(baseUrl, args.apiKey, args.providerName)
    : new OpenAICompatibleProvider(baseUrl, args.apiKey, args.providerName);
};
