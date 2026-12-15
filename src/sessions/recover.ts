import type { SessionEvent } from '../core/states.js';
import { beginExplicitRecovery, beginReconnect, isTerminal } from '../core/states.js';
import type { HeartbeatReport } from './availability.js';
import type { InstructionRecord, SessionMode, SessionRecord } from './types.js';

export type RegistrationIntent = 'create' | 'reconnect' | 'recover';

export interface RegistrationRequest {
  id: string;
  mode: SessionMode;
  project: string;
  cwd: string;
  pid: number | null;
  remoteEnabled: boolean;
  intent: RegistrationIntent | null;
  grokSessionId: string | null;
}

export type RegistrationDecision =
  | { ok: true; kind: RegistrationIntent; session: SessionRecord }
  | { ok: false; reason: 'owner_exists' | 'project_mismatch' | 'identity_mismatch' | 'recovery_required' | 'not_recoverable' | 'session_missing' | 'intent_mismatch'; message: string };

function samePath(left: string, right: string): boolean {
  return left.replace(/\//g, '\\').replace(/\\+$/, '').toLowerCase() === right.replace(/\//g, '\\').replace(/\\+$/, '').toLowerCase();
}

function refused(reason: Extract<RegistrationDecision, { ok: false }>['reason'], message: string): RegistrationDecision {
  return { ok: false, reason, message };
}

export function authorizeRegistration(input: {
  existing: SessionRecord | null;
  request: RegistrationRequest;
  liveOwner: boolean;
  now: number;
}): RegistrationDecision {
  if (input.liveOwner) {
    return refused('owner_exists', 'Ya hay un propietario para esta conversación.');
  }
  const request = input.request;
  const existing = input.existing;
  if (!existing) {
    if (request.intent === 'recover' || request.intent === 'reconnect') {
      return refused('session_missing', 'No existe la sesión. Relay no abre una conversación nueva.');
    }
    return {
      ok: true,
      kind: 'create',
      session: {
        id: request.id,
        agent: 'grok',
        mode: request.mode,
        grokSessionId: null,
        project: request.project,
        cwd: request.cwd,
        pid: request.pid,
        model: null,
        state: 'STARTING',
        remoteEnabled: request.remoteEnabled,
        createdAt: input.now,
        lastActivityAt: input.now,
        turnStartedAt: null,
        turnDurationMs: null,
        lastResult: null,
        lastResultAvailable: false,
        lastResultComplete: true,
        lastResultNote: null,
        connected: true,
        awaitingReconnect: false,
      },
    };
  }
  if (existing.project !== request.project || !samePath(existing.cwd, request.cwd) || existing.mode !== request.mode) {
    return refused('project_mismatch', 'El proyecto no coincide con la sesión. Relay no recupera otra conversación.');
  }
  if (existing.grokSessionId && request.grokSessionId && existing.grokSessionId !== request.grokSessionId) {
    return refused('identity_mismatch', 'El identificador de Grok no coincide con la sesión.');
  }
  if (request.intent === 'create') {
    return refused('intent_mismatch', 'La sesión ya existe. Relay no la trata como una conversación nueva.');
  }
  const intent: RegistrationIntent = request.intent ?? (
    existing.state === 'STOPPED' || existing.state === 'FAILED' || existing.state === 'COMPLETED' ? 'recover' : 'reconnect'
  );
  if (request.intent === null && (existing.state === 'STOPPED' || existing.state === 'FAILED' || existing.state === 'COMPLETED')) {
    return refused('recovery_required', 'La sesión está en un estado terminal. Hace falta una recuperación explícita.');
  }
  const started = intent === 'recover' ? beginExplicitRecovery(existing.state) : beginReconnect(existing.state);
  if (!started.accepted || started.state !== 'STARTING') {
    const reason = started.reason === 'recovery_required' ? 'recovery_required' : 'not_recoverable';
    const message = reason === 'recovery_required'
      ? 'La sesión está en un estado terminal. Hace falta una recuperación explícita.'
      : 'Ese estado no admite esta operación.';
    return refused(reason, message);
  }
  return {
    ok: true,
    kind: intent,
    session: {
      ...existing,
      connected: true,
      awaitingReconnect: false,
      pid: request.pid,
      remoteEnabled: request.remoteEnabled,
      lastActivityAt: input.now,
      state: 'STARTING',
      turnStartedAt: null,
      grokSessionId: existing.grokSessionId,
      lastResult: existing.lastResult,
      lastResultAvailable: existing.lastResultAvailable,
    },
  };
}

export interface Recovery {
  sessions: SessionRecord[];
  instructions: InstructionRecord[];
}

export function recoverAfterRestart(sessions: SessionRecord[], instructions: InstructionRecord[], now: number): Recovery {
  return {
    sessions: sessions.map((session) => {
      if (isTerminal(session.state)) {
        return { ...session, connected: false, awaitingReconnect: false };
      }
      return { ...session, connected: false, awaitingReconnect: true, lastActivityAt: now };
    }),
    instructions: instructions.map((instruction) => {
      if (instruction.state === 'queued') {
        return {
          ...instruction,
          state: 'rejected',
          deliveryState: 'rejected',
          reason: 'restart_requires_authorization',
          updatedAt: now,
        };
      }
      if (instruction.state === 'sending' || instruction.state === 'accepted') {
        return {
          ...instruction,
          state: 'uncertain',
          deliveryState: 'uncertain',
          reason: 'restart_requires_authorization',
          updatedAt: now,
        };
      }
      return instruction;
    }),
  };
}

export function sessionsPastReconnectGrace(sessions: SessionRecord[], now: number, graceMs: number): string[] {
  return sessions
    .filter((session) => session.awaitingReconnect && !isTerminal(session.state) && now - session.lastActivityAt > graceMs)
    .map((session) => session.id);
}

function controlLost(report: HeartbeatReport): boolean {
  return !report.processAlive || !report.receiverAlive;
}

function confirmsIdle(report: HeartbeatReport): boolean {
  return report.state === 'IDLE'
    && report.localState === 'IDLE'
    && !report.promptOpen
    && report.processAlive
    && report.ipcConnected
    && report.receiverAlive
    && report.agentTransportOpen
    && !report.uncertainDelivery;
}

function confirmsRunning(report: HeartbeatReport): boolean {
  return report.state === 'RUNNING'
    && report.localState === 'RUNNING'
    && report.promptOpen
    && report.processAlive
    && report.ipcConnected
    && report.receiverAlive
    && report.agentTransportOpen
    && !report.uncertainDelivery;
}

export function heartbeatRecovery(
  session: SessionRecord,
  report: HeartbeatReport,
  uncertainOutstanding = false,
): SessionEvent | null {
  if (!session.connected || isTerminal(session.state)) {
    return null;
  }
  if (!report.agentTransportOpen || report.localState === 'DISCONNECTED') {
    return { type: 'disconnected' };
  }
  if (!report.ipcConnected) {
    return { type: 'disconnected' };
  }
  if (report.localState === 'FAILED') {
    return { type: 'turn_failed' };
  }
  if (controlLost(report)) {
    return session.state === 'UNKNOWN' ? null : { type: 'signal_lost' };
  }
  if (report.uncertainDelivery || uncertainOutstanding) {
    if (session.state === 'IDLE' || session.state === 'STARTING') {
      return { type: 'signal_lost' };
    }
    return null;
  }
  if (report.localState === 'UNKNOWN' || report.state === 'UNAVAILABLE') {
    if (session.state === 'UNKNOWN') {
      return null;
    }
    if (session.state === 'STARTING' && report.localState === 'STARTING') {
      return null;
    }
    if (session.state === 'WAITING_PERMISSION' && report.localState === 'WAITING_PERMISSION') {
      return null;
    }
    if (session.state === 'RUNNING' && report.localState === 'RUNNING') {
      return null;
    }
    return { type: 'signal_lost' };
  }
  if (session.state !== 'UNKNOWN') {
    return null;
  }
  if (confirmsRunning(report)) {
    return { type: 'evidence', state: 'RUNNING' };
  }
  if (confirmsIdle(report)) {
    return { type: 'evidence', state: 'IDLE' };
  }
  return null;
}
