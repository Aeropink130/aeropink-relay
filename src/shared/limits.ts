import { MAX_INSTRUCTION_LENGTH } from '../security/instruction.js';

/** Instrucciones de usuario, en unidades UTF-16, igual que en 0.2.1. */
export const MAX_INSTRUCTION_UNITS = MAX_INSTRUCTION_LENGTH;

/** Eventos de diagnóstico, en unidades UTF-16. No es el tope de una respuesta. */
export const MAX_DIAGNOSTIC_UNITS = 4_000;

/** Presupuesto de una respuesta visible, en bytes UTF-8. */
export const MAX_RESPONSE_UTF8 = 1_048_576;

/** Cuerpo máximo de un mensaje IPC, en bytes UTF-8, por debajo del tope de trama. */
export const MAX_IPC_BODY_UTF8 = 32_768;

/** El parser de tramas descarta el buffer al pasar de este tamaño en caracteres. */
export const MAX_FRAME_BUFFER_UNITS = 1_000_000;

/** Telegram cuenta el mensaje en unidades UTF-16. */
export const TELEGRAM_MESSAGE_UNITS = 4_096;

/** A partir de este tamaño UTF-8, el resultado viaja como archivo y no como varios mensajes. */
export const TELEGRAM_FILE_UTF8 = 24 * 1024;

export interface BoundText {
  text: string;
  complete: boolean;
  reason: string | null;
  originalBytes: number;
  keptBytes: number;
  originalUnits: number;
  keptUnits: number;
}

export function utf8Bytes(text: string): number {
  return Buffer.byteLength(text, 'utf8');
}

export function fitsIpcBody(text: string): boolean {
  return utf8Bytes(text) <= MAX_IPC_BODY_UTF8;
}

function measure(text: string, keptUnits: number): Pick<BoundText, 'originalBytes' | 'keptBytes' | 'originalUnits' | 'keptUnits'> {
  const kept = text.slice(0, keptUnits);
  return {
    originalBytes: utf8Bytes(text),
    keptBytes: utf8Bytes(kept),
    originalUnits: text.length,
    keptUnits,
  };
}

export function boundUtf8(text: string, maxBytes: number): BoundText {
  const counts = measure(text, text.length);
  if (counts.originalBytes <= maxBytes) {
    return { text, complete: true, reason: null, ...counts };
  }
  let bytes = 0;
  let units = 0;
  for (const char of text) {
    const size = Buffer.byteLength(char, 'utf8');
    if (bytes + size > maxBytes) {
      break;
    }
    bytes += size;
    units += char.length;
  }
  const kept = text.slice(0, units);
  return {
    text: kept,
    complete: false,
    reason: 'response_budget',
    originalBytes: counts.originalBytes,
    keptBytes: utf8Bytes(kept),
    originalUnits: text.length,
    keptUnits: units,
  };
}

export function boundUnits(text: string, maxUnits: number): BoundText {
  const units = Math.max(0, maxUnits);
  if (text.length <= units) {
    return { text, complete: true, reason: null, ...measure(text, text.length) };
  }
  let end = units;
  if (end > 0 && end < text.length) {
    const code = text.charCodeAt(end);
    if (code >= 0xDC00 && code <= 0xDFFF) {
      end -= 1;
    }
  }
  const kept = text.slice(0, end);
  return {
    text: kept,
    complete: false,
    reason: 'unit_budget',
    ...measure(text, kept.length),
    keptUnits: kept.length,
  };
}

export function incompletenessNote(bound: BoundText): string | null {
  if (bound.complete) {
    return null;
  }
  return `Respuesta incompleta (${bound.reason}). Conservados ${bound.keptBytes} bytes UTF-8 de ${bound.originalBytes}; ${bound.keptUnits} unidades UTF-16 de ${bound.originalUnits}.`;
}

export function chunkUtf8(text: string, maxBytes: number): string[] {
  if (text.length === 0) {
    return [];
  }
  const parts: string[] = [];
  let current = '';
  let bytes = 0;
  for (const char of text) {
    const size = Buffer.byteLength(char, 'utf8');
    if (current.length > 0 && bytes + size > maxBytes) {
      parts.push(current);
      current = '';
      bytes = 0;
    }
    current += char;
    bytes += size;
  }
  if (current.length > 0) {
    parts.push(current);
  }
  return parts;
}
