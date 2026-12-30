import { afterEach, describe, expect, it, vi } from 'vitest';
import { parseClientConfig } from '../src/config.js';
import { parseStudioDefinition } from '../src/studio/definition.js';
import { createProvider } from '../src/providers.js';
import { buildPlayerTools } from '../src/tools.js';
import type { ProviderRequest } from '../src/types.js';

afterEach(() => vi.unstubAllGlobals());

const apiKey = 'synthetic-test-key';
const provider = () => createProvider({ adapter: 'anthropic-messages', apiKey });
const request: ProviderRequest = {
  model: 'claude-opus-4-6',
  messages: [
    { role: 'system', content: 'You manage a bank.' },
    { role: 'user', content: 'Opening figures.' },
    { role: 'user', content: 'Maintain liquidity.' },
    { role: 'user', content: 'Budget remaining: 8000 tokens.' },
  ],
  tools: ['get_overview', 'get_controls'].map(name => ({
    type: 'function', function: { name, description: 'Read ' + name, parameters: { type: 'object', properties: {} } },
  })),
  sampling: { reasoningEffort: 'high', requestTimeoutMs: 5000, maxProviderRetries: 0, maxOutputTokens: 8000 },
};
const usage = { input_tokens: 56, cache_creation_input_tokens: 20, cache_read_input_tokens: 40, output_tokens: 5, service_tier: 'standard' };
const call = { type: 'tool_use', id: 'toolu_a', name: 'get_overview', input: {} };
const blocks = [
  { type: 'thinking', thinking: '', signature: 'opaque-signature' },
  { type: 'redacted_thinking', data: 'opaque-data' },
  { type: 'text', text: 'Checking liquidity.' },
  call,
  { ...call, id: 'toolu_b', name: 'get_controls' },
];
const reply = (stop_reason: string, content: unknown[]) => Response.json({
  type: 'message', role: 'assistant', id: 'msg_test', model: 'claude-opus-4-6', stop_reason, content, usage,
});

describe('Anthropic Messages', () => {
  it('keeps distinct efforts for the same model and rejects unsupported settings before launch', () => {
    const high = { adapter: 'anthropic-messages', label: 'High', model: 'claude-sonnet-4-6', reasoningEffort: 'high' };
    const studio = (candidates: unknown[]) => parseStudioDefinition({
      name: 'Compare effort', prompt: 'Manage this bank.', objectives: ['Stay liquid'], serverUrl: 'http://localhost:3000',
      scenarioId: null, seed: 1, startDate: '2026-01-01', horizonMonths: 1, candidates,
    });
    const cli = (provider: unknown) => parseClientConfig({
      provider, runId: 'one', serverUrl: 'http://localhost:3000', playerTokenEnv: 'PLAYER', promptFile: 'prompt.txt', outputDirectory: 'out',
    });
    const comparison = studio([high, { ...high, label: 'Low', reasoningEffort: 'low' }]);
    expect(comparison.candidates.map(c => c.reasoningEffort)).toEqual(['high', 'low']);
    expect(cli(high).provider).toMatchObject({ baseUrl: 'https://api.anthropic.com/v1', apiKeyEnv: 'ANTHROPIC_API_KEY' });
    for (const invalid of [{ reasoningEffort: 'xhigh' }, { model: 'unknown' }, { temperature: 0 },
      { seed: 9 }, { topP: 0.5 }, { baseUrl: 'https://example.com/v1' }]) {
      expect(() => studio([{ ...high, ...invalid }])).toThrow(/Anthropic/);
      expect(() => cli({ ...high, ...invalid })).toThrow(/Anthropic/);
    }
  });

  it('sends Claude-compatible tool roots without rewriting nested choices or pinned tools', async () => {
    const tools = buildPlayerTools({ enableNotes: true, enableRules: true });
    const saved = structuredClone(tools);
    const fetcher = vi.fn(async (_url: string, _init: RequestInit) => reply('end_turn', [{ type: 'text', text: 'Done.' }]));
    vi.stubGlobal('fetch', fetcher);
    await provider().complete({ ...request, tools });
    const { tools: sent } = JSON.parse(String(fetcher.mock.calls[0]![1].body));
    expect(sent.map((tool: { name: string }) => tool.name)).toEqual(tools.map(tool => tool.function.name));
    for (const { name, input_schema } of sent) {
      for (const keyword of ['anyOf', 'oneOf', 'allOf']) expect(input_schema, name).not.toHaveProperty(keyword);
      if (name === 'update_decisions') {
        const original = saved.find(tool => tool.function.name === name)!.function.parameters;
        expect(input_schema).toEqual({
          type: 'object', properties: original.properties, additionalProperties: false, minProperties: 1,
        });
      }
    }
    expect(tools).toEqual(saved);
  });

  it('rejects incompatible custom root unions before sending a request', async () => {
    const fetcher = vi.fn();
    vi.stubGlobal('fetch', fetcher);
    const tools = buildPlayerTools();
    const update = tools.find(tool => tool.function.name === 'update_decisions')!.function;
    update.parameters.anyOf = [{ required: ['drafts'] }];
    await expect(provider().complete({ ...request, tools })).rejects.toThrow(/top-level anyOf.*update_decisions/);
    expect(fetcher).not.toHaveBeenCalled();
  });

  it('round-trips native signed blocks and parallel tool results in order across a saved session', async () => {
    const fetcher = vi.fn(async (_url: string, _init: RequestInit) => reply('end_turn', [{ type: 'text', text: 'Done.' }]))
      .mockResolvedValueOnce(reply('tool_use', blocks));
    vi.stubGlobal('fetch', fetcher);
    const response = await provider().complete(request);
    const [url, init] = fetcher.mock.calls[0]!;
    expect(url).toBe('https://api.anthropic.com/v1/messages');
    expect(init.redirect).toBe('error');
    const headers = new Headers(init.headers);
    expect(headers.get('authorization')).toBeNull();
    expect(headers.get('x-api-key')).toBe(apiKey);
    expect(headers.get('anthropic-version')).toBe('2023-06-01');
    const payload = JSON.parse(String(init.body));
    expect(payload).toEqual({
      model: request.model, max_tokens: 8000, output_config: { effort: 'high' }, thinking: { type: 'adaptive' },
      system: 'You manage a bank.', messages: request.messages.slice(1), tool_choice: { type: 'auto' },
      tools: request.tools.map(({ function: fn }) => ({ name: fn.name, description: fn.description, input_schema: fn.parameters })),
    });
    expect(response.requestPayload).toEqual(payload);
    expect(JSON.stringify(response)).not.toContain(apiKey);
    expect(response.usage).toEqual(usage);
    expect(response.message.content).toBe('Checking liquidity.');
    expect(response.message.tool_calls).toEqual([
      { id: 'toolu_a', type: 'function', function: { name: 'get_overview', arguments: '{}' } },
      { id: 'toolu_b', type: 'function', function: { name: 'get_controls', arguments: '{}' } },
    ]);
    const second = await provider().complete({ ...request, messages: [
      ...request.messages, JSON.parse(JSON.stringify(response.message)),
      { role: 'tool', tool_call_id: 'toolu_a', content: '{"ok":true}' },
      { role: 'tool', tool_call_id: 'toolu_b', content: '{"ok":false}' },
      { role: 'system', content: 'Updated budget.' },
    ] });
    const continuation = JSON.parse(String(fetcher.mock.calls[1]![1].body));
    expect(continuation.system).toBe(payload.system);
    expect(continuation.messages).toEqual([
      ...payload.messages, { role: 'assistant', content: blocks },
      { role: 'user', content: [
        { type: 'tool_result', tool_use_id: 'toolu_a', content: '{"ok":true}' },
        { type: 'tool_result', tool_use_id: 'toolu_b', content: '{"ok":false}', is_error: true },
      ] },
      { role: 'user', content: 'Updated budget.' },
    ]);
    expect(second.message.content).toBe('Done.');
    expect(second.finishReason).toBe('end_turn');
  });

  it('meters a truncated response without executing even an apparently complete tool call', async () => {
    vi.stubGlobal('fetch', async () => reply('max_tokens', [call]));
    const response = await provider().complete({
      ...request, model: 'claude-opus-5-6', sampling: { requestTimeoutMs: 5000, maxProviderRetries: 0, reasoningEffort: 'max' },
    });
    expect(response.requestPayload).toMatchObject({ max_tokens: 8192, output_config: { effort: 'max' } });
    expect(response.requestPayload).not.toHaveProperty('thinking');
    expect(response).toMatchObject({ finishReason: 'token_budget_truncated', usage });
    expect(response.message.tool_calls).toBeUndefined();
  });

  it.each([
    { reason: 'refusal', content: [call] }, { reason: 'pause_turn', content: [call] },
    { reason: 'end_turn', content: [call] }, { reason: 'tool_use', content: [call, call] },
    { reason: 'tool_use', content: [{ ...call, input: 'bad' }] }, { reason: 'tool_use', content: [] },
    { reason: 'end_turn', content: [blocks[0]] }, { reason: 'model_context_window_exceeded', content: [call] },
  ])('rejects invalid turns before exposing decisions (case %#)', async ({ reason, content }) => {
    vi.stubGlobal('fetch', async () => reply(reason, content));
    await expect(provider().complete(request)).rejects.toMatchObject({ failureKind: 'invalid_response', retryable: false });
  });

  it('rejects foreign origins, missing credentials, unsupported settings and unmatched results before any request', async () => {
    const fetcher = vi.fn();
    vi.stubGlobal('fetch', fetcher);
    expect(() => createProvider({ adapter: 'anthropic-messages', apiKey, baseUrl: 'https://example.com/v1' })).toThrow();
    await expect(createProvider({ adapter: 'anthropic-messages' }).complete(request)).rejects.toThrow(/API key/);
    await expect(provider().complete({ ...request, sampling: { ...request.sampling, seed: 123 } })).rejects.toThrow(/seed/);
    await expect(provider().complete({ ...request, messages: [{ role: 'tool', content: '{}', tool_call_id: 'missing' }] })).rejects.toThrow(/matching/);
    expect(fetcher).not.toHaveBeenCalled();
  });

  it('redacts reflected secrets from Anthropic API errors and retains the HTTP retry policy', async () => {
    vi.stubGlobal('fetch', async () => Response.json({ type: 'error', error: { type: 'overloaded_error', message: 'Retry ' + apiKey } }, { status: 529 }));
    await expect(provider().complete(request)).rejects.toMatchObject({
      statusCode: 529, retryable: true, message: expect.not.stringContaining(apiKey),
    });
  });
});
