import { createHash } from 'node:crypto';
import { redact } from '../security/redact.js';
import { boundUnits, boundUtf8, incompletenessNote, MAX_DIAGNOSTIC_UNITS, MAX_RESPONSE_UTF8 } from './limits.js';
import type { InstructionOrigin } from './instructions.js';

export const MAX_EVENT_BODY = MAX_DIAGNOSTIC_UNITS;
export const MAX_EVENTS = 500;

export type EventKind = 'user' | 'agent' | 'tool' | 'status' | 'permission' | 'system';
export type EventVisibility = 'user' | 'diagnostic';
export type EventOrigin = InstructionOrigin | 'agent' | 'system';

export interface ConversationEvent {
  id: string;
  sessionId: string;
  instructionId: string | null;
  turnId: string | null;
  kind: EventKind;
  visibility: EventVisibility;
  origin: EventOrigin;
  body: string;
  createdAt: number;
  sequence: number;
  toolKey: string | null;
  complete?: boolean;
  incompleteReason?: string | null;
}

export interface PreparedBody {
  body: string;
  complete: boolean;
  reason: string | null;
}

export function prepareBody(text: string, visibility: EventVisibility): PreparedBody {
  const clean = redact(text).replace(/\u0000/g, '');
  const bound = visibility === 'diagnostic' ? boundUnits(clean, MAX_DIAGNOSTIC_UNITS) : boundUtf8(clean, MAX_RESPONSE_UTF8);
  return { body: bound.text, complete: bound.complete, reason: bound.complete ? null : incompletenessNote(bound) };
}

export function sanitizeEventBody(text: string): string {
  return prepareBody(text, 'user').body;
}

export function toolEventId(sessionId: string, toolKey: string): string {
  return `t${createHash('sha256').update(`${sessionId}\0${toolKey}`).digest('hex').slice(0, 12)}`;
}

export function visibleHistory(events: readonly ConversationEvent[]): ConversationEvent[] {
  return events.filter((event) => event.visibility === 'user');
}

export function trimEvents(events: readonly ConversationEvent[], limit = MAX_EVENTS): string[] {
  if (events.length <= limit) {
    return [];
  }
  const ordered = [...events].sort((left, right) => left.sequence - right.sequence);
  const remove: string[] = [];
  const diagnostic = ordered.filter((event) => event.visibility === 'diagnostic');
  for (const event of diagnostic) {
    if (ordered.length - remove.length <= limit) {
      break;
    }
    remove.push(event.id);
  }
  for (const event of ordered) {
    if (ordered.length - remove.length <= limit) {
      break;
    }
    if (!remove.includes(event.id)) {
      remove.push(event.id);
    }
  }
  return remove;
}

export function formatHistory(input: {
  sessionId: string;
  project: string | null;
  state: string | null;
  model: string | null;
  events: readonly ConversationEvent[];
}): string {
  const lines = [
    `Historial ${input.sessionId}`,
    `Proyecto: ${input.project ?? 'no disponible'}`,
    `Estado: ${input.state ?? 'no disponible'}`,
    `Modelo: ${input.model ?? 'no disponible'}`,
  ];
  const visible = visibleHistory(input.events);
  if (visible.length === 0) {
    lines.push('No hay mensajes visibles.');
    return lines.join('\n');
  }
  for (const event of visible) {
    const label = event.kind === 'user'
      ? (event.origin === 'telegram' ? 'Telegram' : 'Windows')
      : event.kind === 'agent'
        ? 'Grok'
        : event.kind === 'tool'
          ? 'Herramienta'
          : event.kind === 'permission'
            ? 'Permiso'
            : 'Estado';
    lines.push('', `${label}`, event.body);
    if (event.complete === false) {
      lines.push(event.incompleteReason && event.incompleteReason.length > 0 ? event.incompleteReason : 'Respuesta incompleta.');
    }
  }
  return lines.join('\n');
}

export function presentHistory(input: {
  requested: string | null;
  selected: string | null;
  sessions: readonly { id: string; project: string; state: string; model: string | null }[];
  events: readonly ConversationEvent[];
}): { code: number; text: string } {
  const id = input.requested ?? input.selected;
  if (!id) {
    return { code: 2, text: 'Indica la sesión: relay history <sessionId>.' };
  }
  const session = input.sessions.find((item) => item.id === id);
  if (!session) {
    return { code: 2, text: `No existe la sesión ${id}. Relay no inicia un agente.` };
  }
  return {
    code: 0,
    text: formatHistory({
      sessionId: id,
      project: session.project,
      state: session.state,
      model: session.model,
      events: input.events,
    }),
  };
}

export function userEvent(input: {
  id: string;
  sessionId: string;
  instructionId: string;
  origin: InstructionOrigin;
  body: string;
  createdAt: number;
  sequence: number;
}): ConversationEvent {
  return {
    id: input.id,
    sessionId: input.sessionId,
    instructionId: input.instructionId,
    turnId: input.instructionId,
    kind: 'user',
    visibility: 'user',
    origin: input.origin,
    body: sanitizeEventBody(input.body),
    createdAt: input.createdAt,
    sequence: input.sequence,
    toolKey: null,
  };
}
