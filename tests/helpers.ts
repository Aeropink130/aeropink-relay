import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { RelayContext } from '../src/app/context.js';
import { createRelayContext, type DeliveryPort } from '../src/app/context.js';
import type { SessionRecord, DeliveryResult } from '../src/sessions/types.js';
import { Store } from '../src/storage/store.js';

export function tempDirectory(): { dir: string; remove: () => void } {
  const dir = mkdtempSync(path.join(tmpdir(), 'relay-test-'));
  return {
    dir,
    remove: () => rmSync(dir, { recursive: true, force: true }),
  };
}

export function session(overrides: Partial<SessionRecord> = {}): SessionRecord {
  return {
    id: 's000000000001',
    agent: 'grok',
    mode: 'acp',
    grokSessionId: null,
    project: 'relay',
    cwd: 'C:\\work\\relay',
    pid: 100,
    model: null,
    state: 'IDLE',
    remoteEnabled: true,
    createdAt: 1,
    lastActivityAt: 1,
    turnStartedAt: null,
    turnDurationMs: null,
    lastResult: null,
    lastResultAvailable: false,
    lastResultComplete: true,
    lastResultNote: null,
    connected: true,
    awaitingReconnect: false,
    ...overrides,
  };
}

export function messageUpdate(updateId: number, text: string, userId = '42', chatId = '42', chatType = 'private'): unknown {
  return {
    update_id: updateId,
    message: {
      message_id: updateId,
      from: { id: Number(userId) },
      chat: { id: Number(chatId), type: chatType },
      text,
    },
  };
}

export function callbackUpdate(updateId: number, data: string, userId = '42', chatId = '42', chatType = 'private'): unknown {
  return {
    update_id: updateId,
    callback_query: {
      id: `cb-${updateId}`,
      data,
      from: { id: Number(userId) },
      message: { chat: { id: Number(chatId), type: chatType } },
    },
  };
}

export function openTestContext(delivery: DeliveryPort, now = 1_700_000_000_000): {
  store: Store;
  ctx: RelayContext;
  clock: { value: number };
  remove: () => void;
} {
  const { dir, remove } = tempDirectory();
  const store = Store.open(path.join(dir, 'relay.sqlite'));
  const clock = { value: now };
  let sequence = 0;
  const ctx = createRelayContext({
    store,
    delivery,
    now: () => clock.value,
    ids: (prefix) => `${prefix}${(sequence++).toString(16).padStart(12, '0')}`,
  });
  return {
    store,
    ctx,
    clock,
    remove: () => {
      store.close();
      remove();
    },
  };
}

export function acceptedDelivery(): DeliveryPort & { prompts: string[]; cancels: number } {
  const prompts: string[] = [];
  return {
    prompts,
    cancels: 0,
    async submit(_sessionId, _instructionId, text) {
      prompts.push(text);
      return { disposition: 'accepted' };
    },
    async cancel() {
      this.cancels += 1;
      return { disposition: 'accepted' };
    },
  };
}

export async function deliveryResult(result: DeliveryResult): Promise<DeliveryPort> {
  return {
    async submit() {
      return result;
    },
    async cancel() {
      return result;
    },
  };
}
