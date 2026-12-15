import { transition, type SessionEvent } from '../core/states.js';
import { boundUtf8, incompletenessNote, MAX_RESPONSE_UTF8 } from '../shared/limits.js';
import type { SessionRecord } from './types.js';

export interface LifecycleEffect {
  session: SessionRecord;
  accepted: boolean;
  changed: boolean;
  turnCompleted: boolean;
  sessionEnded: boolean;
  reason?: string;
}

export function applySessionEvent(session: SessionRecord, event: SessionEvent, now: number): LifecycleEffect {
  const next = transition(session.state, event);
  let turnStartedAt = session.turnStartedAt;
  let turnDurationMs = session.turnDurationMs;
  if (event.type === 'prompt_accepted' && next.changed && next.state === 'RUNNING') {
    turnStartedAt = now;
    turnDurationMs = null;
  }
  if (next.turnCompleted && turnStartedAt !== null) {
    turnDurationMs = Math.max(0, now - turnStartedAt);
    turnStartedAt = null;
  }
  const updated: SessionRecord = {
    ...session,
    state: next.state,
    lastActivityAt: now,
    turnStartedAt,
    turnDurationMs,
    connected: next.sessionEnded ? false : session.connected,
    awaitingReconnect: next.sessionEnded ? false : session.awaitingReconnect,
  };
  return {
    session: updated,
    accepted: next.accepted,
    changed: next.changed,
    turnCompleted: next.turnCompleted,
    sessionEnded: next.sessionEnded,
    ...(next.reason !== undefined ? { reason: next.reason } : {}),
  };
}

export function rememberResult(session: SessionRecord, available: boolean, text: string | null, model: string | null, now: number): SessionRecord {
  const bound = text === null ? null : boundUtf8(text, MAX_RESPONSE_UTF8);
  const usable = available && bound !== null && bound.text.trim().length > 0;
  return {
    ...session,
    lastActivityAt: now,
    lastResultAvailable: usable,
    lastResult: usable && bound ? bound.text : null,
    lastResultComplete: bound ? bound.complete : true,
    lastResultNote: bound && !bound.complete ? incompletenessNote(bound) : null,
    model: model ?? session.model,
  };
}

export function projectLabel(cwd: string, packageName: string | null): string {
  if (packageName && /^[A-Za-z0-9._@/-]{1,80}$/.test(packageName)) {
    return packageName;
  }
  const parts = cwd.split(/[\\/]/).filter((part) => part.length > 0);
  return parts[parts.length - 1] ?? cwd;
}
