import { isSessionId } from '../core/ids.js';
import type { AgentCapabilities } from '../acp/capabilities.js';
import { chooseRestoreMethod } from '../acp/capabilities.js';
import type { SessionRecord } from '../sessions/types.js';

export type RecoveryKind = 'runtime_active' | 'agent_exited' | 'coordinator_restarted';

export type RecoveryPlan =
  | { action: 'create'; relaySessionId: string }
  | { action: 'attach'; sessionId: string; kind: 'runtime_active'; message: string }
  | { action: 'needs_agent'; relaySessionId: string; grokSessionId: string; kind: 'agent_exited' | 'coordinator_restarted' }
  | { action: 'refuse'; message: string };

export type CapabilityPlan =
  | { action: 'new' }
  | { action: 'restore'; method: 'session/resume' | 'session/load'; grokSessionId: string; relaySessionId: string; kind: 'agent_exited' | 'coordinator_restarted' }
  | { action: 'refuse'; message: string };

function samePath(left: string, right: string): boolean {
  return left.replace(/\//g, '\\').replace(/\\+$/, '').toLowerCase() === right.replace(/\//g, '\\').replace(/\\+$/, '').toLowerCase();
}

function liveShared(input: { cwd: string; sessions: readonly SessionRecord[]; liveSessionIds: readonly string[] }): SessionRecord[] {
  const live = new Set(input.liveSessionIds);
  return input.sessions.filter((session) => session.mode === 'shared' && live.has(session.id) && samePath(session.cwd, input.cwd));
}

export function planBeforeSpawn(input: {
  requestedId: string | null;
  cwd: string;
  sessions: readonly SessionRecord[];
  liveSessionIds: readonly string[];
  newRelayId: string;
}): RecoveryPlan {
  if (!input.requestedId) {
    const running = liveShared(input);
    if (running.length > 1) {
      return { action: 'refuse', message: 'Hay varias sesiones compartidas activas en este proyecto. Indica el identificador con relay attach.' };
    }
    const current = running[0];
    if (current) {
      return {
        action: 'attach',
        sessionId: current.id,
        kind: 'runtime_active',
        message: `La sesión ${current.id} sigue activa. Relay no abre otra conversación.`,
      };
    }
    return { action: 'create', relaySessionId: input.newRelayId };
  }
  const matches = input.sessions.filter((session) => session.id === input.requestedId || session.grokSessionId === input.requestedId);
  if (matches.length > 1) {
    return { action: 'refuse', message: 'El identificador coincide con más de una sesión. Relay no elige una conversación nueva.' };
  }
  const session = matches[0];
  if (session) {
    if (input.liveSessionIds.includes(session.id)) {
      return {
        action: 'attach',
        sessionId: session.id,
        kind: 'runtime_active',
        message: `La sesión ${session.id} sigue activa. Usa relay attach ${session.id}.`,
      };
    }
    if (!session.grokSessionId) {
      return { action: 'refuse', message: 'No hay un identificador de sesión de Grok para recuperar. Relay no abre una conversación nueva.' };
    }
    return {
      action: 'needs_agent',
      relaySessionId: session.id,
      grokSessionId: session.grokSessionId,
      kind: session.awaitingReconnect ? 'coordinator_restarted' : 'agent_exited',
    };
  }
  if (isSessionId(input.requestedId)) {
    return { action: 'refuse', message: `No existe la sesión ${input.requestedId}. Relay no abre una conversación nueva.` };
  }
  if (input.requestedId.trim().length === 0 || input.requestedId.length > 200 || /\s/.test(input.requestedId)) {
    return { action: 'refuse', message: 'El identificador de sesión no es válido. Relay no abre una conversación nueva.' };
  }
  return {
    action: 'needs_agent',
    relaySessionId: input.newRelayId,
    grokSessionId: input.requestedId,
    kind: 'agent_exited',
  };
}

export function planAfterCapabilities(intent: RecoveryPlan, capabilities: AgentCapabilities): CapabilityPlan {
  if (intent.action === 'refuse' || intent.action === 'attach') {
    return { action: 'refuse', message: intent.action === 'attach' ? intent.message : intent.message };
  }
  if (intent.action === 'create') {
    return { action: 'new' };
  }
  const method = chooseRestoreMethod(capabilities);
  if (!method) {
    return {
      action: 'refuse',
      message: 'El agente no anunció sessionCapabilities.resume ni loadSession. Relay no llama a session/resume ni a session/load y no abre una conversación nueva.',
    };
  }
  return {
    action: 'restore',
    method,
    grokSessionId: intent.grokSessionId,
    relaySessionId: intent.relaySessionId,
    kind: intent.kind,
  };
}

export function recoveryLabel(kind: RecoveryKind): string {
  switch (kind) {
    case 'runtime_active':
      return 'Reconexión al runtime activo.';
    case 'agent_exited':
      return 'Recuperación después de terminar el proceso del agente.';
    case 'coordinator_restarted':
      return 'Recuperación después de reiniciar el coordinador.';
    default: {
      const unexpected: never = kind;
      return String(unexpected);
    }
  }
}

export const RESTORE_DOES_NOT_REPLAY = 'Las instrucciones pendientes o inciertas no se restauran ni se ejecutan.';
