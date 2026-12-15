import { emptyFold, foldVisibleUpdate, foldedText } from './updates.js';

export interface TurnText {
  observe(params: unknown): void;
  text(): { available: boolean; text: string | null };
  clear(): void;
}

export function createTurnText(): TurnText {
  let folded = emptyFold();
  return {
    observe(params: unknown) {
      folded = foldVisibleUpdate(folded, params);
    },
    text() {
      return foldedText(folded);
    },
    clear() {
      folded = emptyFold();
    },
  };
}

export function stopReasonOf(result: unknown): string | null {
  if (!result || typeof result !== 'object') {
    return null;
  }
  const reason = (result as { stopReason?: unknown }).stopReason;
  return typeof reason === 'string' && reason.length > 0 && reason.length <= 80 ? reason : null;
}
