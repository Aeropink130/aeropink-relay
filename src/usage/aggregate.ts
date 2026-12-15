import type { UsageSample, UsageTotals } from './types.js';

function fill(current: number | null, next: number | null): number | null {
  return current ?? next;
}

export function mergeUsage(first: UsageSample, next: UsageSample): UsageSample {
  const costCurrency = first.costCurrency ?? next.costCurrency;
  return {
    ...first,
    model: first.model ?? next.model,
    inputTokens: fill(first.inputTokens, next.inputTokens),
    outputTokens: fill(first.outputTokens, next.outputTokens),
    cacheTokens: fill(first.cacheTokens, next.cacheTokens),
    reasoningTokens: fill(first.reasoningTokens, next.reasoningTokens),
    reportedTotal: fill(first.reportedTotal, next.reportedTotal),
    durationMs: fill(first.durationMs, next.durationMs),
    equivalentCost: fill(first.equivalentCost, next.equivalentCost),
    costCurrency,
    available: true,
  };
}

export function aggregateUsage(samples: UsageSample[]): UsageTotals {
  const byId = new Map<string, UsageSample>();
  let unavailableSamples = 0;
  for (const sample of samples) {
    if (!sample.available) {
      unavailableSamples += 1;
      continue;
    }
    const existing = byId.get(sample.invocationId);
    byId.set(sample.invocationId, existing ? mergeUsage(existing, sample) : sample);
  }
  const totals: UsageTotals = {
    inputTokens: 0,
    outputTokens: 0,
    cacheTokens: 0,
    reasoningTokens: 0,
    reportedTotal: 0,
    reportedCount: 0,
    derivedTotal: 0,
    equivalentCost: 0,
    costCurrency: null,
    mixedCurrency: false,
    availableSamples: byId.size,
    unavailableSamples,
  };
  for (const sample of byId.values()) {
    totals.inputTokens += sample.inputTokens ?? 0;
    totals.outputTokens += sample.outputTokens ?? 0;
    totals.cacheTokens += sample.cacheTokens ?? 0;
    totals.reasoningTokens += sample.reasoningTokens ?? 0;
    if (sample.reportedTotal !== null) {
      totals.reportedTotal += sample.reportedTotal;
      totals.reportedCount += 1;
    } else if (sample.inputTokens !== null || sample.outputTokens !== null) {
      totals.derivedTotal += (sample.inputTokens ?? 0) + (sample.outputTokens ?? 0);
    }
    if (sample.equivalentCost !== null) {
      totals.equivalentCost += sample.equivalentCost;
    }
    if (sample.costCurrency) {
      if (totals.costCurrency && totals.costCurrency !== sample.costCurrency) {
        totals.mixedCurrency = true;
      } else if (!totals.costCurrency) {
        totals.costCurrency = sample.costCurrency;
      }
    }
  }
  return totals;
}
