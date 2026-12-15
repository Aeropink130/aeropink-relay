import { describe, expect, it } from 'vitest';
import { SessionGate } from '../src/sessions/gate.js';
import { decidePrompt, decideStop } from '../src/sessions/route.js';
import { applySessionEvent, projectLabel, rememberResult } from '../src/sessions/lifecycle.js';
import { applyHook, matchSession } from '../src/sessions/hooks.js';
import type { HeartbeatReport } from '../src/sessions/availability.js';
import { heartbeatRecovery, recoverAfterRestart, sessionsPastReconnectGrace } from '../src/sessions/recover.js';
import { validateInstruction } from '../src/security/instruction.js';
import { session } from './helpers.js';

const target = session();

describe('session gate', () => {
  it('allows one writer and rejects a second', () => {
    const gate = new SessionGate();
    expect(gate.tryAcquire('s000000000001', 'a')).toBe(true);
    expect(gate.tryAcquire('s000000000001', 'a')).toBe(false);
    expect(gate.tryAcquire('s000000000001', 'b')).toBe(false);
    expect(gate.isHeld('s000000000001')).toBe(true);
    expect(gate.release('s000000000001', 'b')).toBe(false);
    expect(gate.release('s000000000001', 'a')).toBe(true);
    expect(gate.owner('s000000000001')).toBeUndefined();
    gate.tryAcquire('s000000000001', 'c');
    gate.releaseAll('s000000000001');
    expect(gate.isHeld('s000000000001')).toBe(false);
  });
});

describe('routing', () => {
  const base = {
    paused: false,
    selectedId: target.id,
    sessions: [{ id: target.id, mode: target.mode, state: target.state, remoteEnabled: true, connected: true }],
    instruction: validateInstruction('Continúa con la prueba.'),
    gateHeld: false,
  };

  it('routes one selected ACP session and rejects the others', () => {
    expect(decidePrompt(base)).toMatchObject({ ok: true, sessionId: target.id });
    expect(decidePrompt({ ...base, paused: true })).toMatchObject({ reason: 'paused' });
    expect(decidePrompt({ ...base, selectedId: null })).toMatchObject({ reason: 'not_selected' });
    expect(decidePrompt({ ...base, sessions: [base.sessions[0]!, base.sessions[0]!] })).toMatchObject({ reason: 'ambiguous' });
    expect(decidePrompt({ ...base, selectedId: 's000000000099' })).toMatchObject({ reason: 'session_missing' });
    expect(decidePrompt({ ...base, instruction: validateInstruction('   ') })).toMatchObject({ reason: 'invalid_instruction' });
    expect(decidePrompt({ ...base, sessions: [{ ...base.sessions[0]!, mode: 'interactive' }] })).toMatchObject({ reason: 'interactive_unverified' });
    expect(decidePrompt({ ...base, sessions: [{ ...base.sessions[0]!, remoteEnabled: false }] })).toMatchObject({ reason: 'remote_disabled' });
    expect(decidePrompt({ ...base, sessions: [{ ...base.sessions[0]!, connected: false }] })).toMatchObject({ reason: 'disconnected' });
    expect(decidePrompt({ ...base, sessions: [{ ...base.sessions[0]!, state: 'UNKNOWN' }] })).toMatchObject({ reason: 'unsafe_state' });
    expect(decidePrompt({ ...base, sessions: [{ ...base.sessions[0]!, state: 'RUNNING' }] })).toMatchObject({ reason: 'unsafe_state' });
    expect(decidePrompt({ ...base, gateHeld: true })).toMatchObject({ reason: 'busy' });
  });

  it('stops only a connected ACP turn that is running', () => {
    expect(decideStop({ selectedId: null, sessions: base.sessions })).toMatchObject({ reason: 'not_selected' });
    expect(decideStop({ selectedId: target.id, sessions: [base.sessions[0]!, base.sessions[0]!] })).toMatchObject({ reason: 'ambiguous' });
    expect(decideStop({ selectedId: 's000000000099', sessions: base.sessions })).toMatchObject({ reason: 'session_missing' });
    expect(decideStop({ selectedId: target.id, sessions: [{ ...base.sessions[0]!, mode: 'interactive', state: 'RUNNING' }] })).toMatchObject({ reason: 'interactive_unverified' });
    expect(decideStop({ selectedId: target.id, sessions: [{ ...base.sessions[0]!, connected: false, state: 'RUNNING' }] })).toMatchObject({ reason: 'disconnected' });
    expect(decideStop({ selectedId: target.id, sessions: base.sessions })).toMatchObject({ reason: 'not_running' });
    expect(decideStop({ selectedId: target.id, sessions: [{ ...base.sessions[0]!, state: 'RUNNING' }] }).ok).toBe(true);
    expect(decideStop({ selectedId: target.id, sessions: [{ ...base.sessions[0]!, state: 'WAITING_PERMISSION' }] }).ok).toBe(true);
  });
});

describe('lifecycle and hooks', () => {
  it('records turn duration without completing the objective', () => {
    const running = applySessionEvent(session({ state: 'IDLE' }), { type: 'prompt_accepted' }, 1_000);
    expect(running.session.state).toBe('RUNNING');
    expect(running.session.turnStartedAt).toBe(1_000);
    const duplicate = applySessionEvent(running.session, { type: 'prompt_accepted' }, 5_000);
    expect(duplicate.session.turnStartedAt).toBe(1_000);
    const finished = applySessionEvent(running.session, { type: 'turn_finished' }, 4_000);
    expect(finished.session.state).toBe('IDLE');
    expect(finished.turnCompleted).toBe(true);
    expect(finished.session.turnDurationMs).toBe(3_000);
    expect(finished.session.state).not.toBe('COMPLETED');
  });

  it('does not invent a result', () => {
    expect(rememberResult(session(), false, 'texto', 'grok-test', 10).lastResultAvailable).toBe(false);
    expect(rememberResult(session(), true, '   ', null, 10).lastResult).toBeNull();
    expect(rememberResult(session(), true, 'listo', 'grok-2', 10)).toMatchObject({ lastResult: 'listo', model: 'grok-2' });
    expect(projectLabel('C:\\work\\relay', 'aeropink-relay')).toBe('aeropink-relay');
    expect(projectLabel('C:\\work\\relay', null)).toBe('relay');
  });

  it('routes a hook to one session and does not treat stop as completion', () => {
    const sessions = [
      session(),
      session({ id: 's000000000002', cwd: 'C:\\other', project: 'other' }),
    ];
    const start = applyHook(sessions, { event: 'session_start', sessionId: 'grok-1', cwd: 'C:\\work\\relay' }, 50);
    expect(start.matchedSessionId).toBe(sessions[0]!.id);
    expect(start.sessions[0]?.grokSessionId).toBe('grok-1');
    expect(start.notice).toBe('session_started');
    const prompted = applyHook(start.sessions, { event: 'user_prompt_submit', sessionId: 'grok-1', cwd: 'C:\\work\\relay' }, 60);
    expect(prompted.sessions[0]?.state).toBe('RUNNING');
    expect(prompted.notice).toBeNull();
    const stopped = applyHook(prompted.sessions, { event: 'stop', sessionId: 'grok-1', cwd: 'C:\\work\\relay' }, 90);
    expect(stopped.sessions[0]?.state).toBe('IDLE');
    expect(stopped.notice).toBe('turn_finished');
    const failed = applyHook(stopped.sessions, { event: 'stop_failure', sessionId: 'grok-1', cwd: 'C:\\work\\relay' }, 100);
    expect(failed.sessions[0]?.state).toBe('FAILED');
    const ended = applyHook([session({ state: 'IDLE', grokSessionId: 'grok-1' })], { event: 'session_end', sessionId: 'grok-1', cwd: 'C:\\work\\relay' }, 110);
    expect(ended.notice).toBe('grok_session_ended');
    expect(ended.sessions[0]?.state).toBe('IDLE');
    const ambiguous = matchSession([
      session(),
      session({ id: 's000000000002' }),
    ], { event: 'stop', sessionId: null, cwd: 'C:\\work\\relay' });
    expect(ambiguous.ambiguous).toBe(true);
    expect(applyHook([session(), session({ id: 's000000000002' })], { event: 'stop', sessionId: null, cwd: 'C:\\work\\relay' }, 1).matchedSessionId).toBeNull();
  });
});

describe('restart recovery', () => {
  it('does not leave a queued or in-flight instruction runnable', () => {
    const recovered = recoverAfterRestart(
      [session({ state: 'RUNNING', connected: true }), session({ state: 'COMPLETED' })],
      [
        { id: 'i1', sessionId: session().id, updateId: 1, body: 'a', state: 'queued', reason: null, createdAt: 1, updatedAt: 1 },
        { id: 'i2', sessionId: session().id, updateId: 2, body: 'b', state: 'sending', reason: null, createdAt: 1, updatedAt: 1 },
        { id: 'i3', sessionId: session().id, updateId: 3, body: 'c', state: 'accepted', reason: null, createdAt: 1, updatedAt: 1 },
        { id: 'i4', sessionId: session().id, updateId: 4, body: 'd', state: 'completed', reason: null, createdAt: 1, updatedAt: 1 },
      ],
      500,
    );
    expect(recovered.instructions.map((item) => item.state)).toEqual(['rejected', 'uncertain', 'uncertain', 'completed']);
    expect(recovered.sessions[0]?.awaitingReconnect).toBe(true);
    expect(recovered.sessions[0]?.connected).toBe(false);
    expect(recovered.sessions[1]?.state).toBe('COMPLETED');
    expect(sessionsPastReconnectGrace(recovered.sessions, 500 + 20_001, 20_000)).toEqual([session().id]);
    const idle = beat();
    expect(heartbeatRecovery(session({ state: 'UNKNOWN', connected: true }), beat({ receiverAlive: false, state: 'IDLE' }))).toBeNull();
    expect(heartbeatRecovery(session({ state: 'UNKNOWN', connected: true }), idle)).toMatchObject({ type: 'evidence', state: 'IDLE' });
    expect(heartbeatRecovery(session({ state: 'UNKNOWN', connected: true }), beat({ state: 'RUNNING', promptOpen: true, localState: 'RUNNING' }))).toMatchObject({ state: 'RUNNING' });
    expect(heartbeatRecovery(session({ state: 'IDLE', connected: true }), idle)).toBeNull();
    expect(heartbeatRecovery(session({ state: 'UNKNOWN', connected: false }), idle)).toBeNull();
    expect(heartbeatRecovery(session({ state: 'UNKNOWN', connected: true }), idle, true)).toBeNull();
  });
});

function beat(overrides: Partial<HeartbeatReport> = {}): HeartbeatReport {
  return {
    state: 'IDLE',
    promptOpen: false,
    processAlive: true,
    ipcConnected: true,
    receiverAlive: true,
    agentTransportOpen: true,
    localState: 'IDLE',
    uncertainDelivery: false,
    ...overrides,
  };
}
