import type { Readable, Writable } from 'node:stream';
import { handleAgentRequest } from './handler.js';

export interface RpcHandlers {
  onNotification(method: string, params: unknown): void;
  onPermission(params: unknown): void;
  onClose(): void;
}

interface Pending {
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
}

export interface PromptStart {
  ok: true;
  done: Promise<unknown>;
}

export interface PromptRejected {
  ok: false;
  reason: 'busy' | 'closed' | 'write_failed';
}

export class JsonRpcPeer {
  private nextId = 0;
  private buffer = '';
  private closed = false;
  private promptOpen = false;
  private readonly pending = new Map<number, Pending>();

  constructor(
    private readonly input: Readable,
    private readonly output: Writable,
    private readonly handlers: RpcHandlers,
  ) {
    input.setEncoding('utf8');
    input.on('data', (chunk: string) => {
      this.push(chunk);
    });
    input.on('end', () => {
      this.failAll();
    });
    input.on('close', () => {
      this.failAll();
    });
    input.on('error', () => {
      this.failAll();
    });
    output.on('error', () => {
      this.failAll();
    });
  }

  beginPrompt(sessionId: string, text: string): PromptStart | PromptRejected {
    if (this.closed || this.output.destroyed) {
      return { ok: false, reason: 'closed' };
    }
    if (this.promptOpen) {
      return { ok: false, reason: 'busy' };
    }
    this.promptOpen = true;
    const id = ++this.nextId;
    const done = new Promise<unknown>((resolve, reject) => {
      this.pending.set(id, {
        resolve: (value) => {
          this.promptOpen = false;
          resolve(value);
        },
        reject: (error) => {
          this.promptOpen = false;
          reject(error);
        },
      });
    });
    const payload = {
      jsonrpc: '2.0',
      id,
      method: 'session/prompt',
      params: {
        sessionId,
        prompt: [{ type: 'text', text }],
      },
    };
    try {
      const written = this.output.write(`${JSON.stringify(payload)}\n`);
      if (written === false && this.output.destroyed) {
        throw new Error('write_failed');
      }
    } catch {
      this.pending.delete(id);
      this.promptOpen = false;
      return { ok: false, reason: 'write_failed' };
    }
    return { ok: true, done };
  }

  notify(method: string, params: unknown): boolean {
    if (this.closed || this.output.destroyed) {
      return false;
    }
    try {
      this.output.write(`${JSON.stringify({ jsonrpc: '2.0', method, params })}\n`);
      return true;
    } catch {
      return false;
    }
  }

  request(method: string, params: unknown): Promise<unknown> {
    if (this.closed || this.output.destroyed) {
      return Promise.reject(new Error('closed'));
    }
    const id = ++this.nextId;
    let rejectPending: (error: Error) => void = () => undefined;
    const promise = new Promise<unknown>((resolve, reject) => {
      rejectPending = reject;
      this.pending.set(id, { resolve, reject });
    });
    try {
      this.output.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
    } catch (error) {
      this.pending.delete(id);
      rejectPending(error instanceof Error ? error : new Error('write_failed'));
    }
    return promise;
  }

  private push(chunk: string): void {
    this.buffer += chunk;
    if (this.buffer.length > 2_000_000) {
      this.buffer = '';
      this.failAll();
      return;
    }
    let newline = this.buffer.indexOf('\n');
    while (newline >= 0) {
      const line = this.buffer.slice(0, newline).replace(/\r$/, '');
      this.buffer = this.buffer.slice(newline + 1);
      if (line.trim().length > 0) {
        this.handleLine(line);
      }
      newline = this.buffer.indexOf('\n');
    }
  }

  private handleLine(line: string): void {
    let message: unknown;
    try {
      message = JSON.parse(line);
    } catch {
      return;
    }
    if (!message || typeof message !== 'object') {
      return;
    }
    const record = message as { id?: unknown; method?: unknown; params?: unknown; result?: unknown; error?: unknown };
    const hasId = typeof record.id === 'number' || typeof record.id === 'string';
    if (typeof record.method === 'string' && hasId) {
      const decision = handleAgentRequest(record.method);
      if (decision.permission) {
        this.handlers.onPermission(record.params ?? null);
      }
      this.reply(record.id, decision.result, decision.error);
      return;
    }
    if (typeof record.method === 'string') {
      this.handlers.onNotification(record.method, record.params ?? null);
      return;
    }
    if (typeof record.id === 'number') {
      const pending = this.pending.get(record.id);
      if (!pending) {
        return;
      }
      this.pending.delete(record.id);
      if (record.error) {
        pending.reject(new Error('rpc_error'));
        return;
      }
      pending.resolve(record.result);
    }
  }

  private reply(id: unknown, result: unknown, error: { code: number; message: string } | undefined): void {
    const message = error
      ? { jsonrpc: '2.0', id, error }
      : { jsonrpc: '2.0', id, result };
    try {
      this.output.write(`${JSON.stringify(message)}\n`);
    } catch {
      this.failAll();
    }
  }

  private failAll(): void {
    if (this.closed) {
      return;
    }
    this.closed = true;
    this.promptOpen = false;
    for (const pending of this.pending.values()) {
      pending.reject(new Error('closed'));
    }
    this.pending.clear();
    this.handlers.onClose();
  }
}
