export const SESSION_STATES = [
  'STARTING',
  'IDLE',
  'RUNNING',
  'WAITING_PERMISSION',
  'COMPLETED',
  'FAILED',
  'DISCONNECTED',
  'STOPPED',
  'UNKNOWN',
] as const;

export type SessionState = (typeof SESSION_STATES)[number];

export type SessionEvent =
  | { type: 'ready' }
  | { type: 'spawn_failed' }
  | { type: 'prompt_accepted' }
  | { type: 'turn_finished' }
  | { type: 'turn_cancelled' }
  | { type: 'turn_failed' }
  | { type: 'permission_required' }
  | { type: 'permission_cancelled' }
  | { type: 'process_exit'; code: number | null; requestedStop: boolean }
  | { type: 'disconnected' }
  | { type: 'stop_requested' }
  | { type: 'signal_lost' }
  | { type: 'evidence'; state: 'IDLE' | 'RUNNING' | 'FAILED' | 'DISCONNECTED' | 'STOPPED' };

export interface TransitionResult {
  state: SessionState;
  accepted: boolean;
  changed: boolean;
  turnCompleted: boolean;
  objectiveCompleted: false;
  sessionEnded: boolean;
  reason?: string;
}

const TERMINAL: ReadonlySet<SessionState> = new Set([
  'COMPLETED',
  'FAILED',
  'DISCONNECTED',
  'STOPPED',
]);

export function isTerminal(state: SessionState): boolean {
  return TERMINAL.has(state);
}

const EXPLICIT_RECOVERY: ReadonlySet<SessionState> = new Set([
  'STOPPED',
  'FAILED',
  'DISCONNECTED',
  'COMPLETED',
]);

export function beginExplicitRecovery(state: SessionState): TransitionResult {
  if (!EXPLICIT_RECOVERY.has(state)) {
    return stay(state, 'not_recoverable', false);
  }
  return move('STARTING');
}

export function beginReconnect(state: SessionState): TransitionResult {
  if (state === 'STOPPED' || state === 'FAILED' || state === 'COMPLETED') {
    return stay(state, 'recovery_required', false);
  }
  if (state === 'STARTING') {
    return stay(state, 'already_starting');
  }
  return move('STARTING');
}

export function acceptsRemotePrompt(state: SessionState): boolean {
  return state === 'IDLE';
}

function result(
  state: SessionState,
  accepted: boolean,
  changed: boolean,
  extras: Partial<Pick<TransitionResult, 'turnCompleted' | 'sessionEnded' | 'reason'>> = {},
): TransitionResult {
  return {
    state,
    accepted,
    changed,
    turnCompleted: extras.turnCompleted ?? false,
    objectiveCompleted: false,
    sessionEnded: extras.sessionEnded ?? false,
    ...(extras.reason !== undefined ? { reason: extras.reason } : {}),
  };
}

function move(state: SessionState, extras: Partial<Pick<TransitionResult, 'turnCompleted' | 'sessionEnded'>> = {}): TransitionResult {
  return result(state, true, true, extras);
}

function stay(state: SessionState, reason: string, accepted = true): TransitionResult {
  return result(state, accepted, false, { reason });
}

function ended(state: SessionState): TransitionResult {
  return move(state, { sessionEnded: true });
}

export function transition(state: SessionState, event: SessionEvent): TransitionResult {
  if (isTerminal(state)) {
    return stay(state, 'terminal', false);
  }

  switch (event.type) {
    case 'ready':
      if (state === 'STARTING' || state === 'UNKNOWN') {
        return move('IDLE');
      }
      return stay(state, 'already_ready');
    case 'spawn_failed':
      if (state === 'STARTING') {
        return move('FAILED');
      }
      return move('UNKNOWN');
    case 'prompt_accepted':
      if (state === 'IDLE' || state === 'STARTING') {
        return move('RUNNING');
      }
      if (state === 'RUNNING') {
        return stay(state, 'busy', false);
      }
      return stay(state, 'unsafe_state', false);
    case 'turn_finished':
      if (state === 'RUNNING' || state === 'WAITING_PERMISSION' || state === 'UNKNOWN') {
        return move('IDLE', { turnCompleted: true });
      }
      if (state === 'IDLE') {
        return stay(state, 'duplicate_turn_end');
      }
      return stay(state, 'illegal_turn_end', false);
    case 'turn_cancelled':
      if (state === 'RUNNING' || state === 'WAITING_PERMISSION') {
        return move('IDLE', { turnCompleted: true });
      }
      if (state === 'IDLE') {
        return stay(state, 'duplicate_cancel');
      }
      return stay(state, 'illegal_cancel', false);
    case 'turn_failed':
      return move('FAILED');
    case 'permission_required':
      if (state === 'WAITING_PERMISSION') {
        return stay(state, 'already_waiting');
      }
      return move('WAITING_PERMISSION');
    case 'permission_cancelled':
      if (state === 'WAITING_PERMISSION') {
        return move('UNKNOWN');
      }
      return stay(state, 'no_permission_pending');
    case 'process_exit':
      if (event.requestedStop) {
        return ended('STOPPED');
      }
      if (event.code === 0) {
        return ended('COMPLETED');
      }
      if (event.code === null) {
        return ended('DISCONNECTED');
      }
      return ended('FAILED');
    case 'disconnected':
      return move('DISCONNECTED', { sessionEnded: true });
    case 'stop_requested':
      return ended('STOPPED');
    case 'signal_lost':
      return move('UNKNOWN');
    case 'evidence':
      if (state === 'UNKNOWN') {
        return move(event.state);
      }
      return stay(state, 'evidence_ignored');
  }
}
