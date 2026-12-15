import type { RouteReason } from '../sessions/route.js';
import type { SessionRecord } from '../sessions/types.js';
import type { UsageTotals } from '../usage/types.js';
import { availabilityText } from '../shared/console.js';
import { redact } from '../security/redact.js';
import { boundUnits, TELEGRAM_FILE_UTF8, TELEGRAM_MESSAGE_UNITS, utf8Bytes } from '../shared/limits.js';

export interface Button {
  text: string;
  data: string;
}

export interface ResultFile {
  filename: string;
  body: string;
}

export type Outgoing =
  | { kind: 'message'; chatId: string; text: string; buttons?: Button[][]; file?: ResultFile }
  | { kind: 'callback'; callbackId: string; text: string };

export function formatDuration(ms: number | null): string | null {
  if (ms === null || !Number.isFinite(ms) || ms < 0) {
    return null;
  }
  const seconds = Math.round(ms / 1000);
  if (seconds < 60) {
    return `${seconds} s`;
  }
  const minutes = Math.floor(seconds / 60);
  return `${minutes} min ${seconds % 60} s`;
}

export function formatNotice(input: {
  title: string;
  project: string;
  state: string;
  durationMs?: number | null;
  detail?: string | null;
}): string {
  const lines = [input.title, `Proyecto: ${input.project}`, `Estado: ${input.state}`];
  const duration = formatDuration(input.durationMs ?? null);
  if (duration) {
    lines.push(`Duración del turno: ${duration}`);
  }
  if (input.detail) {
    lines.push(input.detail);
  }
  return lines.join('\n');
}

export function reasonText(reason: RouteReason, detail?: string): string {
  switch (reason) {
    case 'paused':
      return 'El control remoto está en pausa.';
    case 'not_selected':
      return 'No hay una sesión seleccionada. Usa /sessions y /select.';
    case 'session_missing':
      return 'La sesión seleccionada no existe.';
    case 'ambiguous':
      return 'La sesión es ambigua. Relay no envió la instrucción.';
    case 'invalid_instruction':
      return `Instrucción rechazada (${detail ?? 'inválida'}).`;
    case 'interactive_unverified':
      return 'La terminal interactiva no admite instrucciones remotas: el campo de entrada no es verificable. Usa relay grok --acp --remote.';
    case 'remote_disabled':
      return 'El control remoto no está habilitado en esta sesión.';
    case 'disconnected':
      return 'La sesión está desconectada.';
    case 'unsafe_state':
      return availabilityText(detail ?? 'UNKNOWN');
    case 'busy':
      return 'Ya hay una instrucción en curso para esta sesión.';
    case 'not_running':
      return 'No hay un turno en curso para interrumpir.';
    case 'rate_limited':
      return 'Demasiadas instrucciones. Espera un momento.';
    case 'not_shared':
      return 'La instrucción local solo entra en la sesión compartida de esta ventana.';
    default: {
      const unexpected: never = reason;
      return `Instrucción rechazada (${String(unexpected)}).`;
    }
  }
}

export function formatSessions(sessions: SessionRecord[]): { text: string; buttons: Button[][] } {
  if (sessions.length === 0) {
    return { text: 'No hay sesiones administradas.', buttons: [] };
  }
  const lines = sessions.slice(-20).map((session) => {
    const remote = session.remoteEnabled ? 'remoto' : 'local';
    return `${session.id}  ${session.project}  ${session.mode}  ${session.state}  ${remote}`;
  });
  const buttons = sessions
    .filter((session) => !['COMPLETED', 'FAILED', 'DISCONNECTED', 'STOPPED'].includes(session.state))
    .slice(-8)
    .map((session) => [{ text: `${session.project} · ${session.state}`, data: `sel:${session.id}` }]);
  return { text: lines.join('\n'), buttons };
}

export function formatUsage(totals: UsageTotals): string {
  if (totals.availableSamples === 0) {
    return 'Sin estadísticas verificables.\nEl costo equivalente no es un cargo real.';
  }
  const lines = [
    `Muestras verificables: ${totals.availableSamples}`,
    `Entrada: ${totals.inputTokens}`,
    `Salida: ${totals.outputTokens}`,
    `Caché: ${totals.cacheTokens}`,
    `Razonamiento: ${totals.reasoningTokens}`,
    `Total reportado: ${totals.reportedCount > 0 ? totals.reportedTotal : 'no disponible'}`,
    `Suma de entrada y salida sin total reportado: ${totals.derivedTotal}`,
    'Esas cifras no se suman entre sí.',
  ];
  if (totals.equivalentCost > 0 || totals.costCurrency) {
    lines.push(`Costo equivalente reportado: ${totals.equivalentCost}${totals.costCurrency ? ` ${totals.costCurrency}` : ''}`);
  } else {
    lines.push('Costo equivalente reportado: no disponible');
  }
  lines.push('El costo equivalente no es un cargo real.');
  if (totals.unavailableSamples > 0) {
    lines.push(`Muestras no disponibles: ${totals.unavailableSamples}`);
  }
  if (totals.mixedCurrency) {
    lines.push('Las muestras usan monedas distintas.');
  }
  return lines.join('\n');
}

export function deliverResult(session: SessionRecord): { text: string; file: ResultFile | null } {
  if (!session.lastResultAvailable || !session.lastResult) {
    return {
      text: formatNotice({
        title: 'Resultado no disponible',
        project: session.project,
        state: session.state,
        durationMs: session.turnDurationMs,
      }),
      file: null,
    };
  }
  const body = presentResult(redact(session.lastResult), session.lastResultComplete !== false, session.lastResultNote);
  const plan = planTelegramDelivery({
    project: session.project,
    sessionId: session.id,
    text: body,
    fileBody: body,
  });
  if (plan.mode === 'file') {
    return {
      text: formatNotice({
        title: 'Último resultado',
        project: session.project,
        state: session.state,
        durationMs: session.turnDurationMs,
        detail: 'Resultado en archivo UTF-8.',
      }),
      file: { filename: plan.filename, body: plan.fileBody },
    };
  }
  return {
    text: formatNotice({
      title: 'Último resultado',
      project: session.project,
      state: session.state,
      durationMs: session.turnDurationMs,
      detail: body,
    }),
    file: null,
  };
}

export function formatResult(session: SessionRecord): string {
  return deliverResult(session).text;
}

export function presentResult(text: string, complete = true, note: string | null = null): string {
  if (complete) {
    return text;
  }
  const suffix = note && note.length > 0 ? note : 'Respuesta incompleta.';
  return `${text}\n${suffix}`;
}

function codeUnitCut(text: string, index: number): number {
  if (index <= 0) {
    return 0;
  }
  if (index >= text.length) {
    return text.length;
  }
  const code = text.charCodeAt(index);
  return code >= 0xDC00 && code <= 0xDFFF ? index - 1 : index;
}

function splitBody(text: string, limit: number): string[] {
  const parts: string[] = [];
  let rest = text;
  while (rest.length > 0) {
    if (rest.length <= limit) {
      parts.push(rest);
      break;
    }
    const window = rest.slice(0, limit);
    const paragraph = window.lastIndexOf('\n\n');
    const line = window.lastIndexOf('\n');
    const preferred = paragraph >= Math.floor(limit / 2) ? paragraph + 2 : line >= Math.floor(limit / 2) ? line + 1 : limit;
    const cut = codeUnitCut(rest, preferred);
    const safe = cut > 0 ? cut : codeUnitCut(rest, Math.max(1, limit - 1));
    parts.push(rest.slice(0, safe));
    rest = rest.slice(safe);
  }
  return parts;
}

export function splitTelegramText(text: string, limit = TELEGRAM_MESSAGE_UNITS): string[] {
  if (text.length <= limit) {
    return [text];
  }
  const headerRoom = 16;
  let pieces = splitBody(text, limit - headerRoom);
  let messages = pieces.map((part, index) => `(${index + 1}/${pieces.length})\n${part}`);
  if (messages.some((part) => part.length > limit)) {
    pieces = splitBody(text, limit - 24);
    messages = pieces.map((part, index) => `(${index + 1}/${pieces.length})\n${part}`);
  }
  return messages;
}

export function joinTelegramParts(messages: readonly string[]): string {
  return messages.map((part) => part.replace(/^\(\d+\/\d+\)\n/, '')).join('');
}

export interface TelegramDeliveryPlan {
  mode: 'messages' | 'file';
  messages: string[];
  filename: string;
  fileBody: string;
  caption: string;
}

export function planTelegramDelivery(input: { project: string; sessionId: string; text: string; fileBody?: string | null }): TelegramDeliveryPlan {
  const fileBody = input.fileBody ?? null;
  if (fileBody && utf8Bytes(fileBody) > TELEGRAM_FILE_UTF8) {
    const caption = `Proyecto: ${input.project}\nSesión: ${input.sessionId}\nResultado en archivo UTF-8.`;
    return {
      mode: 'file',
      messages: [boundUnits(caption, TELEGRAM_MESSAGE_UNITS).text],
      filename: `${input.sessionId}.txt`,
      fileBody,
      caption,
    };
  }
  return { mode: 'messages', messages: splitTelegramText(input.text), filename: '', fileBody: '', caption: '' };
}
