export interface SessionMethodCapabilities {
  list: boolean;
  resume: boolean;
  close: boolean;
}

export interface AgentCapabilities {
  loadSession: boolean;
  session: SessionMethodCapabilities;
  protocolVersion: number | null;
}

export interface ListedSession {
  sessionId: string;
  cwd: string | null;
  title: string | null;
}

function record(value: unknown): Record<string, unknown> | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return null;
  }
  return value as Record<string, unknown>;
}

function advertised(value: unknown): boolean {
  return value !== null && value !== undefined && typeof value === 'object';
}

export function emptyCapabilities(): AgentCapabilities {
  return {
    loadSession: false,
    session: { list: false, resume: false, close: false },
    protocolVersion: null,
  };
}

export function readAgentCapabilities(initialized: unknown): AgentCapabilities {
  const root = record(initialized);
  if (!root) {
    return emptyCapabilities();
  }
  const protocolVersion = typeof root.protocolVersion === 'number' && Number.isFinite(root.protocolVersion)
    ? root.protocolVersion
    : null;
  const agent = record(root.agentCapabilities);
  if (!agent) {
    return { ...emptyCapabilities(), protocolVersion };
  }
  const session = record(agent.sessionCapabilities);
  return {
    loadSession: agent.loadSession === true,
    session: {
      list: session ? advertised(session.list) : false,
      resume: session ? advertised(session.resume) : false,
      close: session ? advertised(session.close) : false,
    },
    protocolVersion,
  };
}

export function chooseRestoreMethod(capabilities: AgentCapabilities): 'session/resume' | 'session/load' | null {
  if (capabilities.session.resume) {
    return 'session/resume';
  }
  if (capabilities.loadSession) {
    return 'session/load';
  }
  return null;
}

export function initializeParams(version: string): {
  protocolVersion: 1;
  clientCapabilities: { fs: { readTextFile: false; writeTextFile: false }; terminal: false };
  clientInfo: { name: string; version: string };
} {
  return {
    protocolVersion: 1,
    clientCapabilities: {
      fs: { readTextFile: false, writeTextFile: false },
      terminal: false,
    },
    clientInfo: { name: 'aeropink-relay', version },
  };
}

export function sessionSetupParams(sessionId: string, cwd: string): { sessionId: string; cwd: string; mcpServers: [] } {
  return { sessionId, cwd, mcpServers: [] };
}

export function newSessionParams(cwd: string): { cwd: string; mcpServers: [] } {
  return { cwd, mcpServers: [] };
}

export function listSessionsParams(cwd: string, cursor: string | null): { cwd: string; cursor: string | null } {
  return { cwd, cursor };
}

export function readSessionList(result: unknown): { sessions: ListedSession[]; nextCursor: string | null } {
  const root = record(result);
  if (!root) {
    return { sessions: [], nextCursor: null };
  }
  const rows = Array.isArray(root.sessions) ? root.sessions : [];
  const sessions: ListedSession[] = [];
  for (const row of rows) {
    const item = record(row);
    const sessionId = item && typeof item.sessionId === 'string' ? item.sessionId.trim() : '';
    if (sessionId.length === 0 || sessionId.length > 200) {
      continue;
    }
    const cwd = item && typeof item.cwd === 'string' && item.cwd.length <= 1000 ? item.cwd : null;
    const title = item && typeof item.title === 'string' && item.title.trim().length > 0 && item.title.length <= 200
      ? item.title.trim()
      : null;
    sessions.push({ sessionId, cwd, title });
  }
  const next = root.nextCursor;
  const nextCursor = typeof next === 'string' && next.length > 0 && next.length <= 200 ? next : null;
  return { sessions, nextCursor };
}

export function sessionIdOf(result: unknown): string | null {
  const root = record(result);
  const id = root && typeof root.sessionId === 'string' ? root.sessionId.trim() : '';
  return id.length > 0 && id.length <= 200 ? id : null;
}
