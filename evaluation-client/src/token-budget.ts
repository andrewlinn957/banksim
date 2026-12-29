import type { ChatMessage, EvaluationProvenance, RunLimits } from './types.js';

const isTokenCount = (value: unknown): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;

/** Anthropic input counters are disjoint. Thinking is already included in output_tokens. */
export const anthropicTokenCounts = (usage: Record<string, unknown>) => {
  const input = usage.input_tokens;
  const output = usage.output_tokens;
  const written = usage.cache_creation_input_tokens ?? 0;
  const cached = usage.cache_read_input_tokens ?? 0;
  if (!isTokenCount(input) || !isTokenCount(output) || !isTokenCount(written) || !isTokenCount(cached)) return null;
  const totalInput = input + written + cached;
  if (!Number.isSafeInteger(totalInput + output)) return null;
  return { input, output, written, cached, totalInput };
};

/**
 * OpenAI-family APIs include cached input and reasoning output in their parent
 * counts. Do not add the detail counters a second time. Prefer the larger of
 * total_tokens and input + output if a compatible provider reports both.
 */
export const reportedTotalTokens = (value: unknown, adapter?: string): number | null => {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const usage = value as Record<string, unknown>;
  // Some callers only have the raw response. Explicit adapter provenance wins.
  if (adapter === 'anthropic-messages' || (adapter === undefined &&
      ('cache_creation_input_tokens' in usage || 'cache_read_input_tokens' in usage))) {
    const counts = anthropicTokenCounts(usage);
    return counts ? counts.totalInput + counts.output : null;
  }
  const input = usage.input_tokens ?? usage.prompt_tokens;
  const output = usage.output_tokens ?? usage.completion_tokens;
  const total = usage.total_tokens;
  if (isTokenCount(input) && isTokenCount(output) && Number.isSafeInteger(input + output)) {
    return Math.max(input + output, isTokenCount(total) ? total : 0);
  }
  return isTokenCount(total) ? total : null;
};

export interface TokenBudgetSnapshot {
  enforced: boolean;
  maxTotalTokens: number | null;
  maxMonthlyTokens: number | null;
  usedTotalTokens: number;
  usedMonthlyTokens: number;
  remainingTotalTokens: number | null;
  remainingMonthlyTokens: number | null;
  remainingTokens: number | null;
  unknownUsageRecords: number;
}

export const tokenBudgetProvenance = (limits: RunLimits): EvaluationProvenance['tokenBudget'] => ({
  enforced: limits.maxTotalTokens !== undefined || limits.maxMonthlyTokens !== undefined,
  maxInputTokens: null,
  maxOutputTokens: null,
  maxTotalTokens: limits.maxTotalTokens ?? null,
  // Keep the legacy provenance schema when the optional monthly cap is absent.
  ...(limits.maxMonthlyTokens !== undefined ? { maxMonthlyTokens: limits.maxMonthlyTokens } : {}),
});

/** Uses the persisted per-response ledger, so resuming does not refresh either cap. */
export const tokenBudgetSnapshot = (
  limits: RunLimits,
  usageRecords: ReadonlyArray<Record<string, unknown>>,
  simulationStep: number,
): TokenBudgetSnapshot => {
  const maxTotalTokens = limits.maxTotalTokens ?? null;
  const maxMonthlyTokens = limits.maxMonthlyTokens ?? null;
  let usedTotalTokens = 0;
  let usedMonthlyTokens = 0;
  let unknownUsageRecords = 0;
  for (const entry of usageRecords) {
    const adapter = (entry.provider as { adapter?: unknown } | undefined)?.adapter;
    const count = reportedTotalTokens(entry.usage, typeof adapter === 'string' ? adapter : undefined);
    const validStep = isTokenCount(entry.simulationStep);
    if (count === null || (maxMonthlyTokens !== null && !validStep)) {
      unknownUsageRecords += 1;
    }
    if (count === null) continue;
    usedTotalTokens += count;
    if (entry.simulationStep === simulationStep) usedMonthlyTokens += count;
  }
  const remainingTotalTokens = maxTotalTokens === null ? null : Math.max(0, maxTotalTokens - usedTotalTokens);
  const remainingMonthlyTokens = maxMonthlyTokens === null ? null : Math.max(0, maxMonthlyTokens - usedMonthlyTokens);
  const remainingTokens = remainingTotalTokens === null ? remainingMonthlyTokens :
    remainingMonthlyTokens === null ? remainingTotalTokens : Math.min(remainingMonthlyTokens, remainingTotalTokens);
  return {
    enforced: maxTotalTokens !== null || maxMonthlyTokens !== null,
    maxTotalTokens, maxMonthlyTokens, usedTotalTokens, usedMonthlyTokens,
    remainingTotalTokens, remainingMonthlyTokens, remainingTokens, unknownUsageRecords,
  };
};

/**
 * Do not send a huge run-budget number as a per-request model output limit:
 * model-specific maximum outputs are generally far smaller. Near the budget,
 * ask for a correspondingly smaller completion. The provider's own per-request
 * defaults apply while the remaining run allowance is generous.
 */
export const providerOutputTokenLimit = (remainingTokens: number | null): number | undefined =>
  remainingTokens !== null && remainingTokens > 0 && remainingTokens <= 8192 ? remainingTokens : undefined;

/**
 * A notice refreshed before each model call. The runner preserves earlier
 * notices for providers that require an append-only history.
 */
export const tokenBudgetMessage = (snapshot: TokenBudgetSnapshot): ChatMessage | null => {
  if (!snapshot.enforced) return null;
  return {
    role: 'system',
    content: [
      'Token budget (provider-reported input and output; cached input and reasoning are included once):',
      snapshot.maxTotalTokens === null ? 'Lifetime: unlimited.' :
        `Lifetime: ${snapshot.remainingTotalTokens} of ${snapshot.maxTotalTokens} tokens remaining.`,
      snapshot.maxMonthlyTokens === null ? 'This simulated month: unlimited.' :
        `This simulated month: ${snapshot.remainingMonthlyTokens} of ${snapshot.maxMonthlyTokens} tokens remaining.`,
      'Each request incurs input tokens; near a threshold the client requests fewer output tokens. A final request can still cross a budget threshold, because exact input metering is available only after a response. Minimise unnecessary model turns.',
    ].join(' '),
  };
};
