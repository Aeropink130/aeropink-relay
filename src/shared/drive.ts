import type { ExecutionState } from './instructions.js';
import { stopReasonOf } from '../acp/result.js';

export interface TurnPhase {
  phase: 'idle' | 'running' | 'failed';
  execution: ExecutionState;
  cancelRequested: boolean;
  idleAnnounced: boolean;
}

export function idleTurn(): TurnPhase {
  return { phase: 'idle', execution: 'none', cancelRequested: false, idleAnnounced: false };
}

export function promptAccepted(phase: TurnPhase): TurnPhase {
  if (phase.phase === 'running') {
    return phase;
  }
  return { phase: 'running', execution: 'running', cancelRequested: false, idleAnnounced: false };
}

export function cancelRequested(phase: TurnPhase): TurnPhase {
  if (phase.phase !== 'running') {
    return phase;
  }
  return { ...phase, execution: 'cancel_requested', cancelRequested: true, idleAnnounced: false };
}

export function settleTurn(phase: TurnPhase, result: unknown, failed: boolean): TurnPhase {
  if (failed) {
    return { phase: 'failed', execution: 'failed', cancelRequested: phase.cancelRequested, idleAnnounced: false };
  }
  if (phase.phase !== 'running') {
    return phase;
  }
  const reason = stopReasonOf(result);
  if (reason === 'cancelled') {
    return { phase: 'idle', execution: 'cancelled', cancelRequested: true, idleAnnounced: true };
  }
  if (reason === 'max_tokens' || reason === 'max_output_tokens' || reason === 'length') {
    return { phase: 'idle', execution: 'limit', cancelRequested: phase.cancelRequested, idleAnnounced: true };
  }
  if (phase.cancelRequested) {
    return { phase: 'idle', execution: 'cancel_requested', cancelRequested: true, idleAnnounced: true };
  }
  if (reason && reason !== 'end_turn') {
    return { phase: 'idle', execution: 'uncertain', cancelRequested: false, idleAnnounced: true };
  }
  return { phase: 'idle', execution: 'finished', cancelRequested: false, idleAnnounced: true };
}

export type TurnOutcome = 'finished' | 'failed' | 'cancelled' | 'cancel_requested' | 'limit' | 'uncertain';

export function outcomeOf(phase: TurnPhase): TurnOutcome | null {
  if (!phase.idleAnnounced && phase.phase !== 'failed') {
    return null;
  }
  if (phase.execution === 'cancelled') {
    return 'cancelled';
  }
  if (phase.execution === 'cancel_requested') {
    return 'cancel_requested';
  }
  if (phase.execution === 'limit') {
    return 'limit';
  }
  if (phase.execution === 'uncertain') {
    return 'uncertain';
  }
  if (phase.execution === 'failed') {
    return 'failed';
  }
  if (phase.execution === 'finished') {
    return 'finished';
  }
  return null;
}
