import { expect, it } from 'vitest';
import { reportedTotalTokens, tokenBudgetSnapshot } from '../src/token-budget';
import { ANTHROPIC_PRICING_SOURCE, estimateUsageCost } from '../src/studio/pricing';

const provider = { adapter: 'anthropic-messages' };
const record = {
  provider, simulationStep: 1, returnedModel: 'claude-sonnet-4-6',
  usage: {
    input_tokens: 100, cache_read_input_tokens: 2_000, cache_creation_input_tokens: 1_000,
    cache_creation: { ephemeral_5m_input_tokens: 800, ephemeral_1h_input_tokens: 200 },
    output_tokens: 300, output_tokens_details: { thinking_tokens: 150 },
  },
};

it('counts separate Claude cache counters once, including on resume across simulation months', () => {
  const saved = JSON.parse(JSON.stringify([record, { ...record, simulationStep: 2 }]));
  expect(reportedTotalTokens(record.usage)).toBe(3_400);
  expect(tokenBudgetSnapshot({
    maxTotalTokens: 7_000, maxMonthlyTokens: 3_900, maxModelTurns: 100, maxToolCalls: 20, maxNoProgressTurns: 10,
  }, saved, 2)).toMatchObject({ usedTotalTokens: 6_800, usedMonthlyTokens: 3_400, remainingTokens: 200 });
  expect(estimateUsageCost([record])).toMatchObject({
    inputTokens: 3_100, cachedInputTokens: 2_000, outputTokens: 300, reasoningTokens: 150,
    estimatedUsd: (100 * 3 + 800 * 3.75 + 200 * 6 + 2_000 * 0.30 + 300 * 15) / 1_000_000,
    pricingSource: ANTHROPIC_PRICING_SOURCE,
  });
});

it('prices Claude Haiku 5.5 by the individual request length including cache hits', () => {
  const model = 'claude-haiku-5-5';
  const records = [100, 101].map(input_tokens => ({
    provider, requestedModel: model, usage: { input_tokens, cache_read_input_tokens: 99_900, output_tokens: 10 },
  }));
  const expected = (100 * 0.10 + 99_900 * 0.01 + 10 * 0.50 + 101 * 0.50 + 99_900 * 0.05 + 10 * 2.50) / 1_000_000;
  expect(estimateUsageCost(records).estimatedUsd).toBeCloseTo(expected, 10);
});

it('avoids guessing prices for unknown rates or inconsistent cache data and rejects invalid token counts', () => {
  expect(estimateUsageCost([{ ...record, returnedModel: 'claude-unknown' }]).estimatedUsd).toBeNull();
  expect(estimateUsageCost([{ ...record, usage: { ...record.usage, cache_creation_input_tokens: 42 } }]).estimatedUsd).toBeNull();
  expect(reportedTotalTokens({ ...record.usage, cache_read_input_tokens: -1 }, provider.adapter)).toBeNull();
  expect(reportedTotalTokens({ ...record.usage, cache_creation_input_tokens: 'missing' }, provider.adapter)).toBeNull();
  expect(estimateUsageCost([{ ...record, provider: { adapter: 'openai-compatible' } }]).estimatedUsd).toBeNull();
  expect(reportedTotalTokens({ input_tokens: 200, cache_read_input_tokens: 100, output_tokens: 30 }, 'openai-responses')).toBe(230);
});
