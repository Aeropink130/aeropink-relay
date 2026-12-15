import type { ConfigOption, PermissionOption, PermissionRequestView } from '../acp/updates.js';
import type { SessionEvent, SessionState } from '../core/states.js';
import { SESSION_STATES } from '../core/states.js';
import { isSessionId } from '../core/ids.js';
import type { RegistrationIntent } from '../sessions/recover.js';
import type { SessionMode } from '../sessions/types.js';
import type { EventKind, EventOrigin, EventVisibility } from '../shared/events.js';
import { isExecutionState, type ExecutionState } from '../shared/instructions.js';
import { fitsIpcBody } from '../shared/limits.js';
import type { TransferMode } from '../shared/transfer.js';
import type { TurnOutcome } from '../shared/drive.js';

export interface RegisterBody {
  id: string;
  mode: SessionMode;
  project: string;
  cwd: string;
  pid: number | null;
  remoteEnabled: boolean;
  intent: RegistrationIntent | null;
  grokSessionId: string | null;
}

export type ClientEvent =
  | { type: 'auth'; secret: string }
  | { type: 'register'; session: RegisterBody }
  | {
      type: 'heartbeat';
      sessionId: string;
      state: 'IDLE' | 'RUNNING' | 'UNAVAILABLE';
      promptOpen: boolean;
      processAlive: boolean;
      ipcConnected: boolean;
      receiverAlive: boolean;
      agentTransportOpen: boolean;
      localState: SessionState;
      uncertainDelivery: boolean;
    }
  | { type: 'event'; sessionId: string; event: SessionEvent }
  | {
      type: 'turn';
      sessionId: string;
      instructionId: string;
      outcome: TurnOutcome;
      resultAvailable: boolean;
      resultText: string | null;
      resultAssembled: boolean;
      model: string | null;
    }
  | {
      type: 'transcript_part';
      sessionId: string;
      instructionId: string;
      turnId: string;
      sequence: number;
      mode: TransferMode;
      body: string;
      final: boolean;
    }
  | { type: 'ack'; sessionId: string; instructionId: string; disposition: 'accepted' | 'rejected' | 'uncertain'; reason?: string }
  | { type: 'usage'; sessionId: string; invocationId: string; payload: unknown }
  | { type: 'annotate'; sessionId: string; grokSessionId: string | null; model: string | null }
  | { type: 'shutdown' }
  | { type: 'lookup'; cwd: string }
  | { type: 'attach'; sessionId: string }
  | { type: 'submit'; sessionId: string; text: string }
  | { type: 'submit_cancel'; sessionId: string }
  | { type: 'model_query'; sessionId: string; value: string }
  | { type: 'shutdown_session'; sessionId: string }
  | {
      type: 'transcript';
      sessionId: string;
      instructionId: string | null;
      kind: EventKind;
      visibility: EventVisibility;
      origin: EventOrigin;
      body: string;
      replace: boolean;
      partial: boolean;
      toolKey: string | null;
    }
  | { type: 'permission_request'; sessionId: string; view: PermissionRequestView }
  | { type: 'execution'; sessionId: string; instructionId: string; execution: ExecutionState }
  | { type: 'config'; sessionId: string; options: ConfigOption[] };

function record(value: unknown): Record<string, unknown> | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return null;
  }
  return value as Record<string, unknown>;
}

function shortText(value: unknown, max: number): string | null {
  if (typeof value !== 'string') {
    return null;
  }
  const trimmed = value.trim();
  return trimmed.length > 0 && trimmed.length <= max ? trimmed : null;
}

function parseEvent(value: unknown): SessionEvent | null {
  const event = record(value);
  if (!event || typeof event.type !== 'string') {
    return null;
  }
  if (event.type === 'process_exit') {
    const code = event.code === null || (typeof event.code === 'number' && Number.isInteger(event.code)) ? event.code : undefined;
    if (code === undefined || typeof event.requestedStop !== 'boolean') {
      return null;
    }
    return { type: 'process_exit', code, requestedStop: event.requestedStop };
  }
  if (event.type === 'evidence') {
    if (event.state === 'IDLE' || event.state === 'RUNNING' || event.state === 'FAILED' || event.state === 'DISCONNECTED' || event.state === 'STOPPED') {
      return { type: 'evidence', state: event.state };
    }
    return null;
  }
  const simple = new Set([
    'ready',
    'spawn_failed',
    'prompt_accepted',
    'turn_finished',
    'turn_cancelled',
    'turn_failed',
    'permission_required',
    'permission_cancelled',
    'disconnected',
    'stop_requested',
    'signal_lost',
  ]);
  if (simple.has(event.type)) {
    return { type: event.type } as SessionEvent;
  }
  return null;
}

export function parseClientEvent(value: unknown): ClientEvent | null {
  const message = record(value);
  if (!message || typeof message.type !== 'string') {
    return null;
  }
  if (message.type === 'auth') {
    const secret = shortText(message.secret, 200);
    return secret ? { type: 'auth', secret } : null;
  }
  if (message.type === 'shutdown') {
    return { type: 'shutdown' };
  }
  if (message.type === 'register') {
    const session = record(message.session);
    const id = session ? shortText(session.id, 32) : null;
    const project = session ? shortText(session.project, 80) : null;
    const cwd = session ? shortText(session.cwd, 1000) : null;
    if (!session || !id || !isSessionId(id) || !project || !cwd) {
      return null;
    }
    if (session.mode !== 'interactive' && session.mode !== 'acp' && session.mode !== 'shared') {
      return null;
    }
    if (typeof session.remoteEnabled !== 'boolean') {
      return null;
    }
    const pid = session.pid === null || (typeof session.pid === 'number' && Number.isInteger(session.pid) && session.pid > 0) ? session.pid : undefined;
    if (pid === undefined) {
      return null;
    }
    let intent: RegistrationIntent | null = null;
    if (session.intent !== undefined && session.intent !== null) {
      if (session.intent !== 'create' && session.intent !== 'reconnect' && session.intent !== 'recover') {
        return null;
      }
      intent = session.intent;
    }
    const grokSessionId = session.grokSessionId === undefined || session.grokSessionId === null ? null : shortText(session.grokSessionId, 200);
    if (session.grokSessionId !== undefined && session.grokSessionId !== null && grokSessionId === null) {
      return null;
    }
    return {
      type: 'register',
      session: { id, mode: session.mode, project, cwd, pid, remoteEnabled: session.remoteEnabled, intent, grokSessionId },
    };
  }
  if (message.type === 'heartbeat') {
    const sessionId = String(message.sessionId);
    const state = message.state;
    const localState = message.localState;
    const flags = [message.promptOpen, message.processAlive, message.ipcConnected, message.receiverAlive, message.agentTransportOpen, message.uncertainDelivery];
    const localOk = typeof localState === 'string' && (SESSION_STATES as readonly string[]).includes(localState);
    if (!isSessionId(sessionId) || (state !== 'IDLE' && state !== 'RUNNING' && state !== 'UNAVAILABLE') || !localOk || flags.some((flag) => typeof flag !== 'boolean')) {
      return null;
    }
    return {
      type: 'heartbeat',
      sessionId,
      state,
      promptOpen: message.promptOpen as boolean,
      processAlive: message.processAlive as boolean,
      ipcConnected: message.ipcConnected as boolean,
      receiverAlive: message.receiverAlive as boolean,
      agentTransportOpen: message.agentTransportOpen as boolean,
      localState: localState as SessionState,
      uncertainDelivery: message.uncertainDelivery as boolean,
    };
  }
  if (message.type === 'event') {
    const event = parseEvent(message.event);
    if (!isSessionId(String(message.sessionId)) || !event) {
      return null;
    }
    return { type: 'event', sessionId: String(message.sessionId), event };
  }
  if (message.type === 'turn') {
    if (!isSessionId(String(message.sessionId)) || typeof message.instructionId !== 'string') {
      return null;
    }
    if (message.outcome !== 'finished' && message.outcome !== 'failed' && message.outcome !== 'cancelled' && message.outcome !== 'cancel_requested' && message.outcome !== 'limit' && message.outcome !== 'uncertain') {
      return null;
    }
    if (typeof message.resultAvailable !== 'boolean') {
      return null;
    }
    const resultText = message.resultText === null || message.resultText === undefined ? null : typeof message.resultText === 'string' && fitsIpcBody(message.resultText) ? message.resultText : null;
    if (message.resultText !== null && message.resultText !== undefined && resultText === null) {
      return null;
    }
    const model = message.model === null || message.model === undefined ? null : shortText(message.model, 100);
    if (message.model !== null && message.model !== undefined && model === null) {
      return null;
    }
    return {
      type: 'turn',
      sessionId: String(message.sessionId),
      instructionId: message.instructionId,
      outcome: message.outcome,
      resultAvailable: message.resultAvailable,
      resultText,
      resultAssembled: message.resultAssembled === true,
      model,
    };
  }
  if (message.type === 'annotate') {
    if (!isSessionId(String(message.sessionId))) {
      return null;
    }
    const grokSessionId = message.grokSessionId === null ? null : shortText(message.grokSessionId, 200);
    if (message.grokSessionId !== null && grokSessionId === null) {
      return null;
    }
    const model = message.model === null || message.model === undefined ? null : shortText(message.model, 100);
    if (message.model !== null && message.model !== undefined && model === null) {
      return null;
    }
    return { type: 'annotate', sessionId: String(message.sessionId), grokSessionId, model };
  }
  if (message.type === 'usage') {
    const invocationId = shortText(message.invocationId, 200);
    if (!isSessionId(String(message.sessionId)) || !invocationId) {
      return null;
    }
    return { type: 'usage', sessionId: String(message.sessionId), invocationId, payload: message.payload ?? null };
  }
  if (message.type === 'ack') {
    const sessionId = typeof message.sessionId === 'string' ? message.sessionId : '';
    const instructionId = typeof message.instructionId === 'string' ? message.instructionId.trim() : '';
    if (!isSessionId(sessionId) || instructionId.length === 0 || instructionId.length > 80 || /\s/.test(instructionId)) {
      return null;
    }
    if (message.disposition !== 'accepted' && message.disposition !== 'rejected' && message.disposition !== 'uncertain') {
      return null;
    }
    const reason = message.reason === undefined ? undefined : shortText(message.reason, 200) ?? undefined;
    return {
      type: 'ack',
      sessionId,
      instructionId,
      disposition: message.disposition,
      ...(reason ? { reason } : {}),
    };
  }
  return parseSharedEvent(message);
}

function eventKind(value: unknown): EventKind | null {
  return value === 'user' || value === 'agent' || value === 'tool' || value === 'status' || value === 'permission' || value === 'system'
    ? value
    : null;
}

function eventVisibility(value: unknown): EventVisibility | null {
  return value === 'user' || value === 'diagnostic' ? value : null;
}

function eventOrigin(value: unknown): EventOrigin | null {
  return value === 'local' || value === 'telegram' || value === 'agent' || value === 'system' ? value : null;
}

function permissionKind(value: unknown): PermissionOption['kind'] | null {
  return value === 'allow_once' || value === 'allow_always' || value === 'reject_once' || value === 'reject_always' || value === 'unknown'
    ? value
    : null;
}

function parsePermissionView(value: unknown): PermissionRequestView | null {
  const view = record(value);
  if (!view || !Array.isArray(view.options) || view.options.length > 12) {
    return null;
  }
  const options: PermissionOption[] = [];
  for (const item of view.options) {
    const option = record(item);
    const optionId = option ? shortText(option.optionId, 80) : null;
    const name = option ? shortText(option.name, 80) : null;
    const kind = option ? permissionKind(option.kind) : null;
    if (!optionId || !name || !kind) {
      return null;
    }
    options.push({ optionId, name, kind });
  }
  return {
    sessionId: view.sessionId === null || view.sessionId === undefined ? null : shortText(view.sessionId, 200),
    toolCallId: view.toolCallId === null || view.toolCallId === undefined ? null : shortText(view.toolCallId, 200),
    title: view.title === null || view.title === undefined ? null : shortText(view.title, 200),
    kind: view.kind === null || view.kind === undefined ? null : shortText(view.kind, 80),
    path: view.path === null || view.path === undefined ? null : shortText(view.path, 500),
    options,
  };
}

function parseConfigOptions(value: unknown): ConfigOption[] | null {
  if (!Array.isArray(value) || value.length > 40) {
    return null;
  }
  const options: ConfigOption[] = [];
  for (const row of value) {
    const item = record(row);
    const id = item ? shortText(item.id, 80) : null;
    const name = item ? shortText(item.name, 120) : null;
    if (!item || !id || !name || !Array.isArray(item.choices) || item.choices.length > 40) {
      return null;
    }
    const choices: ConfigOption['choices'] = [];
    for (const choice of item.choices) {
      const entry = record(choice);
      const choiceValue = entry ? shortText(entry.value, 120) : null;
      const choiceName = entry ? shortText(entry.name, 120) : null;
      if (!choiceValue || !choiceName) {
        return null;
      }
      choices.push({ value: choiceValue, name: choiceName });
    }
    options.push({
      id,
      name,
      category: item.category === null || item.category === undefined ? null : shortText(item.category, 40),
      currentValue: item.currentValue === null || item.currentValue === undefined ? null : shortText(item.currentValue, 120),
      choices,
    });
  }
  return options;
}

function parseSharedEvent(message: Record<string, unknown>): ClientEvent | null {
  if (message.type === 'lookup') {
    const cwd = shortText(message.cwd, 1000);
    return cwd ? { type: 'lookup', cwd } : null;
  }
  if (message.type === 'attach' || message.type === 'submit_cancel' || message.type === 'shutdown_session') {
    const sessionId = typeof message.sessionId === 'string' ? message.sessionId : '';
    if (!isSessionId(sessionId)) {
      return null;
    }
    return { type: message.type, sessionId };
  }
  if (message.type === 'submit') {
    const sessionId = typeof message.sessionId === 'string' ? message.sessionId : '';
    const text = typeof message.text === 'string' ? message.text : '';
    if (!isSessionId(sessionId) || text.length === 0 || text.length > 8_000) {
      return null;
    }
    return { type: 'submit', sessionId, text };
  }
  if (message.type === 'model_query') {
    const sessionId = typeof message.sessionId === 'string' ? message.sessionId : '';
    const value = typeof message.value === 'string' ? message.value.trim() : '';
    if (!isSessionId(sessionId) || value.length > 120) {
      return null;
    }
    return { type: 'model_query', sessionId, value };
  }
  if (message.type === 'execution') {
    const sessionId = typeof message.sessionId === 'string' ? message.sessionId : '';
    const instructionId = shortText(message.instructionId, 80);
    if (!isSessionId(sessionId) || !instructionId || !isExecutionState(message.execution)) {
      return null;
    }
    return { type: 'execution', sessionId, instructionId, execution: message.execution };
  }
  if (message.type === 'permission_request') {
    const sessionId = typeof message.sessionId === 'string' ? message.sessionId : '';
    const view = parsePermissionView(message.view);
    if (!isSessionId(sessionId) || !view) {
      return null;
    }
    return { type: 'permission_request', sessionId, view };
  }
  if (message.type === 'config') {
    const sessionId = typeof message.sessionId === 'string' ? message.sessionId : '';
    const options = parseConfigOptions(message.options);
    if (!isSessionId(sessionId) || !options) {
      return null;
    }
    return { type: 'config', sessionId, options };
  }
  if (message.type === 'transcript') {
    const sessionId = typeof message.sessionId === 'string' ? message.sessionId : '';
    const kind = eventKind(message.kind);
    const visibility = eventVisibility(message.visibility);
    const origin = eventOrigin(message.origin);
    const body = typeof message.body === 'string' ? message.body : '';
    const instructionId = message.instructionId === null || message.instructionId === undefined
      ? null
      : shortText(message.instructionId, 80);
    const toolKey = message.toolKey === null || message.toolKey === undefined ? null : shortText(message.toolKey, 200);
    if (!isSessionId(sessionId) || !kind || !visibility || !origin || !fitsIpcBody(body)) {
      return null;
    }
    if (message.instructionId !== null && message.instructionId !== undefined && instructionId === null) {
      return null;
    }
    if (message.toolKey !== null && message.toolKey !== undefined && toolKey === null) {
      return null;
    }
    return {
      type: 'transcript',
      sessionId,
      instructionId,
      kind,
      visibility,
      origin,
      body,
      replace: message.replace !== false,
      partial: message.partial === true,
      toolKey,
    };
  }
  if (message.type === 'transcript_part') {
    const sessionId = typeof message.sessionId === 'string' ? message.sessionId : '';
    const instructionId = shortText(message.instructionId, 80);
    const turnId = shortText(message.turnId, 80);
    const mode = message.mode === 'delta' || message.mode === 'replace' || message.mode === 'snapshot' ? message.mode : null;
    const body = typeof message.body === 'string' ? message.body : null;
    if (!isSessionId(sessionId) || !instructionId || !turnId || !mode || body === null || !fitsIpcBody(body)) {
      return null;
    }
    if (typeof message.sequence !== 'number' || !Number.isInteger(message.sequence) || message.sequence < 0 || typeof message.final !== 'boolean') {
      return null;
    }
    return {
      type: 'transcript_part',
      sessionId,
      instructionId,
      turnId,
      sequence: message.sequence,
      mode,
      body,
      final: message.final,
    };
  }
  return null;
}
