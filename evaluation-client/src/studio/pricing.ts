import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

export const OPENAI_PRICING_SOURCE = 'https://developers.openai.com/api/docs/pricing';
export const OPENAI_PRICING_AS_OF = '2026-11-29';

interface ModelRate { input: number; cachedInput: number; output: number }

// Standard USD rates per million tokens, as published on the official pricing page.
// Entries absent from this list deliberately remain unpriced instead of guessing.
const RATES: Record<string, ModelRate> = {
  'gpt-6.2-astra': { input: 8, cachedInput: 0.4, output: 40 },
  'gpt-6.2-sol': { input: 2, cachedInput: 0.1, output: 10 },
  'gpt-6-astra': { input: 10, cachedInput: 1, output: 50 },
  'gpt-6.1-sol': { input: 2, cachedInput: 0.1, output: 10 },
  'gpt-6.1-terra': { input: 1, cachedInput: 0.05, output: 5 },
  'gpt-6-luna': { input: 0.1, cachedInput: 0.01, output: 0.5 },
  'gpt-6-sol': { input: 2, cachedInput: 0.2, output: 10 },
  'gpt-5.6-sol': { input: 4, cachedInput: 0.4, output: 20 },
  'gpt-5.6-terra': { input: 2, cachedInput: 0.2, output: 12 },
  'gpt-5.6-luna': { input: 0.2, cachedInput: 0.02, output: 1.2 },
  'gpt-5.5': { input: 5, cachedInput: 0.5, output: 30 },
  'gpt-5.5-pro': { input: 30, cachedInput: 0, output: 180 },
  'gpt-5.4': { input: 2.5, cachedInput: 0.25, output: 15 },
  'gpt-5.4-pro': { input: 30, cachedInput: 0, output: 180 },
  'gpt-5.4-mini': { input: 0.75, cachedInput: 0.075, output: 4.5 },
  'gpt-5.4-nano': { input: 0.2, cachedInput: 0.02, output: 1.25 },
  'gpt-5.2': { input: 1.75, cachedInput: 0.175, output: 14 },
  'gpt-5.2-pro': { input: 21, cachedInput: 0, output: 168 },
  'gpt-5.1': { input: 1.25, cachedInput: 0.125, output: 10 },
  'gpt-5': { input: 1.25, cachedInput: 0.125, output: 10 },
  'gpt-5-mini': { input: 0.25, cachedInput: 0.025, output: 2 },
  'gpt-5-nano': { input: 0.05, cachedInput: 0.005, output: 0.4 },
  'gpt-5-pro': { input: 15, cachedInput: 0, output: 120 },
  'gpt-4.1': { input: 2, cachedInput: 0.5, output: 8 },
  'gpt-4.1-mini': { input: 0.4, cachedInput: 0.1, output: 1.6 },
  'gpt-4o': { input: 2.5, cachedInput: 1.25, output: 10 },
  'gpt-4o-mini': { input: 0.15, cachedInput: 0.075, output: 0.6 },
};

const number = (value: unknown): number => typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : 0;
const record = (value: unknown): Record<string, unknown> => value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};

export interface UsageTotals {
  inputTokens: number;
  cachedInputTokens: number;
  outputTokens: number;
  reasoningTokens: number;
  estimatedUsd: number | null;
  pricingSource: string;
  pricingAsOf: string;
}

const modelRate = (model: string): ModelRate | undefined => {
  const normalized = model.toLowerCase();
  const base = normalized.replace(/-\d{4}-\d{2}-\d{2}$/, '');
  return Object.hasOwn(RATES, base) ? RATES[base] : undefined;
};

const usageFor = (value: unknown): { input: number; cached: number; output: number; reasoning: number } => {
  const usage = record(value);
  const input = number(usage.input_tokens ?? usage.prompt_tokens);
  const output = number(usage.output_tokens ?? usage.completion_tokens);
  const inputDetails = record(usage.input_tokens_details ?? usage.prompt_tokens_details);
  const outputDetails = record(usage.output_tokens_details ?? usage.completion_tokens_details);
  return { input, cached: Math.min(input, number(inputDetails.cached_tokens)), output, reasoning: number(outputDetails.reasoning_tokens) };
};

export const estimateUsageCost = (records: Array<Record<string, unknown>>, defaultModel = ''): UsageTotals => {
  let inputTokens = 0;
  let cachedInputTokens = 0;
  let outputTokens = 0;
  let reasoningTokens = 0;
  let estimatedUsd = 0;
  let priced = true;
  for (const entry of records) {
    const usage = usageFor(entry.usage);
    inputTokens += usage.input;
    cachedInputTokens += usage.cached;
    outputTokens += usage.output;
    reasoningTokens += usage.reasoning;
    const model = String(entry.returnedModel || entry.requestedModel || defaultModel);
    const rate = modelRate(model);
    const raw = record(entry.usage);
    if (!rate || !Number.isSafeInteger(raw.input_tokens ?? raw.prompt_tokens) ||
        !Number.isSafeInteger(raw.output_tokens ?? raw.completion_tokens)) priced = false;
    else estimatedUsd += ((usage.input - usage.cached) * rate.input + usage.cached * rate.cachedInput + usage.output * rate.output) / 1_000_000;
  }
  return { inputTokens, cachedInputTokens, outputTokens, reasoningTokens, estimatedUsd: priced && records.length ? estimatedUsd : null, pricingSource: OPENAI_PRICING_SOURCE, pricingAsOf: OPENAI_PRICING_AS_OF };
};

export const usageForStoredRun = (outputDirectory: string | undefined, runId: string | undefined, defaultModel: string): UsageTotals | null => {
  if (!outputDirectory || !runId) return null;
  const path = join(outputDirectory, 'client-run', runId, 'client-state.json');
  if (!existsSync(path)) return null;
  try {
    const state = JSON.parse(readFileSync(path, 'utf8')) as { usageRecords?: unknown };
    const records = Array.isArray(state.usageRecords) ? state.usageRecords.filter((item): item is Record<string, unknown> => !!item && typeof item === 'object') : [];
    return estimateUsageCost(records, defaultModel);
  } catch { return null; }
};
