import { describe, expect, it } from 'vitest';
import { aggregateUsage, mergeUsage } from '../src/usage/aggregate.js';
import { parseUsagePayload } from '../src/usage/parse.js';
import type { UsageSample } from '../src/usage/types.js';

function sample(overrides: Partial<UsageSample>): UsageSample {
  return {
    id: 'u1',
    sessionId: 's000000000001',
    invocationId: 'turn-1',
    model: 'grok',
    inputTokens: null,
    outputTokens: null,
    cacheTokens: null,
    reasoningTokens: null,
    reportedTotal: null,
    durationMs: null,
    equivalentCost: null,
    costCurrency: null,
    available: true,
    createdAt: 1,
    ...overrides,
  };
}

describe('usage', () => {
  it('does not treat context size as billed tokens', () => {
    const parsed = parseUsagePayload({ sessionUpdate: 'usage_update', used: 53000, size: 200000 });
    expect(parsed.available).toBe(false);
    expect(parsed.reportedTotal).toBeNull();
    expect(parsed.inputTokens).toBeNull();
  });

  it('keeps conflicting aliases empty and records cache once', () => {
    const conflict = parseUsagePayload({ input_tokens: 1, prompt_tokens: 2, output_tokens: 4 });
    expect(conflict.inputTokens).toBeNull();
    expect(conflict.outputTokens).toBe(4);
    const cache = parseUsagePayload({ cachedReadTokens: 2, cachedWriteTokens: 3, total_tokens: 9, model: 'grok-2' });
    expect(cache.cacheTokens).toBe(5);
    expect(cache.reportedTotal).toBe(9);
    expect(parseUsagePayload({ cache_tokens: 4, cachedReadTokens: 9 }).cacheTokens).toBe(4);
    expect(parseUsagePayload(null).available).toBe(false);
    expect(parseUsagePayload({ usage: { inputTokens: 3, outputTokens: 1, reasoningTokens: 8, cost_usd: 0.2, cost_currency: 'USD', invocationId: 'abc', durationMs: 10 } })).toMatchObject({
      inputTokens: 3,
      reasoningTokens: 8,
      equivalentCost: 0.2,
      invocationId: 'abc',
      available: true,
    });
  });

  it('does not add reported totals to input, output, cache or reasoning', () => {
    const totals = aggregateUsage([
      sample({ inputTokens: 10, outputTokens: 5, cacheTokens: 3, reasoningTokens: 2, reportedTotal: 15, equivalentCost: 0.1, costCurrency: 'USD' }),
      sample({ id: 'u2', invocationId: 'turn-1', inputTokens: 100, outputTokens: 100, reportedTotal: 999 }),
      sample({ id: 'u3', invocationId: 'turn-2', inputTokens: 4, outputTokens: 1 }),
      sample({ id: 'u4', invocationId: 'turn-3', available: false, inputTokens: 50 }),
      sample({ id: 'u5', invocationId: 'turn-4', equivalentCost: 0.2, costCurrency: 'EUR' }),
    ]);
    expect(totals.inputTokens).toBe(14);
    expect(totals.outputTokens).toBe(6);
    expect(totals.cacheTokens).toBe(3);
    expect(totals.reasoningTokens).toBe(2);
    expect(totals.reportedTotal).toBe(15);
    expect(totals.derivedTotal).toBe(5);
    expect(totals.reportedTotal + totals.derivedTotal).not.toBe(totals.inputTokens + totals.outputTokens + totals.reportedTotal);
    expect(totals.equivalentCost).toBeCloseTo(0.3);
    expect(totals.mixedCurrency).toBe(true);
    expect(totals.unavailableSamples).toBe(1);
    const merged = mergeUsage(sample({ inputTokens: 1, model: null }), sample({ outputTokens: 2, model: 'grok' }));
    expect(merged.inputTokens).toBe(1);
    expect(merged.outputTokens).toBe(2);
    expect(merged.model).toBe('grok');
  });
});
