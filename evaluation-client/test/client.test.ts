import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { loadClientConfig, parseClientConfig, publicConfigSnapshot } from '../src/config.js';
import { EvaluationRunner } from '../src/runner.js';
import { DeterministicMockProvider, OpenAICompatibleProvider, OpenAIResponsesProvider, ProviderError } from '../src/providers.js';
import { buildPlayerTools } from '../src/tools.js';
import type { JsonObject, ProviderRequest } from '../src/types.js';

afterEach(() => vi.unstubAllGlobals());

const controls = {
  controls: [{
    id: 'policy.customer.retail_rate', area: 'Customers', category: 'standing-policy', label: 'Retail rate', description: 'Retail customer rate.',
    guiLocation: 'Customers', units: 'annual rate', inputFields: ['retailRate'], minimum: 0, maximum: 0.2, sliderStep: 0.005,
  }],
  currentValues: { retailRate: 0.03, capitalMarketsInstrument: 'none', giltTradeDirection: 'none', boeFacility: 'none', hedgeDirection: 'none' },
  riskAppetite: { floors: { cet1: 0.08, leverage: 0.04, lcr: 1, nsfr: 1 }, maximums: { cet1: 0.2, leverage: 0.1, lcr: 10, nsfr: 10 }, effective: null },
  treasuryLimits: { maxGiltSaleGbp: 250_000, maxBoeFundingGbp: 500_000 },
  transactionOptions: { capitalMarketsByArea: {
    Capital: [
      { instrument: 'cet1', label: 'CET1 equity', pricingKind: 'discount' as const, permittedTenorMonths: [] },
      { instrument: 'at1', label: 'AT1', pricingKind: 'spread' as const, permittedTenorMonths: [] },
      { instrument: 'tier2', label: 'Tier 2', pricingKind: 'spread' as const, permittedTenorMonths: [60, 120] },
    ],
    Treasury: [{ instrument: 'senior', label: 'Senior debt', pricingKind: 'spread' as const, permittedTenorMonths: [24, 60, 120] }],
  } },
  time: { monthsUntilQuarterEnd: 3, monthsUntilYearEnd: 12, continuousRunLimitMonths: 12 },
  monthsRemaining: 4,
  operationalLimits: { maxAdvanceMonths: 12, maxPageSize: 120 },
};

describe('standalone client contracts', () => {
  it('keeps player tool schemas static and delegates live constraints to BankSim', () => {
    const tools = buildPlayerTools();
    const laterTools = buildPlayerTools();
    expect(JSON.stringify(laterTools)).toBe(JSON.stringify(tools));
    const names = tools.map((tool) => tool.function.name);
    expect(names).toEqual(expect.arrayContaining([
      'get_overview', 'get_controls', 'list_reports', 'get_report', 'get_help',
      'get_player_export', 'update_decisions', 'queue_transaction',
      'cancel_transaction', 'set_risk_appetite', 'set_safety_pause', 'advance_time',
    ]));
    expect(names).not.toContain('preview_next_close');
    expect(names.some((name) => /admin|seed|scenario|rewind|restore|execute_code/i.test(name))).toBe(false);
    const update = tools.find((tool) => tool.function.name === 'update_decisions')!.function.parameters;
    expect(update).toMatchObject({ additionalProperties: false, anyOf: [{ required: ['controls'] }, { required: ['drafts'] }] });
    const updateProperties = update.properties as Record<string, JsonObject>;
    expect(updateProperties.controls).toMatchObject({ minProperties: 1, additionalProperties: false });
    const draftSchemas = updateProperties.drafts.properties as Record<string, JsonObject>;
    expect(draftSchemas).toHaveProperty('capitalMarkets');
    expect(draftSchemas).toHaveProperty('gilt');
    expect(draftSchemas.capitalMarkets.properties).toHaveProperty('maxDiscountRatio');
    expect(draftSchemas.capitalMarkets.properties).toHaveProperty('maxSpreadBps');
    const giltDraft = draftSchemas.gilt.properties as Record<string, JsonObject>;
    expect(giltDraft.amountGbp.anyOf[0]).toMatchObject({ type: 'number' });
    expect(giltDraft.amountGbp.anyOf[0]).not.toHaveProperty('maximum');
    expect((draftSchemas.boeFunding.properties as Record<string, JsonObject>).amountGbp.anyOf[0]).not.toHaveProperty('maximum');

    const queue = tools.find((tool) => tool.function.name === 'queue_transaction')!.function.parameters;
    expect(queue.required).toEqual(['kind']);
    expect(queue.properties.kind).toMatchObject({ enum: ['capitalMarkets', 'giltTrade', 'boeFunding', 'hedge'] });
    expect(queue.properties).not.toHaveProperty('amountGbp');
    expect(tools.find((tool) => tool.function.name === 'advance_time')?.function.parameters.properties.months).not.toHaveProperty('maximum');
    const risk = tools.find((tool) => tool.function.name === 'set_risk_appetite')!.function.parameters;
    const riskSchema = ((risk.properties as Record<string, { anyOf: Array<{ properties: Record<string, JsonObject> }> }>).targets.anyOf[0]);
    expect(riskSchema.properties.cet1).not.toHaveProperty('minimum');
    expect(riskSchema.properties.irrbbEveLimit).toMatchObject({ exclusiveMinimum: 0 });
    const reportParameters = tools.find((tool) => tool.function.name === 'get_report')!.function.parameters;
    const reportProperties = reportParameters.properties as Record<string, JsonObject>;
    expect(reportProperties.report_id).toMatchObject({ type: 'string' });
    expect(reportProperties.report_id).not.toHaveProperty('enum');
    expect(tools.find((tool) => tool.function.name === 'cancel_transaction')?.function.parameters.properties.transaction_id).not.toHaveProperty('enum');
  });

  it('uses a compact shared query schema for lazy report retrieval', () => {
    const reportTools = buildPlayerTools();
    const parameters = reportTools.find((tool) => tool.function.name === 'get_report')!.function.parameters as {
      properties: { report_id: JsonObject; query: { properties: { offset: JsonObject; limit: JsonObject } }; detail: JsonObject };
      required: string[];
    };
    expect(parameters.properties.report_id).toMatchObject({ type: 'string' });
    expect(parameters.properties.report_id).not.toHaveProperty('enum');
    expect(parameters.required).toEqual(['report_id']);
    expect(parameters.properties.query.properties.offset).toMatchObject({ type: 'integer', minimum: 0 });
    expect(parameters.properties.query.properties.limit).toMatchObject({ type: 'integer', maximum: 500 });
    expect(parameters.properties.detail).toMatchObject({ type: 'boolean' });
  });

  it('sends only documented Chat Completions fields and records returned tool calls and usage', async () => {
    const fetchMock = vi.fn(async (_input: URL | RequestInfo, _init?: RequestInit) => new Response(JSON.stringify({
      id: 'chatcmpl-test', model: 'provider-model-v2', system_fingerprint: 'fp-test', service_tier: 'default',
      choices: [{ index: 0, finish_reason: 'tool_calls', message: { role: 'assistant', content: null, tool_calls: [
        { id: 'call-1', type: 'function', function: { name: 'get_overview', arguments: '{}' } },
        { id: 'call-2', type: 'function', function: { name: 'advance_time', arguments: '{"months":1}' } },
      ] } }], usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
    }), { status: 200, headers: { 'content-type': 'application/json' } }));
    vi.stubGlobal('fetch', fetchMock);
    const provider = new OpenAICompatibleProvider('https://models.example/v1', 'provider-secret');
    expect(provider.info).toEqual({ name: 'models.example', api: 'chat-completions-compatible', adapter: 'openai-compatible', adapterVersion: '1.0.0' });
    const request: ProviderRequest = {
      model: 'explicit-model', messages: [{ role: 'user', content: 'task' }], tools: buildPlayerTools(),
      sampling: { temperature: 0.3, topP: 0.9, seed: 23, requestTimeoutMs: 5000, maxProviderRetries: 2 },
    };
    const response = await provider.complete(request);
    expect(fetchMock).toHaveBeenCalledOnce();
    const [url, init] = fetchMock.mock.calls[0]!;
    expect(String(url)).toBe('https://models.example/v1/chat/completions');
    expect((init?.headers as Record<string, string>).authorization).toBe('Bearer provider-secret');
    const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
    expect(Object.keys(body).sort()).toEqual(['messages', 'model', 'seed', 'temperature', 'tool_choice', 'tools', 'top_p']);
    expect(body).toMatchObject({ model: 'explicit-model', tool_choice: 'auto', temperature: 0.3, top_p: 0.9, seed: 23 });
    expect(JSON.stringify(body)).not.toContain('provider-secret');
    expect(response.returnedModel).toBe('provider-model-v2');
    expect(response.message.tool_calls).toHaveLength(2);
    expect(response.usage).toMatchObject({ prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 });
    expect(response.systemFingerprint).toBe('fp-test');
  });

  it('uses Responses API input items and normalizes function calls for the BankSim tool loop', async () => {
    const fetchMock = vi.fn(async (_input: URL | RequestInfo, _init?: RequestInit) => new Response(JSON.stringify({
      id: 'resp-test', model: 'gpt-6-luna', status: 'completed', service_tier: 'default',
      output: [
        { type: 'reasoning', id: 'rs-test', encrypted_content: 'opaque-reasoning-state', summary: [] },
        { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'I will inspect the bank.' }] },
        { type: 'function_call', id: 'fc-1', call_id: 'call-1', name: 'get_overview', arguments: '{}' },
      ],
      usage: { input_tokens: 10, output_tokens: 5, total_tokens: 15 },
    }), { status: 200, headers: { 'content-type': 'application/json' } }));
    vi.stubGlobal('fetch', fetchMock);
    const provider = new OpenAIResponsesProvider('https://api.openai.com/v1', 'provider-secret');
    const request: ProviderRequest = {
      model: 'gpt-6-luna',
      messages: [
        { role: 'system', content: 'Follow the BankSim protocol.' },
        { role: 'user', content: 'Maximise profit.' },
        { role: 'assistant', content: null, tool_calls: [{ id: 'prior-call', type: 'function', function: { name: 'get_overview', arguments: '{}' } }] },
        { role: 'tool', tool_call_id: 'prior-call', name: 'get_overview', content: '{"ok":true}' },
      ],
      tools: buildPlayerTools(),
      sampling: { reasoningEffort: 'none', requestTimeoutMs: 5000, maxProviderRetries: 2 },
    };
    const response = await provider.complete(request);
    const [url, init] = fetchMock.mock.calls[0]!;
    expect(String(url)).toBe('https://api.openai.com/v1/responses');
    expect((init?.headers as Record<string, string>).authorization).toBe('Bearer provider-secret');
    const body = JSON.parse(String(init?.body)) as Record<string, any>;
    expect(body).toMatchObject({ model: 'gpt-6-luna', tool_choice: 'auto', parallel_tool_calls: false, reasoning: { effort: 'none' }, store: false, include: ['reasoning.encrypted_content'] });
    expect(body.input).toEqual([
      { role: 'system', content: 'Follow the BankSim protocol.' },
      { role: 'user', content: 'Maximise profit.' },
      { type: 'function_call', call_id: 'prior-call', name: 'get_overview', arguments: '{}' },
      { type: 'function_call_output', call_id: 'prior-call', output: '{"ok":true}' },
    ]);
    expect(body.tools).toContainEqual(expect.objectContaining({ type: 'function', name: 'get_overview', parameters: expect.any(Object) }));
    expect(JSON.stringify(body)).not.toContain('provider-secret');
    expect(response.message).toMatchObject({
      role: 'assistant', content: 'I will inspect the bank.',
      tool_calls: [{ id: 'call-1', type: 'function', function: { name: 'get_overview', arguments: '{}' } }],
      responsesOutputItems: expect.arrayContaining([expect.objectContaining({ type: 'reasoning', encrypted_content: 'opaque-reasoning-state' })]),
    });
    expect(response.finishReason).toBe('completed');
    expect(response.usage).toMatchObject({ input_tokens: 10, output_tokens: 5, total_tokens: 15 });
    expect(response.returnedModel).toBe('gpt-6-luna');

    await provider.complete({ ...request, messages: [
      ...request.messages,
      response.message,
      { role: 'tool', tool_call_id: 'call-1', name: 'get_overview', content: '{"ok":true}' },
    ] });
    const followupBody = JSON.parse(String(fetchMock.mock.calls[1]![1]?.body)) as Record<string, any>;
    expect(followupBody.input.slice(-4)).toEqual([
      { type: 'reasoning', id: 'rs-test', encrypted_content: 'opaque-reasoning-state', summary: [] },
      { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'I will inspect the bank.' }] },
      { type: 'function_call', id: 'fc-1', call_id: 'call-1', name: 'get_overview', arguments: '{}' },
      { type: 'function_call_output', call_id: 'call-1', output: '{"ok":true}' },
    ]);
  });

  it('surfaces a bounded provider error message and code without exposing request credentials', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({
      error: { message: 'Unsupported parameter: reasoning_effort', type: 'invalid_request_error', code: 'unsupported_parameter' },
    }), { status: 400, headers: { 'content-type': 'application/json' } })));
    const provider = new OpenAIResponsesProvider('https://api.openai.com/v1', 'provider-secret');
    const request: ProviderRequest = {
      model: 'gpt-6-luna', messages: [], tools: [],
      sampling: { requestTimeoutMs: 5000, maxProviderRetries: 0 },
    };
    let error: unknown;
    try { await provider.complete(request); } catch (caught) { error = caught; }
    expect(error).toBeInstanceOf(ProviderError);
    expect((error as Error).message).toMatch(/unsupported_parameter.*Unsupported parameter/);
    expect((error as Error).message).not.toContain('provider-secret');
  });

  it('loads OpenAI Responses API as a keyed provider adapter', () => {
    const directory = mkdtempSync(join(tmpdir(), 'banksim-responses-config-test-'));
    try {
      writeFileSync(join(directory, 'prompt.md'), 'Manage the bank.');
      const configPath = join(directory, 'config.json');
      writeFileSync(configPath, JSON.stringify({
        serverUrl: 'https://banksim.example', runId: 'run-responses', playerTokenEnv: 'BANKSIM_PLAYER_TOKEN',
        provider: { adapter: 'openai-responses', baseUrl: 'https://api.openai.com/v1', apiKeyEnv: 'OPENAI_API_KEY', model: 'gpt-6-luna', reasoningEffort: 'low' },
        promptFile: './prompt.md', outputDirectory: './results',
      }));
      const loaded = loadClientConfig(configPath, { BANKSIM_PLAYER_TOKEN: 'player-token', OPENAI_API_KEY: 'model-key' });
      expect(loaded.config.provider).toMatchObject({ adapter: 'openai-responses', model: 'gpt-6-luna', reasoningEffort: 'low' });
      expect(publicConfigSnapshot(loaded.config).provider).toMatchObject({ adapter: 'openai-responses' });
      expect(new OpenAIResponsesProvider('https://api.openai.com/v1', 'model-key').info).toEqual({
        name: 'OpenAI', api: 'responses', adapter: 'openai-responses', adapterVersion: '1.0.0',
      });
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it('saves the server tool/report contract versions with the effective opening tools', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'banksim-client-contract-test-'));
    try {
      writeFileSync(join(directory, 'prompt.md'), 'Manage the bank.\n');
      writeFileSync(join(directory, 'config.json'), JSON.stringify({
        serverUrl: 'http://127.0.0.1:3000', runId: 'run-contract', playerTokenEnv: 'BANKSIM_PLAYER_TOKEN',
        provider: { adapter: 'mock', model: 'mock-contract-v1' },
        promptFile: './prompt.md', limits: { maxModelTurns: 10, maxToolCalls: 20 }, outputDirectory: './results',
      }));
      const loaded = loadClientConfig(join(directory, 'config.json'), { BANKSIM_PLAYER_TOKEN: 'player-token-for-test' });
      vi.stubGlobal('fetch', vi.fn(async (input: URL | RequestInfo) => {
        const path = String(input);
        const response = path.endsWith('/overview')
          ? { requestId: 'req-overview', runId: 'run-contract', status: 'active', simulationStep: 0, revision: 0, monthsRemaining: 1,
              evaluationLimits: { maxModelTurns: 10, maxToolCalls: 20 }, controlContractVersion: 'banksim-player-tools-test-v2', reportContractVersion: 'banksim-player-reports-test-v3', overview: {} }
          : path.endsWith('/controls')
            ? { requestId: 'req-controls', controls: controls.controls, currentValues: controls.currentValues, riskAppetite: controls.riskAppetite,
                treasuryLimits: controls.treasuryLimits, transactionOptions: controls.transactionOptions, time: controls.time, operationalLimits: controls.operationalLimits }
            : { requestId: 'req-reports', reports: [] };
        return new Response(JSON.stringify(response), { status: 200, headers: { 'content-type': 'application/json' } });
      }));
      const runner = await EvaluationRunner.start(loaded, new DeterministicMockProvider());
      expect(runner.getState()).toMatchObject({
        toolContractVersion: 'banksim-player-tools-test-v2',
        reportContractVersion: 'banksim-player-reports-test-v3',
      });
      const started = readFileSync(runner.files.transcriptFile, 'utf8').trim().split('\n').map((line) => JSON.parse(line))
        .find((event) => event.type === 'client_run_started');
      expect(started).toMatchObject({ toolContractVersion: 'banksim-player-tools-test-v2', reportContractVersion: 'banksim-player-reports-test-v3' });
      expect(started.evaluationProvenance).toMatchObject({
        provider: { name: 'BankSim deterministic mock', api: 'deterministic-script', adapter: 'mock', adapterVersion: '1.0.0' },
        model: 'mock-contract-v1', reasoningEffort: null,
        contextManagementPolicy: 'manual-transcript-windowed-tool-results-v1',
        runBudget: { maxModelTurns: 10, maxToolCalls: 20, maxNoProgressTurns: 12 },
        tokenBudget: { enforced: false, maxInputTokens: null, maxOutputTokens: null, maxTotalTokens: null },
      });
      expect(started.toolDefinitions).toEqual(expect.arrayContaining([
        expect.objectContaining({ function: expect.objectContaining({ name: 'get_overview' }) }),
        expect.objectContaining({ function: expect.objectContaining({ name: 'update_decisions' }) }),
      ]));
      const summary = JSON.parse(readFileSync(join(runner.files.directory, 'client-run.json'), 'utf8'));
      expect(summary).toMatchObject({ toolContractVersion: 'banksim-player-tools-test-v2', reportContractVersion: 'banksim-player-reports-test-v3' });
      expect(summary.evaluationProvenance).toEqual(started.evaluationProvenance);
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it('classifies an adapter timeout separately from other provider failures', async () => {
    const timeout = Object.assign(new Error('timed out'), { name: 'TimeoutError' });
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(timeout));
    const provider = new OpenAICompatibleProvider('https://models.example/v1', 'provider-secret');
    const request: ProviderRequest = {
      model: 'explicit-model', messages: [{ role: 'user', content: 'task' }], tools: [],
      sampling: { requestTimeoutMs: 5, maxProviderRetries: 0 },
    };
    await expect(provider.complete(request)).rejects.toMatchObject<Partial<ProviderError>>({ failureKind: 'timeout', retryable: true });
  });

  it('requires an explicit model and preserves exact prompt bytes without persisting credentials', () => {
    const directory = mkdtempSync(join(tmpdir(), 'banksim-client-test-'));
    try {
      const prompt = '  Keep this exact.\n\n';
      const promptPath = join(directory, 'prompt.md');
      const configPath = join(directory, 'config.json');
      writeFileSync(promptPath, prompt, 'utf8');
      const config = {
        serverUrl: 'https://banksim.example', runId: 'run-one', playerTokenEnv: 'BANKSIM_PLAYER_TOKEN',
        provider: { adapter: 'openai-compatible', providerName: 'Example Provider', baseUrl: 'https://provider.example/v1', apiKeyEnv: 'MODEL_API_KEY', model: 'model-explicit', seed: 5 },
        promptFile: './prompt.md', outputDirectory: './results',
      };
      writeFileSync(configPath, JSON.stringify(config));
      expect(() => parseClientConfig({ ...config, provider: { ...config.provider, model: '' } })).toThrow(/provider.model/);
      const loaded = loadClientConfig(configPath, { BANKSIM_PLAYER_TOKEN: 'player-secret', MODEL_API_KEY: 'model-secret' });
      expect(loaded.promptText).toBe(prompt);
      expect(Buffer.from(loaded.promptBytesBase64, 'base64')).toEqual(readFileSync(promptPath));
      expect(loaded.promptSha256).toBe(createHash('sha256').update(readFileSync(promptPath)).digest('hex'));
      const saved = JSON.stringify(publicConfigSnapshot(loaded.config));
      expect(saved).not.toContain('player-secret');
      expect(saved).not.toContain('model-secret');
      expect(saved).toContain('MODEL_API_KEY');
      expect(saved).toContain('Example Provider');
      expect(() => parseClientConfig({ ...config, serverUrl: 'https://user:secret@banksim.example' })).toThrow(/credentials/);
      expect(() => parseClientConfig({ ...config, serverUrl: 'http://banksim.example' })).toThrow(/HTTPS/);
      expect(parseClientConfig({ ...config, serverUrl: 'http://127.0.0.1:3000' }).serverUrl).toBe('http://127.0.0.1:3000');
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });
});
