export interface UsageSample {
  id: string;
  sessionId: string | null;
  invocationId: string;
  model: string | null;
  inputTokens: number | null;
  outputTokens: number | null;
  cacheTokens: number | null;
  reasoningTokens: number | null;
  reportedTotal: number | null;
  durationMs: number | null;
  equivalentCost: number | null;
  costCurrency: string | null;
  available: boolean;
  createdAt: number;
}

export interface UsageTotals {
  inputTokens: number;
  outputTokens: number;
  cacheTokens: number;
  reasoningTokens: number;
  reportedTotal: number;
  reportedCount: number;
  derivedTotal: number;
  equivalentCost: number;
  costCurrency: string | null;
  mixedCurrency: boolean;
  availableSamples: number;
  unavailableSamples: number;
}
