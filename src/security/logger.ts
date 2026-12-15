import { appendFileSync, mkdirSync, renameSync, statSync } from 'node:fs';
import path from 'node:path';
import { redact } from './redact.js';

const MAX_BYTES = 1_000_000;

export interface Logger {
  info(message: string): void;
  error(message: string): void;
}

const PRIVATE_FIELD = /token|secret|prompt|reasoning|password|authorization|body|result|text/i;

export function formatLogEvent(event: string, fields: Record<string, string | number | boolean | null | undefined> = {}): string {
  const parts = [`event=${sanitizeLogToken(event)}`];
  for (const [key, value] of Object.entries(fields)) {
    if (value === undefined || value === null || PRIVATE_FIELD.test(key)) {
      continue;
    }
    parts.push(`${sanitizeLogToken(key)}=${sanitizeLogToken(String(value))}`);
  }
  return parts.join(' ');
}

function sanitizeLogToken(value: string): string {
  return value.replace(/[^\w.:-]+/g, '_').slice(0, 160);
}

export function createLogger(file: string, maxBytes = MAX_BYTES): Logger {
  const write = (level: string, message: string): void => {
    mkdirSync(path.dirname(file), { recursive: true });
    try {
      if (statSync(file).size > maxBytes) {
        renameSync(file, `${file}.1`);
      }
    } catch {
      // The log file does not exist yet.
    }
    const line = `${new Date().toISOString()} ${level} ${redact(message).replace(/[\r\n]+/g, ' ')}\n`;
    appendFileSync(file, line, 'utf8');
  };
  return {
    info(message) {
      write('info', message);
    },
    error(message) {
      write('error', message);
    },
  };
}
