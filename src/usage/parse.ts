export interface ParsedUsage {
  inputTokens: number | null;
  outputTokens: number | null;
  cacheTokens: number | null;
  reasoningTokens: number | null;
  reportedTotal: number | null;
  model: string | null;
  equivalentCost: number | null;
  costCurrency: string | null;
  invocationId: string | null;
  durationMs: number | null;
  available: boolean;
}

const EMPTY: ParsedUsage = {
  inputTokens: null,
  outputTokens: null,
  cacheTokens: null,
  reasoningTokens: null,
  reportedTotal: null,
  model: null,
  equivalentCost: null,
  costCurrency: null,
  invocationId: null,
  durationMs: null,
  available: false,
};

function asRecord(value: unknown): Record<string, unknown> | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return null;
  }
  return value as Record<string, unknown>;
}

function pickToken(source: Record<string, unknown>, keys: string[]): number | null {
  const found: number[] = [];
  for (const key of keys) {
    if (!Object.prototype.hasOwnProperty.call(source, key)) {
      continue;
    }
    const value = source[key];
    if (value === undefined || value === null) {
      continue;
    }
    if (typeof value !== 'number' || !Number.isInteger(value) || value < 0) {
      return null;
    }
    found.push(value);
  }
  if (found.length === 0) {
    return null;
  }
  const first = found[0]!;
  if (found.some((value) => value !== first)) {
    return null;
  }
  return first;
}

function pickModel(source: Record<string, unknown>): string | null {
  const value = source.model ?? source.modelId;
  if (typeof value !== 'string') {
    return null;
  }
  const trimmed = value.trim();
  if (trimmed.length === 0 || trimmed.length > 100) {
    return null;
  }
  return trimmed;
}

function pickCost(source: Record<string, unknown>): { amount: number | null; currency: string | null } {
  const nested = asRecord(source.cost);
  const amountSource = nested ? nested.amount : source.cost_usd ?? source.equivalent_cost_usd ?? source.cost;
  const currencySource = nested?.currency ?? source.cost_currency;
  const amount = typeof amountSource === 'number' && Number.isFinite(amountSource) && amountSource >= 0 ? amountSource : null;
  const currency = typeof currencySource === 'string' && /^[A-Z]{3}$/.test(currencySource) ? currencySource : null;
  return { amount, currency };
}

function pickInvocation(source: Record<string, unknown>): string | null {
  const value = source.invocation_id ?? source.invocationId ?? source.id;
  if (typeof value !== 'string') {
    return null;
  }
  const trimmed = value.trim();
  if (trimmed.length === 0 || trimmed.length > 200) {
    return null;
  }
  return trimmed;
}

function pickDuration(source: Record<string, unknown>): number | null {
  const value = source.duration_ms ?? source.durationMs;
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 0) {
    return null;
  }
  return value;
}

function fromRecord(source: Record<string, unknown>): ParsedUsage {
  const cacheCombined = pickToken(source, ['cache_tokens', 'cacheTokens', 'cached_tokens', 'cachedTokens']);
  const cacheRead = pickToken(source, ['cachedReadTokens', 'cache_read_input_tokens']);
  const cacheWrite = pickToken(source, ['cachedWriteTokens', 'cache_creation_input_tokens']);
  let cacheTokens = cacheCombined;
  if (cacheTokens === null && (cacheRead !== null || cacheWrite !== null)) {
    cacheTokens = (cacheRead ?? 0) + (cacheWrite ?? 0);
  }
  const parsed: ParsedUsage = {
    inputTokens: pickToken(source, ['input_tokens', 'inputTokens', 'prompt_tokens', 'promptTokens']),
    outputTokens: pickToken(source, ['output_tokens', 'outputTokens', 'completion_tokens', 'completionTokens']),
    cacheTokens,
    reasoningTokens: pickToken(source, ['reasoning_tokens', 'reasoningTokens', 'thoughtTokens']),
    reportedTotal: pickToken(source, ['total_tokens', 'totalTokens', 'reported_total', 'reportedTotal']),
    model: pickModel(source),
    equivalentCost: pickCost(source).amount,
    costCurrency: pickCost(source).currency,
    invocationId: pickInvocation(source),
    durationMs: pickDuration(source),
    available: false,
  };
  parsed.available = [
    parsed.inputTokens,
    parsed.outputTokens,
    parsed.cacheTokens,
    parsed.reasoningTokens,
    parsed.reportedTotal,
    parsed.equivalentCost,
  ].some((value) => value !== null);
  return parsed;
}

export function parseUsagePayload(value: unknown): ParsedUsage {
  const record = asRecord(value);
  if (!record) {
    return { ...EMPTY };
  }
  const nested = record.sessionUpdate === 'usage_update' ? record : asRecord(record.usage) ?? record;
  return fromRecord(nested);
}
