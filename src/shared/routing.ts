import type { InstructionValidation } from '../security/instruction.js';
import type { RouteDecision, PromptTarget } from '../sessions/route.js';

function oneSession(sessionId: string | null, sessions: PromptTarget[]): { ok: true; session: PromptTarget } | Extract<RouteDecision, { ok: false }> {
  if (!sessionId) {
    return { ok: false, reason: 'not_selected' };
  }
  const matches = sessions.filter((session) => session.id === sessionId);
  if (matches.length > 1) {
    return { ok: false, reason: 'ambiguous' };
  }
  const session = matches[0];
  if (!session) {
    return { ok: false, reason: 'session_missing' };
  }
  return { ok: true, session };
}

export function decideSharedPrompt(input: {
  sessionId: string | null;
  sessions: PromptTarget[];
  instruction: InstructionValidation;
  gateHeld: boolean;
}): RouteDecision {
  const found = oneSession(input.sessionId, input.sessions);
  if (!found.ok) {
    return found;
  }
  const session = found.session;
  if (session.mode !== 'shared') {
    return { ok: false, reason: 'not_shared' };
  }
  if (!input.instruction.ok) {
    return { ok: false, reason: 'invalid_instruction', detail: input.instruction.reason };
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

export function decideSharedStop(input: {
  sessionId: string | null;
  sessions: PromptTarget[];
}): RouteDecision {
  const found = oneSession(input.sessionId, input.sessions);
  if (!found.ok) {
    return found;
  }
  const session = found.session;
  if (session.mode !== 'shared' && session.mode !== 'acp') {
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
