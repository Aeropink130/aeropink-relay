import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { normalizeHook } from './events.js';

export const MAX_HOOK_BYTES = 65_536;

export interface IngestResult {
  ok: boolean;
  reason?: string;
  file?: string;
}

export function ingestHookPayload(raw: string, inboxDir: string, now = Date.now()): IngestResult {
  if (Buffer.byteLength(raw) > MAX_HOOK_BYTES) {
    return { ok: false, reason: 'too_large' };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { ok: false, reason: 'invalid_json' };
  }
  const hook = normalizeHook(parsed);
  if (!hook.ok) {
    return { ok: false, reason: hook.reason };
  }
  mkdirSync(inboxDir, { recursive: true });
  const file = path.join(inboxDir, `${now}-${randomBytes(8).toString('hex')}.json`);
  writeFileSync(file, JSON.stringify({ receivedAt: now, hook: hook.hook }), 'utf8');
  return { ok: true, file };
}
