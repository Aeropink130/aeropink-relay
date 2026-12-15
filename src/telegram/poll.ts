import { TelegramRequestError } from './api.js';

export interface RawUpdate {
  update_id: number;
}

export function advanceOffset(current: number, updates: RawUpdate[]): number {
  let next = current;
  for (const update of updates) {
    if (Number.isSafeInteger(update.update_id) && update.update_id >= next) {
      next = update.update_id + 1;
    }
  }
  return next;
}

export function retryDelay(error: unknown, attempt: number): number {
  if (error instanceof TelegramRequestError && error.retryAfterSeconds !== undefined) {
    return Math.max(1, error.retryAfterSeconds) * 1000;
  }
  const exponent = Math.min(Math.max(attempt, 0), 5);
  return Math.min(30_000, 1000 * 2 ** exponent);
}

export interface PollDependencies {
  getUpdates(args: { offset: number; timeout: number; signal?: AbortSignal }): Promise<unknown[]>;
  readOffset(): number;
  writeOffset(offset: number): void;
  handle(update: unknown): Promise<void>;
  reviewBacklog?(updates: RawUpdate[]): void | Promise<void>;
  sleep(ms: number): Promise<void>;
  signal: AbortSignal;
}

function asUpdates(value: unknown[]): RawUpdate[] {
  return value.filter((item): item is RawUpdate => {
    return Boolean(item) && typeof item === 'object' && typeof (item as { update_id?: unknown }).update_id === 'number';
  });
}

export async function pollTelegram(deps: PollDependencies): Promise<void> {
  const backlog = asUpdates(await deps.getUpdates({ offset: deps.readOffset(), timeout: 0, signal: deps.signal }));
  if (deps.reviewBacklog) {
    await deps.reviewBacklog(backlog);
  }
  deps.writeOffset(advanceOffset(deps.readOffset(), backlog));
  let attempt = 0;
  while (!deps.signal.aborted) {
    const offset = deps.readOffset();
    try {
      const batch = asUpdates(await deps.getUpdates({ offset, timeout: 25, signal: deps.signal }));
      attempt = 0;
      for (const update of batch) {
        if (deps.signal.aborted) {
          return;
        }
        deps.writeOffset(advanceOffset(deps.readOffset(), [update]));
        try {
          await deps.handle(update);
        } catch {
          // The offset already advanced, so a failed handler is not executed again.
        }
      }
    } catch (error) {
      if (deps.signal.aborted) {
        return;
      }
      await deps.sleep(retryDelay(error, attempt));
      attempt += 1;
    }
  }
}
