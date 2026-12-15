import type { SessionState } from '../core/states.js';
import type { InstructionValidation } from '../security/instruction.js';
import type { SessionMode } from './types.js';

export interface PromptTarget {
  id: string;
  mode: SessionMode;
  state: SessionState;
  remoteEnabled: boolean;
  connected: boolean;
}

export type RouteReason =
  | 'paused'
  | 'not_selected'
  | 'session_missing'
  | 'ambiguous'
  | 'invalid_instruction'
  | 'interactive_unverified'
  | 'remote_disabled'
  | 'disconnected'
  | 'unsafe_state'
  | 'busy'
  | 'not_running'
  | 'rate_limited'
  | 'not_shared';

export type RouteDecision =
  | { ok: true; sessionId: string; text: string }
  | { ok: false; reason: RouteReason; detail?: string };

export function decidePrompt(input: {
  paused: boolean;
  selectedId: string | null;
  sessions: PromptTarget[];
  instruction: InstructionValidation;
  gateHeld: boolean;
}): RouteDecision {
  if (input.paused) {
    return { ok: false, reason: 'paused' };
  }
  if (!input.selectedId) {
    return { ok: false, reason: 'not_selected' };
  }
  const matches = input.sessions.filter((session) => session.id === input.selectedId);
  if (matches.length > 1) {
    return { ok: false, reason: 'ambiguous' };
  }
  const session = matches[0];
  if (!session) {
    return { ok: false, reason: 'session_missing' };
  }
  if (!input.instruction.ok) {
    return { ok: false, reason: 'invalid_instruction', detail: input.instruction.reason };
  }
  if (session.mode !== 'acp' && session.mode !== 'shared') {
    return { ok: false, reason: 'interactive_unverified' };
  }
  if (!session.remoteEnabled) {
    return { ok: false, reason: 'remote_disabled' };
  }
  if (!session.connected) {
    return { ok: false, reason: 'disconnected' };
  }
  if (session.state !== 'IDLE') {
    return { ok: false, reason: 'unsafe_state', detail: session.state };
  }
  if (input.gateHeld) {
    return { ok: false, reason: 'busy' };
  }
  return { ok: true, sessionId: session.id, text: input.instruction.text };
}

export function decideStop(input: {
  selectedId: string | null;
  sessions: PromptTarget[];
}): RouteDecision {
  if (!input.selectedId) {
    return { ok: false, reason: 'not_selected' };
  }
  const matches = input.sessions.filter((session) => session.id === input.selectedId);
  if (matches.length > 1) {
    return { ok: false, reason: 'ambiguous' };
  }
  const session = matches[0];
  if (!session) {
    return { ok: false, reason: 'session_missing' };
  }
  if (session.mode !== 'acp' && session.mode !== 'shared') {
    return { ok: false, reason: 'interactive_unverified' };
  }
  if (!session.connected) {
    return { ok: false, reason: 'disconnected' };
  }
  if (session.state !== 'RUNNING' && session.state !== 'WAITING_PERMISSION') {
    return { ok: false, reason: 'not_running', detail: session.state };
  }
  return { ok: true, sessionId: session.id, text: '' };
}
