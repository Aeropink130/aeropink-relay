import type { ConversationEvent } from '../shared/events.js';
import type { SessionRecord } from '../sessions/types.js';

/** Longitud del corte histórico de `sanitizeEventBody` en 0.2.0 y 0.2.1. */
export const LEGACY_EVENT_UNITS = 4_000;

export interface RepairPlan {
  sessionId: string;
  apply: boolean;
  reason: string;
  eventId: string | null;
  body: string | null;
}

export function planHistoryRepair(session: SessionRecord, events: readonly ConversationEvent[]): RepairPlan {
  const refused = (reason: string): RepairPlan => ({
    sessionId: session.id,
    apply: false,
    reason,
    eventId: null,
    body: null,
  });
  if (!session.lastResultAvailable || !session.lastResult || session.lastResult.length <= LEGACY_EVENT_UNITS) {
    return refused('sin_resultado_util');
  }
  const agents = events.filter((event) => event.kind === 'agent' && event.visibility === 'user' && event.sessionId === session.id);
  const latest = agents[agents.length - 1];
  if (!latest || latest.body.length !== LEGACY_EVENT_UNITS) {
    return refused('sin_corte_legacy');
  }
  if (!session.lastResult.startsWith(latest.body) || session.lastResult.length === latest.body.length) {
    return refused('no_coincide');
  }
  const others = agents.filter((event) => event.id !== latest.id && session.lastResult?.startsWith(event.body));
  if (others.length > 0) {
    return refused('ambiguo');
  }
  return {
    sessionId: session.id,
    apply: true,
    reason: 'prefijo_del_ultimo_resultado',
    eventId: latest.id,
    body: session.lastResult,
  };
}
