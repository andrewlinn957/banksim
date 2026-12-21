import { afterEach, describe, expect, it, vi } from 'vitest';
import { parseClientConfig } from '../src/config.js';
import { DeterministicMockProvider, OpenAICompatibleProvider, OpenAIResponsesProvider } from '../src/providers.js';
import { buildPlayerTools } from '../src/tools.js';
import type { ProviderRequest } from '../src/types.js';

afterEach(() => vi.unstubAllGlobals());

const request: ProviderRequest = {
  model: 'test', messages: [{ role: 'user', content: 'Inspect the bank.' }], tools: buildPlayerTools(),
  sampling: { requestTimeoutMs: 5000, maxProviderRetries: 0 },
};
const chat = new OpenAICompatibleProvider('https://test.example/v1', 'private-test-key');
const responses = new OpenAIResponsesProvider('https://test.example/v1', 'private-test-key');
const advance = { type: 'function_call', call_id: 'advance', name: 'advance_time', arguments: '{"months":1}' };
const chatCall = { id: advance.call_id, type: 'function', function: { name: advance.name, arguments: advance.arguments } };

describe('evaluation provider boundaries', () => {
  it('keeps partial policy edits and optional queries optional on the Responses wire', async () => {
    const fetchMock = vi.fn(async (_url: string, _init: RequestInit) => Response.json({ status: 'completed', output: [
      { type: 'function_call', call_id: 'policy', name: 'update_decisions', arguments: '{"controls":{"policy.deposit.term_rate":0.02}}' },
    ] }));
    vi.stubGlobal('fetch', fetchMock);
    await responses.complete(request);
    const { tools } = JSON.parse(String(fetchMock.mock.calls[0]![1].body));
    expect(tools).toEqual(expect.arrayContaining([
      expect.objectContaining({ name: 'update_decisions', strict: false }),
      expect.objectContaining({ name: 'get_report', strict: false, parameters: expect.objectContaining({ required: ['report_id'] }) }),
    ]));
  });

  it.each([
    [responses, { status: 'incomplete', output: [advance] }],
    [responses, { status: 'completed', output: [{ ...advance, status: 'in_progress' }] }],
    [responses, { status: 'completed', output: [advance, advance] }],
    [responses, { status: 'completed', output: [{ type: 'reasoning', summary: [] }] }],
    [responses, { status: 'failed', output: [] }],
    [chat, { choices: [{ finish_reason: 'length', message: { tool_calls: [chatCall] } }] }],
    [chat, { choices: [{ message: { tool_calls: [chatCall, chatCall] } }] }],
    [chat, { choices: [{ message: { tool_calls: [null] } }] }],
    [chat, { choices: [{ message: { refusal: 'Declined' } }] }],
    [chat, null],
  ] as const)('rejects unusable turns before executing any mutations (case %#)', async (provider, payload) => {
    vi.stubGlobal('fetch', async () => Response.json(payload));
    await expect(provider.complete(request)).rejects.toMatchObject({ failureKind: 'invalid_response', retryable: false });
  });

  it('classifies a timeout after HTTP headers as retryable', async () => {
    vi.stubGlobal('fetch', async () => new Response(new ReadableStream({
      start(controller) { controller.error(new DOMException('Timed out', 'TimeoutError')); },
    })));
    await expect(responses.complete(request)).rejects.toMatchObject({ failureKind: 'timeout', retryable: true });
  });

  it('redacts echoed keys from provider errors recorded in the transcript', async () => {
    vi.stubGlobal('fetch', async () => Response.json({ error: { code: 'private-test-key', message: 'Invalid private-test-key' } }, { status: 401 }));
    await expect(chat.complete(request)).rejects.toMatchObject({ statusCode: 401, message: expect.not.stringContaining('private-test-key') });
  });

  it('continues the mock script after a restart without repeating submitted actions', async () => {
    const first = await new DeterministicMockProvider().complete(request);
    const messages = [...request.messages, first.message];
    const next = await new DeterministicMockProvider().complete({ ...request, messages });
    expect(next.message.tool_calls?.map((call) => call.function.name)).toContain('advance_time');
    const final = await new DeterministicMockProvider().complete({ ...request, messages: [...messages, next.message] });
    expect(final.message.tool_calls).toEqual([]);
  });

  it('rejects unsupported sampling settings, broken limits and malformed tools before starting a run', () => {
    const config = {
      serverUrl: 'https://banksim.example', runId: 'demo', playerTokenEnv: 'PLAYER_TOKEN',
      provider: { adapter: 'openai-responses', model: 'test', baseUrl: 'https://test.example/v1' },
      outputDirectory: 'out', promptFile: 'prompt',
    };
    expect(() => parseClientConfig({ ...config, provider: { ...config.provider, seed: 1 } })).toThrow(/seed/);
    expect(() => parseClientConfig({ ...config, limits: [] })).toThrow(/limits/);
    expect(() => parseClientConfig({ ...config, limits: { maxModelTurn: 1 } })).toThrow(/limits.maxModelTurn/);
    expect(() => parseClientConfig({ ...config, toolDefinitionOverrides: { advance_time: { parameters: { type: 'number' } } } })).toThrow(/advance_time/);
  });
});

describe('Studio cost summaries', () => {
  it('prices dated model IDs and cached tokens, leaving unknown models or missing usage unpriced', async () => {
    const { estimateUsageCost } = await import('../src/studio/pricing');
    const usage = { input_tokens: 1000, input_tokens_details: { cached_tokens: 400 }, output_tokens: 100, output_tokens_details: { reasoning_tokens: 20 } };
    const entry = { returnedModel: 'gpt-4o-2024-08-06', usage };
    expect(estimateUsageCost([entry])).toMatchObject({ estimatedUsd: 0.003, reasoningTokens: 20, outputTokens: 100 });
    expect(estimateUsageCost([{ ...entry, returnedModel: 'gpt-4o-custom' }]).estimatedUsd).toBeNull();
    expect(estimateUsageCost([entry, { ...entry, usage: null }]).estimatedUsd).toBeNull();
  });
});
