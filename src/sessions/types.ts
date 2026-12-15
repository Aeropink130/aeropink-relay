import type { SessionState } from '../core/states.js';

import type { DeliveryState, ExecutionState, InstructionOrigin } from '../shared/instructions.js';

export type SessionMode = 'interactive' | 'acp' | 'shared';

export interface SessionRecord {
  id: string;
  agent: 'grok';
  mode: SessionMode;
  grokSessionId: string | null;
  project: string;
  cwd: string;
  pid: number | null;
  model: string | null;
  state: SessionState;
  remoteEnabled: boolean;
  createdAt: number;
  lastActivityAt: number;
  turnStartedAt: number | null;
  turnDurationMs: number | null;
  lastResult: string | null;
  lastResultAvailable: boolean;
  lastResultComplete: boolean;
  lastResultNote: string | null;
  connected: boolean;
  awaitingReconnect: boolean;
}

export type InstructionState = 'queued' | 'sending' | 'accepted' | 'rejected' | 'uncertain' | 'completed';

export interface InstructionRecord {
  id: string;
  sessionId: string | null;
  updateId: number | null;
  body: string;
  state: InstructionState;
  reason: string | null;
  createdAt: number;
  updatedAt: number;
  origin?: InstructionOrigin;
  receivedAt?: number;
  deliveryState?: DeliveryState;
  executionState?: ExecutionState;
}

export type DeliveryDisposition = 'accepted' | 'rejected' | 'uncertain';

export interface DeliveryResult {
  disposition: DeliveryDisposition;
  reason?: string;
}
