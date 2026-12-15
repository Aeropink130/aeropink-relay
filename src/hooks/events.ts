import { z } from 'zod';

export const HOOK_EVENTS = [
  'session_start',
  'user_prompt_submit',
  'stop',
  'stop_failure',
  'session_end',
] as const;

export type HookEventName = (typeof HOOK_EVENTS)[number];

const EVENT_NAMES: Record<string, HookEventName> = {
  SessionStart: 'session_start',
  session_start: 'session_start',
  UserPromptSubmit: 'user_prompt_submit',
  user_prompt_submit: 'user_prompt_submit',
  Stop: 'stop',
  stop: 'stop',
  StopFailure: 'stop_failure',
  stop_failure: 'stop_failure',
  SessionEnd: 'session_end',
  session_end: 'session_end',
};

const payloadSchema = z
  .object({
    hookEventName: z.string().max(80).optional(),
    hook_event_name: z.string().max(80).optional(),
    sessionId: z.string().max(200).nullable().optional(),
    session_id: z.string().max(200).nullable().optional(),
    cwd: z.string().max(1000).nullable().optional(),
  })
  .passthrough();

export interface NormalizedHook {
  event: HookEventName;
  sessionId: string | null;
  cwd: string | null;
}

export type HookParse = { ok: true; hook: NormalizedHook } | { ok: false; reason: string };

function clean(value: string | null | undefined): string | null {
  if (value === undefined || value === null) {
    return null;
  }
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

const storedSchema = z.object({
  event: z.enum(HOOK_EVENTS),
  sessionId: z.string().max(200).nullable(),
  cwd: z.string().max(1000).nullable(),
});

export function readStoredHook(input: unknown): HookParse {
  const record = input && typeof input === 'object' ? (input as { hook?: unknown }) : null;
  const stored = storedSchema.safeParse(record?.hook ?? input);
  if (stored.success) {
    return { ok: true, hook: stored.data };
  }
  return normalizeHook(input);
}

export function normalizeHook(input: unknown): HookParse {
  const parsed = payloadSchema.safeParse(input);
  if (!parsed.success) {
    return { ok: false, reason: 'invalid_payload' };
  }
  const eventName = parsed.data.hookEventName ?? parsed.data.hook_event_name;
  if (!eventName) {
    return { ok: false, reason: 'missing_event' };
  }
  const event = EVENT_NAMES[eventName];
  if (!event) {
    return { ok: false, reason: 'unknown_event' };
  }
  return {
    ok: true,
    hook: {
      event,
      sessionId: clean(parsed.data.sessionId ?? parsed.data.session_id),
      cwd: clean(parsed.data.cwd),
    },
  };
}
