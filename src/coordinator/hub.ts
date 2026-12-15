import type { DeliveryResult } from '../sessions/types.js';

interface Waiter {
  sessionId: string;
  finish: (result: DeliveryResult) => void;
}

export interface DeliveryNotice {
  event: 'delivery_timeout' | 'delivery_uncertain' | 'delivery_rejected';
  sessionId: string;
  instructionId: string;
  reason?: string;
}

export class ConnectionHub {
  private readonly sockets = new Map<string, { send(message: unknown): void }>();
  private readonly watchers = new Map<string, Set<(message: unknown) => void>>();
  private readonly waiters = new Map<string, Waiter>();

  constructor(
    private readonly timeoutMs = 10_000,
    private readonly observe?: (notice: DeliveryNotice) => void,
  ) {}

  attach(sessionId: string, send: (message: unknown) => void): void {
    this.sockets.set(sessionId, { send });
  }

  detach(sessionId: string): void {
    this.sockets.delete(sessionId);
    for (const [instructionId, waiter] of [...this.waiters]) {
      if (waiter.sessionId === sessionId) {
        waiter.finish({ disposition: 'uncertain', reason: 'disconnected' });
      }
    }
  }

  request(sessionId: string, instructionId: string, message: unknown): Promise<DeliveryResult> {
    const socket = this.sockets.get(sessionId);
    if (!socket) {
      const rejected: DeliveryResult = { disposition: 'rejected', reason: 'disconnected' };
      this.emit(sessionId, instructionId, rejected);
      return Promise.resolve(rejected);
    }
    const existing = this.waiters.get(instructionId);
    if (existing) {
      const uncertain: DeliveryResult = { disposition: 'uncertain', reason: 'in_flight' };
      this.emit(existing.sessionId, instructionId, uncertain);
      return Promise.resolve(uncertain);
    }
    return new Promise((resolve) => {
      let settled = false;
      let timer: NodeJS.Timeout | undefined;
      const finish = (result: DeliveryResult): void => {
        if (settled) {
          return;
        }
        settled = true;
        if (timer) {
          clearTimeout(timer);
        }
        this.waiters.delete(instructionId);
        resolve(result);
        this.emit(sessionId, instructionId, result);
      };
      timer = setTimeout(() => {
        finish({ disposition: 'uncertain', reason: 'timeout' });
      }, this.timeoutMs);
      this.waiters.set(instructionId, { sessionId, finish });
      try {
        socket.send(message);
      } catch {
        finish({ disposition: 'uncertain', reason: 'write_failed' });
      }
    });
  }

  has(sessionId: string): boolean {
    return this.sockets.has(sessionId);
  }

  liveIds(): string[] {
    return [...this.sockets.keys()];
  }

  send(sessionId: string, message: unknown): boolean {
    const socket = this.sockets.get(sessionId);
    if (!socket) {
      return false;
    }
    try {
      socket.send(message);
      return true;
    } catch {
      return false;
    }
  }

  watch(sessionId: string, send: (message: unknown) => void): void {
    const current = this.watchers.get(sessionId) ?? new Set<(message: unknown) => void>();
    current.add(send);
    this.watchers.set(sessionId, current);
  }

  unwatch(sessionId: string, send: (message: unknown) => void): void {
    const current = this.watchers.get(sessionId);
    if (!current) {
      return;
    }
    current.delete(send);
    if (current.size === 0) {
      this.watchers.delete(sessionId);
    }
  }

  feed(sessionId: string, message: unknown): void {
    const current = this.watchers.get(sessionId);
    if (!current) {
      return;
    }
    for (const send of current) {
      try {
        send(message);
      } catch {
        // A watcher failure does not change the owner or the stored history.
      }
    }
  }

  ack(sessionId: string, instructionId: string, result: DeliveryResult): boolean {
    const waiter = this.waiters.get(instructionId);
    if (!waiter || waiter.sessionId !== sessionId) {
      return false;
    }
    waiter.finish(result);
    return true;
  }

  private emit(sessionId: string, instructionId: string, result: DeliveryResult): void {
    if (!this.observe || result.disposition === 'accepted') {
      return;
    }
    const event = result.disposition === 'uncertain' && result.reason === 'timeout'
      ? 'delivery_timeout'
      : result.disposition === 'uncertain'
        ? 'delivery_uncertain'
        : 'delivery_rejected';
    try {
      this.observe({
        event,
        sessionId,
        instructionId,
        ...(result.reason ? { reason: result.reason } : {}),
      });
    } catch {
      // Observability must not change the delivery result.
    }
  }
}
