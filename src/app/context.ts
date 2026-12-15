import type { ConfigOption } from '../acp/updates.js';
import { createId } from '../core/ids.js';
import type { Binding } from '../security/authorize.js';
import type { PairingRecord } from '../security/pairing.js';
import { RateLimiter, type RatePolicy } from '../security/rate-limit.js';
import { SessionGate } from '../sessions/gate.js';
import type { DeliveryResult, InstructionRecord, SessionRecord } from '../sessions/types.js';
import type { ConversationEvent } from '../shared/events.js';
import type { InstructionOrigin } from '../shared/instructions.js';
import type { StoredPermission } from '../shared/permissions.js';
import type { Store } from '../storage/store.js';
import type { UsageSample } from '../usage/types.js';

export interface DeliveryPort {
  submit(sessionId: string, instructionId: string, text: string, origin?: InstructionOrigin): Promise<DeliveryResult>;
  cancel(sessionId: string, instructionId: string): Promise<DeliveryResult>;
  configure?(sessionId: string, instructionId: string, value: string): Promise<DeliveryResult>;
}

export interface RelayContext {
  now(): number;
  binding(): Binding | null;
  pendingBot(): { id: string; username: string } | null;
  pairing(): PairingRecord | null;
  setBinding(binding: Binding): void;
  clearBinding(): void;
  clearPairing(): void;
  recordPairingFailure(): number;
  sessions(): SessionRecord[];
  saveSession(session: SessionRecord): void;
  selection(): string | null;
  select(id: string | null): void;
  paused(): boolean;
  setPaused(value: boolean): void;
  markSeen(updateId: number): boolean;
  allow(key: string, policy: RatePolicy): boolean;
  gateHeld(sessionId: string): boolean;
  tryAcquire(sessionId: string, owner: string): boolean;
  release(sessionId: string, owner: string): void;
  releaseAll(sessionId: string): void;
  saveInstruction(row: InstructionRecord): void;
  instruction(id: string): InstructionRecord | null;
  usage(): UsageSample[];
  submit(sessionId: string, instructionId: string, text: string, origin?: InstructionOrigin): Promise<DeliveryResult>;
  cancel(sessionId: string, instructionId: string): Promise<DeliveryResult>;
  requestModel(sessionId: string, value: string): Promise<DeliveryResult>;
  appendEvent(event: ConversationEvent): ConversationEvent;
  nextSequence(sessionId: string): number;
  listEvents(sessionId: string): ConversationEvent[];
  savePermission(row: StoredPermission): void;
  permission(id: string): StoredPermission | null;
  listPermissions(): StoredPermission[];
  configOptions(sessionId: string): ConfigOption[];
  saveConfigOptions(sessionId: string, options: readonly ConfigOption[]): void;
  createId(prefix: string): string;
}

export function createRelayContext(options: {
  store: Store;
  delivery: DeliveryPort;
  now?: () => number;
  gate?: SessionGate;
  rate?: RateLimiter;
  ids?: (prefix: string) => string;
}): RelayContext {
  const gate = options.gate ?? new SessionGate();
  const rate = options.rate ?? new RateLimiter();
  const now = options.now ?? Date.now;
  const ids = options.ids ?? ((prefix: string) => createId(prefix));
  return {
    now,
    binding: () => options.store.getBinding(),
    pendingBot: () => options.store.getPendingBot(),
    pairing: () => options.store.getPairing(),
    setBinding: (binding) => options.store.setBinding(binding, now()),
    clearBinding: () => options.store.clearBinding(),
    clearPairing: () => options.store.clearPairing(),
    recordPairingFailure: () => options.store.recordPairingFailure(),
    sessions: () => options.store.listSessions(),
    saveSession: (session) => options.store.saveSession(session),
    selection: () => options.store.getSelection(),
    select: (id) => options.store.setSelection(id),
    paused: () => options.store.isPaused(),
    setPaused: (value) => options.store.setPaused(value),
    markSeen: (updateId) => options.store.markSeen(updateId, now()),
    allow: (key, policy) => rate.allow(key, now(), policy),
    gateHeld: (sessionId) => gate.isHeld(sessionId),
    tryAcquire: (sessionId, owner) => gate.tryAcquire(sessionId, owner),
    release: (sessionId, owner) => {
      gate.release(sessionId, owner);
    },
    releaseAll: (sessionId) => gate.releaseAll(sessionId),
    saveInstruction: (row) => options.store.saveInstruction(row),
    instruction: (id) => options.store.getInstruction(id),
    usage: () => options.store.listUsage(),
    submit: (sessionId, instructionId, text, origin) => options.delivery.submit(sessionId, instructionId, text, origin),
    cancel: (sessionId, instructionId) => options.delivery.cancel(sessionId, instructionId),
    requestModel: (sessionId, value) => {
      if (!options.delivery.configure) {
        return Promise.resolve({ disposition: 'rejected', reason: 'model_unavailable' });
      }
      return options.delivery.configure(sessionId, ids('i'), value);
    },
    appendEvent: (event) => options.store.appendEvent(event),
    nextSequence: (sessionId) => options.store.nextSequence(sessionId),
    listEvents: (sessionId) => options.store.listEvents(sessionId),
    savePermission: (row) => options.store.savePermission(row),
    permission: (id) => options.store.getPermission(id),
    listPermissions: () => options.store.listPermissions(),
    configOptions: (sessionId) => options.store.configOptions(sessionId),
    saveConfigOptions: (sessionId, config) => options.store.saveConfigOptions(sessionId, config),
    createId: ids,
  };
}
