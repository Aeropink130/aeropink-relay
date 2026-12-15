import { applySessionEvent } from './lifecycle.js';
import type { SessionRecord } from './types.js';
import type { NormalizedHook } from '../hooks/events.js';

export interface HookApplication {
  sessions: SessionRecord[];
  matchedSessionId: string | null;
  ambiguous: boolean;
  notice: 'session_started' | 'turn_finished' | 'error' | 'grok_session_ended' | null;
}

export function matchSession(sessions: SessionRecord[], hook: NormalizedHook): { id: string | null; ambiguous: boolean } {
  const byGrok = sessions.filter((session) => hook.sessionId !== null && session.grokSessionId === hook.sessionId && !session.awaitingReconnect);
  if (byGrok.length === 1) {
    return { id: byGrok[0]!.id, ambiguous: false };
  }
  if (byGrok.length > 1) {
    return { id: null, ambiguous: true };
  }
  const active = sessions.filter((session) => !['COMPLETED', 'FAILED', 'DISCONNECTED', 'STOPPED'].includes(session.state));
  const byCwd = active.filter((session) => hook.cwd !== null && session.cwd === hook.cwd);
  if (byCwd.length === 1) {
    return { id: byCwd[0]!.id, ambiguous: false };
  }
  if (byCwd.length > 1) {
    return { id: null, ambiguous: true };
  }
  return { id: null, ambiguous: false };
}

export function applyHook(sessions: SessionRecord[], hook: NormalizedHook, now: number): HookApplication {
  const match = matchSession(sessions, hook);
  if (!match.id) {
    return { sessions, matchedSessionId: null, ambiguous: match.ambiguous, notice: null };
  }
  const current = sessions.find((session) => session.id === match.id);
  if (!current) {
    return { sessions, matchedSessionId: null, ambiguous: false, notice: null };
  }
  let next = current;
  let notice: HookApplication['notice'] = null;
  if (hook.event === 'session_start') {
    next = applySessionEvent(next, { type: 'ready' }, now).session;
    next = { ...next, grokSessionId: hook.sessionId ?? next.grokSessionId };
    notice = 'session_started';
  } else if (hook.event === 'user_prompt_submit') {
    const effect = applySessionEvent(next, { type: 'prompt_accepted' }, now);
    next = effect.session;
  } else if (hook.event === 'stop') {
    const effect = applySessionEvent(next, { type: 'turn_finished' }, now);
    next = effect.session;
    if (effect.turnCompleted) {
      notice = 'turn_finished';
    }
  } else if (hook.event === 'stop_failure') {
    next = applySessionEvent(next, { type: 'turn_failed' }, now).session;
    notice = 'error';
  } else {
    next = { ...next, grokSessionId: null, lastActivityAt: now };
    notice = 'grok_session_ended';
  }
  return {
    sessions: sessions.map((session) => (session.id === next.id ? next : session)),
    matchedSessionId: next.id,
    ambiguous: false,
    notice,
  };
}
