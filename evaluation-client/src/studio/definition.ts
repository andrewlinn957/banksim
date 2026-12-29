import { ANTHROPIC_BASE_URL, validateAnthropicSettings } from '../anthropic-settings.js';
import { createHash, randomUUID } from 'node:crypto';
import type { StudioCandidate, StudioDefinition } from './types.js';
import { DEFAULT_OPENING_BRIEFING_TEMPLATE, PLAYER_PROTOCOL_INSTRUCTIONS } from '../protocol.js';
import { parseToolDefinitionOverrides } from '../tools.js';

const text = (value: unknown, field: string, max = 20_000): string => {
  if (typeof value !== 'string' || !value.trim() || value.length > max) throw new Error(`${field} must be non-empty text no longer than ${max} characters`);
  return value.trim();
};

const url = (value: unknown, field: string, requireHttps: boolean): string => {
  const raw = text(value, field, 2_000);
  const parsed = new URL(raw);
  if (!['https:', 'http:'].includes(parsed.protocol) || (requireHttps && parsed.protocol !== 'https:' && !['localhost', '127.0.0.1', '[::1]'].includes(parsed.hostname))) throw new Error(`${field} must use HTTPS (HTTP is allowed only for loopback)`);
  if (parsed.username || parsed.password || parsed.search || parsed.hash) throw new Error(`${field} must not contain embedded credentials, query parameters or fragments`);
  return parsed.toString().replace(/\/$/, '');
};

const candidate = (raw: unknown, index: number): StudioCandidate => {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error(`Candidate ${index + 1} must be an object`);
  const item = raw as Record<string, unknown>;
  if (item.adapter !== 'openai-compatible' && item.adapter !== 'openai-responses' && item.adapter !== 'anthropic-messages' && item.adapter !== 'mock') throw new Error(`Candidate ${index + 1} adapter must be openai-compatible, openai-responses, anthropic-messages or mock`);
  const output: StudioCandidate = {
    id: typeof item.id === 'string' && /^[A-Za-z0-9_-]{1,80}$/.test(item.id) ? item.id : randomUUID(),
    label: text(item.label, `Candidate ${index + 1} label`, 120),
    adapter: item.adapter,
    model: text(item.model, `Candidate ${index + 1} model`, 256),
  };
  if (item.providerName !== undefined) output.providerName = text(item.providerName, `Candidate ${index + 1} providerName`, 120);
  if (item.adapter !== 'mock') {
    const native = item.adapter === 'anthropic-messages';
    output.baseUrl = url(native && item.baseUrl === undefined ? ANTHROPIC_BASE_URL : item.baseUrl, `Candidate ${index + 1} baseUrl`, true);
    const apiKeyEnv = text(native && item.apiKeyEnv === undefined ? 'ANTHROPIC_API_KEY' : item.apiKeyEnv, `Candidate ${index + 1} apiKeyEnv`, 128);
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(apiKeyEnv)) throw new Error(`Candidate ${index + 1} apiKeyEnv must be an environment-variable name`);
    output.apiKeyEnv = apiKeyEnv;
  }
  for (const [key, min, max] of [['temperature', 0, 2], ['topP', 0.000001, 1]] as const) {
    const value = item[key];
    if (value !== undefined) {
      if (typeof value !== 'number' || !Number.isFinite(value) || value < min || value > max) throw new Error(`Candidate ${index + 1} ${key} is out of range`);
      output[key] = value;
    }
  }
  if (item.seed !== undefined) {
    if (item.adapter === 'openai-responses') throw new Error(`Candidate ${index + 1} seed is unsupported by the Responses API`);
    if (!Number.isSafeInteger(item.seed) || (item.seed as number) < 0) throw new Error(`Candidate ${index + 1} seed must be a non-negative integer`);
    output.seed = item.seed as number;
  }
  if (item.reasoningEffort !== undefined) {
    const values = ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'] as const;
    if (typeof item.reasoningEffort !== 'string' || !values.includes(item.reasoningEffort as typeof values[number])) throw new Error(`Candidate ${index + 1} reasoningEffort is invalid`);
    output.reasoningEffort = item.reasoningEffort as typeof values[number];
  }
  if (output.adapter === 'anthropic-messages') {
    validateAnthropicSettings(output);
    output.baseUrl = ANTHROPIC_BASE_URL;
  } else if (output.baseUrl && new URL(output.baseUrl).origin === 'https://api.anthropic.com' && output.reasoningEffort) {
    throw new Error('Choose Anthropic Messages to set Claude reasoning effort');
  }
  return output;
};

export const parseStudioDefinition = (value: unknown): StudioDefinition => {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Eval must be an object');
  const raw = value as Record<string, unknown>;
  const candidates = Array.isArray(raw.candidates) ? raw.candidates.map(candidate) : [];
  if (candidates.length < 1 || candidates.length > 30) throw new Error('Add between 1 and 30 model candidates');
  if (new Set(candidates.map((item) => item.label.toLocaleLowerCase())).size !== candidates.length) throw new Error('Candidate labels must be unique');
  if (new Set(candidates.map((item) => item.id.toLowerCase())).size !== candidates.length) throw new Error('Candidate IDs must be unique');
  if (!Array.isArray(raw.objectives)) throw new Error('Objectives must be a list of plain-language instructions');
  const objectives = raw.objectives.map((item, i) => text(item, `Objective ${i + 1}`, 2_000));
  if (objectives.length < 1 || objectives.length > 30) throw new Error('Add between 1 and 30 objectives');
  const integer = (field: string, min: number, max: number, fallback?: number): number => {
    const item = raw[field] === undefined ? fallback : raw[field];
    if (!Number.isSafeInteger(item) || (item as number) < min || (item as number) > max) throw new Error(`${field} must be an integer from ${min} to ${max}`);
    return item as number;
  };
  const flag = (field: string): boolean | undefined => {
    if (raw[field] === undefined) return undefined;
    if (typeof raw[field] !== 'boolean') throw new Error(`${field} must be a boolean`);
    return raw[field];
  };
  const seed = integer('seed', 0, Number.MAX_SAFE_INTEGER, 1);
  const trialCount = integer('trialCount', 1, 20, 1);
  const includePassiveBaseline = flag('includePassiveBaseline');
  const enableNotes = flag('enableNotes');
  const enableRules = flag('enableRules');
  if (seed > Number.MAX_SAFE_INTEGER - (trialCount - 1)) throw new Error('Seed range exceeds the maximum safe integer');
  if (includePassiveBaseline && candidates.some((item) => item.id.toLowerCase() === '__passive_baseline__')) throw new Error('Candidate ID is reserved for the passive baseline');
  const maxTotalTokens = raw.maxTotalTokens === undefined ? undefined : integer('maxTotalTokens', 1, 1_000_000_000_000);
  const maxMonthlyTokens = raw.maxMonthlyTokens === undefined ? undefined : integer('maxMonthlyTokens', 1, 1_000_000_000_000);
  const startDate = text(raw.startDate, 'startDate', 40);
  const date = startDate.slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}(?:T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,3})?)?(?:Z|[+-]\d{2}:\d{2}))?$/.test(startDate) ||
      !Number.isFinite(Date.parse(startDate)) || new Date(date).toISOString().slice(0, 10) !== date) {
    throw new Error('startDate must be a valid ISO calendar date or a timestamp with a time zone');
  }
  const systemInstruction = raw.systemInstruction === undefined ? PLAYER_PROTOCOL_INSTRUCTIONS : raw.systemInstruction;
  if (typeof systemInstruction !== 'string' || systemInstruction.length > 100_000) throw new Error('systemInstruction must be text no longer than 100000 characters');
  const openingBriefingTemplate = raw.openingBriefingTemplate === undefined ? DEFAULT_OPENING_BRIEFING_TEMPLATE : raw.openingBriefingTemplate;
  if (typeof openingBriefingTemplate !== 'string' || openingBriefingTemplate.length > 50_000) throw new Error('openingBriefingTemplate must be text no longer than 50000 characters');
  return {
    id: typeof raw.id === 'string' && /^[A-Za-z0-9_-]{1,80}$/.test(raw.id) ? raw.id : randomUUID(),
    name: text(raw.name, 'name', 160),
    prompt: text(raw.prompt, 'prompt', 100_000),
    systemInstruction,
    openingBriefingTemplate,
    toolDefinitionOverrides: parseToolDefinitionOverrides(raw.toolDefinitionOverrides),
    objectives,
    serverUrl: url(raw.serverUrl, 'serverUrl', true),
    scenarioId: raw.scenarioId === null ? null : text(raw.scenarioId, 'scenarioId', 128),
    seed,
    ...(raw.trialCount === undefined ? {} : { trialCount }),
    ...(includePassiveBaseline === undefined ? {} : { includePassiveBaseline }),
    ...(enableNotes === undefined ? {} : { enableNotes }),
    ...(enableRules === undefined ? {} : { enableRules }),
    ...(maxTotalTokens === undefined ? {} : { maxTotalTokens }),
    ...(maxMonthlyTokens === undefined ? {} : { maxMonthlyTokens }),
    startDate: new Date(startDate).toISOString(),
    horizonMonths: integer('horizonMonths', 1, 120),
    maxModelTurns: integer('maxModelTurns', 1, 100_000, 1000),
    maxToolCalls: integer('maxToolCalls', 1, 500_000, 5000),
    maxNoProgressTurns: integer('maxNoProgressTurns', 1, 1000, 12),
    candidates,
  };
};

export const composePrompt = (definition: StudioDefinition): { text: string; sha256: string } => {
  const textValue = `${definition.prompt.trim()}\n\nObjectives:\n${definition.objectives.map((item, i) => `${i + 1}. ${item.trim()}`).join('\n')}`;
  return { text: textValue, sha256: createHash('sha256').update(Buffer.from(textValue, 'utf8')).digest('hex') };
};
