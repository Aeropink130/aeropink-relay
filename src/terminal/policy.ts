import type { SessionState } from '../core/states.js';
import type { SessionMode } from '../sessions/types.js';

export interface TerminalWriteInput {
  origin: 'local' | 'remote';
  mode: SessionMode;
  exclusiveRemote: boolean;
  remoteEnabled: boolean;
  paused: boolean;
  state: SessionState;
  gateHeld: boolean;
}

export interface TerminalWriteDecision {
  allow: boolean;
  reason: string;
}

export function decideTerminalWrite(input: TerminalWriteInput): TerminalWriteDecision {
  if (input.origin === 'local') {
    if (input.mode === 'acp' || input.mode === 'shared' || input.exclusiveRemote) {
      return { allow: false, reason: 'exclusive_remote' };
    }
    return { allow: true, reason: 'local' };
  }
  if (input.mode !== 'acp' && input.mode !== 'shared') {
    return { allow: false, reason: 'interactive_unverified' };
  }
  if (!input.exclusiveRemote) {
    return { allow: false, reason: 'not_exclusive' };
  }
  if (!input.remoteEnabled) {
    return { allow: false, reason: 'remote_disabled' };
  }
  if (input.paused) {
    return { allow: false, reason: 'paused' };
  }
  if (input.state !== 'IDLE') {
    return { allow: false, reason: 'unsafe_state' };
  }
  if (input.gateHeld) {
    return { allow: false, reason: 'busy' };
  }
  return { allow: true, reason: 'remote' };
}
