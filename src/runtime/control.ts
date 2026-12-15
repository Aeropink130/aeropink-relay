import net from 'node:net';
import { createFrameParser, encodeMessage } from '../coordinator/frame.js';

export type ControlStop =
  | { status: 'closed' }
  | { status: 'error'; message: string }
  | { status: 'cancelled' };

export type ControlResult = { status: 'message'; message: unknown } | ControlStop;

export class ControlWaitError extends Error {
  constructor(
    readonly kind: 'closed' | 'timeout' | 'error',
    message: string,
  ) {
    super(message);
    this.name = 'ControlWaitError';
  }
}

interface Waiter {
  resolve: (message: unknown) => void;
  reject: (failure: Exclude<ControlStop, { status: 'cancelled' }>) => void;
  clear: () => void;
}

export interface ControlSocket {
  setEncoding(encoding: BufferEncoding): void;
  on(event: 'data', listener: (chunk: string) => void): void;
  on(event: 'close', listener: () => void): void;
  on(event: 'error', listener: (error: Error) => void): void;
  write(data: string): boolean;
  destroy(): void;
}

export function asControlSocket(socket: net.Socket): ControlSocket {
  return socket as ControlSocket;
}

/**
 * Local IPC channel. `receive` waits until a frame, a close, an error, or cancellation.
 * Inactivity does not settle it and does not arm a timer.
 * `next` is only for the short handshake, where a timeout is a distinct failure.
 */
export class ControlChannel {
  private readonly queued: unknown[] = [];
  private readonly waiters: Waiter[] = [];
  private terminal: { status: 'closed' } | { status: 'error'; message: string } | null = null;

  constructor(private readonly socket: ControlSocket) {
    socket.setEncoding('utf8');
    socket.on('data', createFrameParser((message) => {
      const waiter = this.waiters.shift();
      if (waiter) {
        waiter.clear();
        waiter.resolve(message);
      } else {
        this.queued.push(message);
      }
    }, () => {
      this.fail('error', 'invalid_frame');
    }));
    socket.on('error', (error: Error) => {
      const message = error instanceof Error && error.message.length > 0 ? error.message : 'error';
      this.fail('error', message);
    });
    socket.on('close', () => {
      this.fail('closed', 'closed');
    });
  }

  isOpen(): boolean {
    return this.terminal === null;
  }

  send(message: unknown): void {
    if (this.terminal) {
      return;
    }
    this.socket.write(encodeMessage(message));
  }

  receive(signal: AbortSignal): Promise<ControlResult> {
    if (signal.aborted) {
      return Promise.resolve({ status: 'cancelled' });
    }
    if (this.terminal) {
      return Promise.resolve(this.terminal);
    }
    const queued = this.queued.shift();
    if (queued !== undefined) {
      return Promise.resolve({ status: 'message', message: queued });
    }
    return new Promise((resolve) => {
      let settled = false;
      const finish = (result: ControlResult): void => {
        if (settled) {
          return;
        }
        settled = true;
        signal.removeEventListener('abort', onAbort);
        resolve(result);
      };
      const waiter: Waiter = {
        resolve: (message) => finish({ status: 'message', message }),
        reject: (failure) => finish(failure),
        clear: () => signal.removeEventListener('abort', onAbort),
      };
      const onAbort = (): void => {
        const index = this.waiters.indexOf(waiter);
        if (index >= 0) {
          this.waiters.splice(index, 1);
        }
        finish({ status: 'cancelled' });
      };
      signal.addEventListener('abort', onAbort);
      this.waiters.push(waiter);
      if (signal.aborted) {
        onAbort();
      }
    });
  }

  next(timeoutMs: number): Promise<unknown> {
    if (this.terminal) {
      return Promise.reject(toWaitError(this.terminal));
    }
    const queued = this.queued.shift();
    if (queued !== undefined) {
      return Promise.resolve(queued);
    }
    return new Promise((resolve, reject) => {
      let settled = false;
      const timer = setTimeout(() => {
        if (settled) {
          return;
        }
        settled = true;
        const index = this.waiters.indexOf(waiter);
        if (index >= 0) {
          this.waiters.splice(index, 1);
        }
        reject(new ControlWaitError('timeout', 'El coordinador no respondió.'));
      }, timeoutMs);
      const waiter: Waiter = {
        resolve: (message) => {
          if (settled) {
            return;
          }
          settled = true;
          clearTimeout(timer);
          resolve(message);
        },
        reject: (failure) => {
          if (settled) {
            return;
          }
          settled = true;
          clearTimeout(timer);
          reject(toWaitError(failure));
        },
        clear: () => clearTimeout(timer),
      };
      this.waiters.push(waiter);
    });
  }

  close(): void {
    this.fail('closed', 'closed');
    this.socket.destroy();
  }

  private fail(status: 'closed' | 'error', message: string): void {
    if (this.terminal) {
      return;
    }
    this.terminal = status === 'closed' ? { status } : { status, message };
    const pending = this.waiters.splice(0);
    for (const waiter of pending) {
      waiter.clear();
      waiter.reject(this.terminal);
    }
  }
}

function toWaitError(failure: { status: 'closed' } | { status: 'error'; message: string }): ControlWaitError {
  if (failure.status === 'error') {
    return new ControlWaitError('error', failure.message);
  }
  return new ControlWaitError('closed', 'closed');
}

export async function readControls(
  channel: ControlChannel,
  onMessage: (message: unknown) => void,
  signal: AbortSignal,
): Promise<ControlStop> {
  while (!signal.aborted) {
    const result = await channel.receive(signal);
    if (result.status === 'message') {
      try {
        onMessage(result.message);
      } catch {
        // One bad handler must not stop the receiver.
      }
      continue;
    }
    return result;
  }
  return { status: 'cancelled' };
}
