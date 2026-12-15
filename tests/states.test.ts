import { describe, expect, it } from 'vitest';
import { acceptsRemotePrompt, beginExplicitRecovery, beginReconnect, isTerminal, transition, type SessionEvent, type SessionState } from '../src/core/states.js';

const events: SessionEvent[] = [
  { type: 'ready' },
  { type: 'spawn_failed' },
  { type: 'prompt_accepted' },
  { type: 'turn_finished' },
  { type: 'turn_cancelled' },
  { type: 'turn_failed' },
  { type: 'permission_required' },
  { type: 'permission_cancelled' },
  { type: 'process_exit', code: 0, requestedStop: false },
  { type: 'process_exit', code: 1, requestedStop: false },
  { type: 'process_exit', code: null, requestedStop: false },
  { type: 'process_exit', code: 0, requestedStop: true },
  { type: 'disconnected' },
  { type: 'stop_requested' },
  { type: 'signal_lost' },
  { type: 'evidence', state: 'IDLE' },
];

describe('state machine', () => {
  it('treats a finished turn as idle and not as a completed objective', () => {
    const result = transition('RUNNING', { type: 'turn_finished' });
    expect(result.state).toBe('IDLE');
    expect(result.turnCompleted).toBe(true);
    expect(result.objectiveCompleted).toBe(false);
    expect(result.sessionEnded).toBe(false);
  });

  it('ignores a duplicate turn end', () => {
    const result = transition('IDLE', { type: 'turn_finished' });
    expect(result.state).toBe('IDLE');
    expect(result.changed).toBe(false);
    expect(result.turnCompleted).toBe(false);
    expect(result.reason).toBe('duplicate_turn_end');
  });

  it('completes the process without marking the objective done', () => {
    const result = transition('IDLE', { type: 'process_exit', code: 0, requestedStop: false });
    expect(result.state).toBe('COMPLETED');
    expect(result.objectiveCompleted).toBe(false);
    expect(result.sessionEnded).toBe(true);
  });

  it('keeps terminal states terminal', () => {
    for (const state of ['COMPLETED', 'FAILED', 'DISCONNECTED', 'STOPPED'] as const) {
      expect(isTerminal(state)).toBe(true);
      expect(transition(state, { type: 'ready' }).accepted).toBe(false);
      expect(transition(state, { type: 'ready' }).state).toBe(state);
    }
  });

  it('accepts remote prompts only while idle', () => {
    const states: SessionState[] = ['STARTING', 'IDLE', 'RUNNING', 'WAITING_PERMISSION', 'UNKNOWN'];
    expect(states.filter((state) => acceptsRemotePrompt(state))).toEqual(['IDLE']);
  });

  it('covers the operational transitions', () => {
    expect(transition('STARTING', { type: 'ready' }).state).toBe('IDLE');
    expect(transition('UNKNOWN', { type: 'ready' }).state).toBe('IDLE');
    expect(transition('IDLE', { type: 'ready' }).reason).toBe('already_ready');
    expect(transition('STARTING', { type: 'spawn_failed' }).state).toBe('FAILED');
    expect(transition('IDLE', { type: 'spawn_failed' }).state).toBe('UNKNOWN');
    expect(transition('IDLE', { type: 'prompt_accepted' }).state).toBe('RUNNING');
    expect(transition('STARTING', { type: 'prompt_accepted' }).state).toBe('RUNNING');
    expect(transition('RUNNING', { type: 'prompt_accepted' }).reason).toBe('busy');
    expect(transition('UNKNOWN', { type: 'prompt_accepted' }).accepted).toBe(false);
    expect(transition('WAITING_PERMISSION', { type: 'turn_finished' }).state).toBe('IDLE');
    expect(transition('UNKNOWN', { type: 'turn_finished' }).turnCompleted).toBe(true);
    expect(transition('STARTING', { type: 'turn_finished' }).accepted).toBe(false);
    expect(transition('RUNNING', { type: 'turn_cancelled' }).state).toBe('IDLE');
    expect(transition('WAITING_PERMISSION', { type: 'turn_cancelled' }).turnCompleted).toBe(true);
    expect(transition('IDLE', { type: 'turn_cancelled' }).reason).toBe('duplicate_cancel');
    expect(transition('STARTING', { type: 'turn_cancelled' }).accepted).toBe(false);
    expect(transition('RUNNING', { type: 'turn_failed' }).state).toBe('FAILED');
    expect(transition('RUNNING', { type: 'permission_required' }).state).toBe('WAITING_PERMISSION');
    expect(transition('WAITING_PERMISSION', { type: 'permission_required' }).reason).toBe('already_waiting');
    expect(transition('WAITING_PERMISSION', { type: 'permission_cancelled' }).state).toBe('UNKNOWN');
    expect(transition('IDLE', { type: 'permission_cancelled' }).reason).toBe('no_permission_pending');
    expect(transition('RUNNING', { type: 'process_exit', code: 2, requestedStop: false }).state).toBe('FAILED');
    expect(transition('RUNNING', { type: 'process_exit', code: null, requestedStop: false }).state).toBe('DISCONNECTED');
    expect(transition('RUNNING', { type: 'process_exit', code: 0, requestedStop: true }).state).toBe('STOPPED');
    expect(transition('IDLE', { type: 'disconnected' }).state).toBe('DISCONNECTED');
    expect(transition('IDLE', { type: 'stop_requested' }).state).toBe('STOPPED');
    expect(transition('RUNNING', { type: 'signal_lost' }).state).toBe('UNKNOWN');
    expect(transition('UNKNOWN', { type: 'evidence', state: 'RUNNING' }).state).toBe('RUNNING');
    expect(transition('IDLE', { type: 'evidence', state: 'FAILED' }).reason).toBe('evidence_ignored');
  });

  it('reopens a terminal session only through explicit recovery', () => {
    expect(beginExplicitRecovery('STOPPED')).toMatchObject({ state: 'STARTING', accepted: true, changed: true });
    expect(beginExplicitRecovery('FAILED')).toMatchObject({ state: 'STARTING', accepted: true });
    expect(beginExplicitRecovery('DISCONNECTED')).toMatchObject({ state: 'STARTING', accepted: true });
    expect(beginExplicitRecovery('COMPLETED')).toMatchObject({ state: 'STARTING', accepted: true });
    expect(beginExplicitRecovery('IDLE')).toMatchObject({ state: 'IDLE', accepted: false, reason: 'not_recoverable' });
    expect(beginExplicitRecovery('STARTING').accepted).toBe(false);
    expect(beginReconnect('DISCONNECTED').state).toBe('STARTING');
    expect(beginReconnect('IDLE').state).toBe('STARTING');
    expect(beginReconnect('UNKNOWN').state).toBe('STARTING');
    expect(beginReconnect('STARTING')).toMatchObject({ state: 'STARTING', accepted: true, changed: false, reason: 'already_starting' });
    expect(beginReconnect('STOPPED')).toMatchObject({ state: 'STOPPED', accepted: false, reason: 'recovery_required' });
    expect(beginReconnect('FAILED').reason).toBe('recovery_required');
    expect(beginReconnect('COMPLETED').reason).toBe('recovery_required');
    expect(transition('STOPPED', { type: 'ready' })).toMatchObject({ accepted: false, state: 'STOPPED' });
    expect(isTerminal('STOPPED')).toBe(true);
  });

  it('does not throw for the known event set', () => {
    for (const event of events) {
      expect(transition('STARTING', event).objectiveCompleted).toBe(false);
    }
  });
});
