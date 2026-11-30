import { randomUUID } from 'node:crypto';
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

const readProviderError = async (response: Response): Promise<string> => {
  let payload: Record<string, unknown> = {};
  try {
    const value = await response.json() as unknown;
    if (value && typeof value === 'object' && !Array.isArray(value)) payload = value as Record<string, unknown>;
  } catch { /* use a status-only error when the provider body is not JSON */ }
  const rawError = payload.error && typeof payload.error === 'object' && !Array.isArray(payload.error)
    ? payload.error as Record<string, unknown> : {};
  const code = typeof rawError.code === 'string' ? rawError.code.replace(/[^A-Za-z0-9_.-]/g, '').slice(0, 80) : '';
  const detail = typeof rawError.message === 'string'
    ? rawError.message.replace(/Bearer\s+\S+/gi, '[redacted]').replace(/sk-[A-Za-z0-9_-]{12,}/g, '[redacted]').slice(0, 500)
    : '';
  return `OpenAI Responses API returned HTTP ${response.status}${code ? ` (${code})` : ''}${detail ? `: ${detail}` : ''}`;
};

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
      ...(request.sampling.temperature !== undefined ? { temperature: request.sampling.temperature } : {}),
      ...(request.sampling.topP !== undefined ? { top_p: request.sampling.topP } : {}),
      ...(request.sampling.seed !== undefined ? { seed: request.sampling.seed } : {}),
      ...(request.sampling.reasoningEffort !== undefined ? { reasoning_effort: request.sampling.reasoningEffort } : {}),
    };
    const started = performance.now();
    let response: Response;
    try {
      response = await fetch(this.endpoint, {
        method: 'POST',
        redirect: 'error',
        headers: {
          accept: 'application/json',
          'content-type': 'application/json',
          ...(this.apiKey ? { authorization: `Bearer ${this.apiKey}` } : {}),
        },
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(request.sampling.requestTimeoutMs),
      });
    } catch (error) {
      const timedOut = error instanceof Error && error.name === 'TimeoutError';
      throw new ProviderError(
        timedOut ? 'Model provider request timed out' : 'Model provider request failed before a response was received',
        undefined, true, timedOut ? 'timeout' : 'transport',
      );
    }
    if (!response.ok) {
      const retryable = response.status === 408 || response.status === 409 || response.status === 429 || response.status >= 500;
      throw new ProviderError(`Model provider returned HTTP ${response.status}`, response.status, retryable, response.status === 408 ? 'timeout' : 'http');
    }
    let raw: Record<string, unknown>;
    try {
      raw = await response.json() as Record<string, unknown>;
    } catch {
      throw new ProviderError('Model provider returned an invalid JSON response', response.status, false, 'invalid_response');
    }
    const choices = raw.choices;
    const choice = Array.isArray(choices) ? choices[0] as Record<string, unknown> | undefined : undefined;
    const message = choice?.message;
    if (!message || typeof message !== 'object' || Array.isArray(message)) throw new ProviderError('Model provider response did not include a chat message', response.status, false, 'invalid_response');
    const normalizedMessage = message as Record<string, unknown>;
    const toolCalls = normalizedMessage.tool_calls;
    if (toolCalls !== undefined && !Array.isArray(toolCalls)) throw new ProviderError('Model provider returned malformed tool calls', response.status, false, 'invalid_response');
    const returnedToolCalls: ToolCall[] = (Array.isArray(toolCalls) ? toolCalls : []).map((rawCall) => {
      const call = rawCall as Record<string, unknown>;
      const fn = call.function as Record<string, unknown> | undefined;
      if (typeof call.id !== 'string' || typeof fn?.name !== 'string' || typeof fn.arguments !== 'string') {
        throw new ProviderError('Model provider returned a malformed function call', response.status, false, 'invalid_response');
      }
      return { id: call.id, type: 'function', function: { name: fn.name, arguments: fn.arguments } };
    });
    const content = normalizedMessage.content;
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
      type: 'function', name: fn.name, description: fn.description, parameters: fn.parameters,
    }));
    const payload = {
      model: request.model,
      input: responseInput(request.messages),
      tools,
      tool_choice: 'auto',
      parallel_tool_calls: false,
      store: false,
      include: ['reasoning.encrypted_content'],
      ...(request.sampling.reasoningEffort !== undefined ? { reasoning: { effort: request.sampling.reasoningEffort } } : {}),
      ...(request.sampling.temperature !== undefined ? { temperature: request.sampling.temperature } : {}),
      ...(request.sampling.topP !== undefined ? { top_p: request.sampling.topP } : {}),
    };
    const started = performance.now();
    let response: Response;
    try {
      response = await fetch(this.endpoint, {
        method: 'POST', redirect: 'error',
        headers: {
          accept: 'application/json', 'content-type': 'application/json',
          ...(this.apiKey ? { authorization: `Bearer ${this.apiKey}` } : {}),
        },
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(request.sampling.requestTimeoutMs),
      });
    } catch (error) {
      const timedOut = error instanceof Error && error.name === 'TimeoutError';
      throw new ProviderError(
        timedOut ? 'Model provider request timed out' : 'Model provider request failed before a response was received',
        undefined, true, timedOut ? 'timeout' : 'transport',
      );
    }
    if (!response.ok) {
      const retryable = response.status === 408 || response.status === 409 || response.status === 429 || response.status >= 500;
      const message = await readProviderError(response);
      throw new ProviderError(message, response.status, retryable, response.status === 408 ? 'timeout' : 'http');
    }
    let raw: Record<string, unknown>;
    try { raw = await response.json() as Record<string, unknown>; }
    catch { throw new ProviderError('Model provider returned an invalid JSON response', response.status, false, 'invalid_response'); }
    if (!Array.isArray(raw.output)) throw new ProviderError('Responses API response did not include output items', response.status, false, 'invalid_response');

    let text = '';
    let refusal: string | null = null;
    const returnedToolCalls: ToolCall[] = [];
    for (const rawItem of raw.output) {
      if (!rawItem || typeof rawItem !== 'object' || Array.isArray(rawItem)) continue;
      const item = rawItem as Record<string, unknown>;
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

export class DeterministicMockProvider implements ModelProvider {
  readonly info: ProviderAdapterInfo = {
    name: 'BankSim deterministic mock',
    api: 'deterministic-script',
    adapter: 'mock',
    adapterVersion: '1.0.0',
  };
  private nextCompletion = 0;

  async complete(request: ProviderRequest): Promise<ProviderResponse> {
    const index = this.nextCompletion++;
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

export const createProvider = (args: { adapter: 'openai-compatible' | 'openai-responses' | 'mock'; baseUrl?: string; apiKey?: string; providerName?: string }): ModelProvider => {
  if (args.adapter === 'mock') return new DeterministicMockProvider();
  const baseUrl = args.baseUrl ?? (() => { throw new Error('OpenAI provider requires baseUrl'); })();
  return args.adapter === 'openai-responses'
    ? new OpenAIResponsesProvider(baseUrl, args.apiKey, args.providerName)
    : new OpenAICompatibleProvider(baseUrl, args.apiKey, args.providerName);
};
