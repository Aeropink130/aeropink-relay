import { mkdirSync } from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { SESSION_STATES, type SessionState } from '../core/states.js';
import type { Binding } from '../security/authorize.js';
import type { PairingRecord } from '../security/pairing.js';
import { recoverAfterRestart } from '../sessions/recover.js';
import type { InstructionRecord, SessionRecord } from '../sessions/types.js';
import type { ConfigOption, PermissionOption } from '../acp/updates.js';
import { prepareBody, trimEvents, type ConversationEvent, type EventKind, type EventOrigin, type EventVisibility } from '../shared/events.js';
import { planHistoryRepair, type RepairPlan } from './repair.js';
import { boundUnits, MAX_INSTRUCTION_UNITS } from '../shared/limits.js';
import { annotateInstruction, isDeliveryState, isExecutionState, isOrigin } from '../shared/instructions.js';
import { parseStoredConfig } from '../shared/models.js';
import type { PermissionState, StoredPermission } from '../shared/permissions.js';
import { redact } from '../security/redact.js';
import { mergeUsage } from '../usage/aggregate.js';
import type { UsageSample } from '../usage/types.js';

type SqlValue = string | number | bigint | null | Uint8Array;
type Row = Record<string, unknown>;

interface Statement {
  run(...params: SqlValue[]): { changes: number | bigint };
  get(...params: SqlValue[]): Row | undefined;
  all(...params: SqlValue[]): Row[];
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS binding (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  bot_id TEXT NOT NULL,
  bot_username TEXT NOT NULL,
  user_id TEXT NOT NULL,
  chat_id TEXT NOT NULL,
  linked_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS pairing (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  code_hash TEXT NOT NULL,
  expires_at INTEGER NOT NULL,
  failures INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS sessions (
  id TEXT PRIMARY KEY,
  agent TEXT NOT NULL,
  mode TEXT NOT NULL,
  grok_session_id TEXT,
  project TEXT NOT NULL,
  cwd TEXT NOT NULL,
  pid INTEGER,
  model TEXT,
  state TEXT NOT NULL,
  remote_enabled INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  last_activity_at INTEGER NOT NULL,
  turn_started_at INTEGER,
  turn_duration_ms INTEGER,
  last_result TEXT,
  last_result_available INTEGER NOT NULL,
  connected INTEGER NOT NULL,
  awaiting_reconnect INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS instructions (
  id TEXT PRIMARY KEY,
  session_id TEXT,
  update_id INTEGER UNIQUE,
  body TEXT NOT NULL,
  state TEXT NOT NULL,
  reason TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS seen_updates (
  update_id INTEGER PRIMARY KEY,
  seen_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS usage_samples (
  id TEXT PRIMARY KEY,
  session_id TEXT,
  invocation_id TEXT UNIQUE,
  model TEXT,
  input_tokens INTEGER,
  output_tokens INTEGER,
  cache_tokens INTEGER,
  reasoning_tokens INTEGER,
  reported_total INTEGER,
  duration_ms INTEGER,
  equivalent_cost REAL,
  cost_currency TEXT,
  available INTEGER NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS selection (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  session_id TEXT
);
`;

const EVENT_SCHEMA = `
CREATE TABLE IF NOT EXISTS conversation_events (
  id TEXT PRIMARY KEY,
  session_id TEXT NOT NULL,
  instruction_id TEXT,
  turn_id TEXT,
  kind TEXT NOT NULL,
  visibility TEXT NOT NULL,
  origin TEXT NOT NULL,
  body TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  sequence INTEGER NOT NULL,
  tool_key TEXT
);
CREATE INDEX IF NOT EXISTS conversation_events_session ON conversation_events(session_id, sequence);
CREATE TABLE IF NOT EXISTS permission_requests (
  id TEXT PRIMARY KEY,
  session_id TEXT NOT NULL,
  tool_call_id TEXT,
  title TEXT,
  kind TEXT,
  path TEXT,
  options_json TEXT NOT NULL,
  state TEXT NOT NULL,
  decision_option TEXT,
  reason TEXT,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  resolved_at INTEGER
);
`;

function text(value: unknown): string | null {
  return typeof value === 'string' ? value : null;
}

function integer(value: unknown): number | null {
  if (typeof value === 'number' && Number.isFinite(value)) {
    return value;
  }
  if (typeof value === 'bigint') {
    return Number(value);
  }
  return null;
}

function flag(value: unknown): boolean {
  return integer(value) === 1;
}

function sessionState(value: unknown): SessionState {
  const state = text(value);
  return state !== null && SESSION_STATES.includes(state as SessionState) ? (state as SessionState) : 'UNKNOWN';
}

function requiredText(value: unknown, fallback = ''): string {
  return text(value) ?? fallback;
}

export class Store {
  private constructor(private readonly db: DatabaseSync) {}

  static open(file: string): Store {
    mkdirSync(path.dirname(file), { recursive: true });
    const db = new DatabaseSync(file);
    db.exec('PRAGMA journal_mode = WAL');
    db.exec('PRAGMA busy_timeout = 5000');
    db.exec(SCHEMA);
    Store.migrate(db);
    return new Store(db);
  }

  private static migrate(db: DatabaseSync): void {
    db.exec(EVENT_SCHEMA);
    const columns = db.prepare('PRAGMA table_info(instructions)').all() as { name?: string }[];
    const names = new Set(columns.map((column) => column.name).filter((name): name is string => typeof name === 'string'));
    if (!names.has('origin')) {
      db.exec("ALTER TABLE instructions ADD COLUMN origin TEXT NOT NULL DEFAULT 'telegram'");
    }
    if (!names.has('received_at')) {
      db.exec('ALTER TABLE instructions ADD COLUMN received_at INTEGER NOT NULL DEFAULT 0');
    }
    if (!names.has('delivery_state')) {
      db.exec("ALTER TABLE instructions ADD COLUMN delivery_state TEXT NOT NULL DEFAULT 'pending'");
    }
    if (!names.has('execution_state')) {
      db.exec("ALTER TABLE instructions ADD COLUMN execution_state TEXT NOT NULL DEFAULT 'none'");
    }
    const readVersion = (): string | null => {
      const versionRow = db.prepare('SELECT value FROM meta WHERE key = ?').get('schema_version') as { value?: string } | undefined;
      return versionRow?.value ?? null;
    };
    const columnNames = (table: string): Set<string> => {
      const columns = db.prepare(`PRAGMA table_info(${table})`).all() as { name?: string }[];
      return new Set(columns.map((column) => column.name).filter((name): name is string => typeof name === 'string'));
    };
    const version = readVersion();
    if (version === '2' || version === '3') {
      Store.migrateResultColumns(db, columnNames);
      return;
    }
    db.exec('UPDATE instructions SET received_at = created_at WHERE received_at = 0');
    db.exec(`UPDATE instructions SET delivery_state = CASE state
      WHEN 'accepted' THEN 'accepted'
      WHEN 'completed' THEN 'accepted'
      WHEN 'rejected' THEN 'rejected'
      WHEN 'uncertain' THEN 'uncertain'
      ELSE 'pending' END`);
    db.exec(`UPDATE instructions SET execution_state = CASE
      WHEN state = 'accepted' THEN 'running'
      WHEN state = 'completed' AND reason = 'cancelled' THEN 'cancelled'
      WHEN state = 'completed' AND reason = 'failed' THEN 'failed'
      WHEN state = 'completed' THEN 'finished'
      ELSE 'none' END`);
    db.prepare('INSERT INTO meta(key, value) VALUES(?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run('schema_version', '2');
    Store.migrateResultColumns(db, columnNames);
  }

  private static migrateResultColumns(db: DatabaseSync, columnNames: (table: string) => Set<string>): void {
    db.exec('BEGIN');
    try {
      const sessions = columnNames('sessions');
      if (!sessions.has('last_result_complete')) {
        db.exec('ALTER TABLE sessions ADD COLUMN last_result_complete INTEGER NOT NULL DEFAULT 1');
      }
      if (!sessions.has('last_result_note')) {
        db.exec('ALTER TABLE sessions ADD COLUMN last_result_note TEXT');
      }
      const events = columnNames('conversation_events');
      if (!events.has('complete')) {
        db.exec('ALTER TABLE conversation_events ADD COLUMN complete INTEGER NOT NULL DEFAULT 1');
      }
      if (!events.has('incomplete_reason')) {
        db.exec('ALTER TABLE conversation_events ADD COLUMN incomplete_reason TEXT');
      }
      db.prepare('INSERT INTO meta(key, value) VALUES(?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run('schema_version', '3');
      db.exec('COMMIT');
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
  }

  close(): void {
    this.db.close();
  }

  private statement(sql: string): Statement {
    return this.db.prepare(sql) as unknown as Statement;
  }

  getMeta(key: string): string | null {
    const row = this.statement('SELECT value FROM meta WHERE key = ?').get(key);
    return text(row?.value);
  }

  setMeta(key: string, value: string): void {
    this.statement('INSERT INTO meta(key, value) VALUES(?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(key, value);
  }

  getBinding(): Binding | null {
    const row = this.statement('SELECT bot_id, bot_username, user_id, chat_id FROM binding WHERE id = 1').get();
    if (!row) {
      return null;
    }
    return {
      botId: requiredText(row.bot_id),
      botUsername: requiredText(row.bot_username),
      userId: requiredText(row.user_id),
      chatId: requiredText(row.chat_id),
    };
  }

  setBinding(binding: Binding, linkedAt: number): void {
    this.statement(
      `INSERT INTO binding(id, bot_id, bot_username, user_id, chat_id, linked_at)
       VALUES(1, ?, ?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET
         bot_id = excluded.bot_id,
         bot_username = excluded.bot_username,
         user_id = excluded.user_id,
         chat_id = excluded.chat_id,
         linked_at = excluded.linked_at`,
    ).run(binding.botId, binding.botUsername, binding.userId, binding.chatId, linkedAt);
  }

  clearBinding(): void {
    this.statement('DELETE FROM binding WHERE id = 1').run();
  }

  getPendingBot(): { id: string; username: string } | null {
    const id = this.getMeta('pending_bot_id');
    const username = this.getMeta('pending_bot_username');
    if (!id || !username) {
      return null;
    }
    return { id, username };
  }

  setPendingBot(id: string, username: string): void {
    this.setMeta('pending_bot_id', id);
    this.setMeta('pending_bot_username', username);
  }

  getPairing(): PairingRecord | null {
    const row = this.statement('SELECT code_hash, expires_at, failures FROM pairing WHERE id = 1').get();
    if (!row) {
      return null;
    }
    return {
      codeHash: requiredText(row.code_hash),
      expiresAt: integer(row.expires_at) ?? 0,
      failures: integer(row.failures) ?? 0,
    };
  }

  setPairing(record: PairingRecord): void {
    this.statement(
      `INSERT INTO pairing(id, code_hash, expires_at, failures) VALUES(1, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET code_hash = excluded.code_hash, expires_at = excluded.expires_at, failures = excluded.failures`,
    ).run(record.codeHash, record.expiresAt, record.failures);
  }

  clearPairing(): void {
    this.statement('DELETE FROM pairing WHERE id = 1').run();
  }

  recordPairingFailure(): number {
    const current = this.getPairing();
    if (!current) {
      return 0;
    }
    const failures = current.failures + 1;
    this.setPairing({ ...current, failures });
    return failures;
  }

  listSessions(): SessionRecord[] {
    return this.statement('SELECT * FROM sessions ORDER BY created_at ASC').all().map((row) => this.session(row));
  }

  getSession(id: string): SessionRecord | null {
    const row = this.statement('SELECT * FROM sessions WHERE id = ?').get(id);
    return row ? this.session(row) : null;
  }

  saveSession(session: SessionRecord): void {
    this.statement(
      `INSERT INTO sessions(
         id, agent, mode, grok_session_id, project, cwd, pid, model, state, remote_enabled,
         created_at, last_activity_at, turn_started_at, turn_duration_ms, last_result,
         last_result_available, connected, awaiting_reconnect, last_result_complete, last_result_note
       ) VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET
         agent = excluded.agent,
         mode = excluded.mode,
         grok_session_id = excluded.grok_session_id,
         project = excluded.project,
         cwd = excluded.cwd,
         pid = excluded.pid,
         model = excluded.model,
         state = excluded.state,
         remote_enabled = excluded.remote_enabled,
         created_at = excluded.created_at,
         last_activity_at = excluded.last_activity_at,
         turn_started_at = excluded.turn_started_at,
         turn_duration_ms = excluded.turn_duration_ms,
         last_result = excluded.last_result,
         last_result_available = excluded.last_result_available,
         connected = excluded.connected,
         awaiting_reconnect = excluded.awaiting_reconnect,
         last_result_complete = excluded.last_result_complete,
         last_result_note = excluded.last_result_note`,
    ).run(
      session.id,
      session.agent,
      session.mode,
      session.grokSessionId,
      session.project,
      session.cwd,
      session.pid,
      session.model,
      session.state,
      session.remoteEnabled ? 1 : 0,
      session.createdAt,
      session.lastActivityAt,
      session.turnStartedAt,
      session.turnDurationMs,
      session.lastResult,
      session.lastResultAvailable ? 1 : 0,
      session.connected ? 1 : 0,
      session.awaitingReconnect ? 1 : 0,
      session.lastResultComplete === false ? 0 : 1,
      session.lastResultNote,
    );
  }

  getSelection(): string | null {
    const row = this.statement('SELECT session_id FROM selection WHERE id = 1').get();
    return text(row?.session_id);
  }

  setSelection(sessionId: string | null): void {
    if (sessionId === null) {
      this.statement('DELETE FROM selection WHERE id = 1').run();
      return;
    }
    this.statement(
      'INSERT INTO selection(id, session_id) VALUES(1, ?) ON CONFLICT(id) DO UPDATE SET session_id = excluded.session_id',
    ).run(sessionId);
  }

  isPaused(): boolean {
    return this.getMeta('remote_paused') === '1';
  }

  setPaused(paused: boolean): void {
    this.setMeta('remote_paused', paused ? '1' : '0');
  }

  markSeen(updateId: number, at: number): boolean {
    const result = this.statement('INSERT OR IGNORE INTO seen_updates(update_id, seen_at) VALUES(?, ?)').run(updateId, at);
    return Number(result.changes) === 1;
  }

  saveInstruction(instruction: InstructionRecord): void {
    const tracked = annotateInstruction({
      ...instruction,
      body: boundUnits(redact(instruction.body), MAX_INSTRUCTION_UNITS).text,
    });
    this.statement(
      `INSERT INTO instructions(
         id, session_id, update_id, body, state, reason, created_at, updated_at,
         origin, received_at, delivery_state, execution_state
       ) VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET
         session_id = excluded.session_id,
         update_id = excluded.update_id,
         body = excluded.body,
         state = excluded.state,
         reason = excluded.reason,
         updated_at = excluded.updated_at,
         origin = excluded.origin,
         received_at = excluded.received_at,
         delivery_state = excluded.delivery_state,
         execution_state = excluded.execution_state`,
    ).run(
      tracked.id,
      tracked.sessionId,
      tracked.updateId,
      tracked.body,
      tracked.state,
      tracked.reason,
      tracked.createdAt,
      tracked.updatedAt,
      tracked.origin ?? 'telegram',
      tracked.receivedAt ?? tracked.createdAt,
      tracked.deliveryState ?? 'pending',
      tracked.executionState ?? 'none',
    );
  }

  getInstruction(id: string): InstructionRecord | null {
    const row = this.statement('SELECT * FROM instructions WHERE id = ?').get(id);
    return row ? this.instruction(row) : null;
  }

  listInstructions(): InstructionRecord[] {
    return this.statement('SELECT * FROM instructions ORDER BY created_at ASC').all().map((row) => this.instruction(row));
  }

  nextSequence(sessionId: string): number {
    const row = this.statement('SELECT MAX(sequence) AS max_sequence FROM conversation_events WHERE session_id = ?').get(sessionId);
    return (integer(row?.max_sequence) ?? 0) + 1;
  }

  listEvents(sessionId: string): ConversationEvent[] {
    return this.statement('SELECT * FROM conversation_events WHERE session_id = ? ORDER BY sequence ASC, created_at ASC')
      .all(sessionId)
      .map((row) => this.event(row));
  }

  appendEvent(event: ConversationEvent, replace = true): ConversationEvent {
    const prepared = prepareBody(event.body, event.visibility);
    const body = prepared.body;
    const complete = event.complete === false || prepared.complete === false ? 0 : 1;
    const reason = prepared.reason ?? event.incompleteReason ?? null;
    if (event.kind === 'agent' && event.instructionId) {
      const existing = this.statement(
        `SELECT * FROM conversation_events
         WHERE session_id = ? AND instruction_id = ? AND kind = 'agent'
         ORDER BY sequence ASC`,
      ).get(event.sessionId, event.instructionId);
      if (existing) {
        const current = this.event(existing);
        const nextBody = replace ? body : prepareBody(`${current.body}${body}`, event.visibility).body;
        const nextReason = replace ? reason : prepareBody(`${current.body}${body}`, event.visibility).reason;
        this.statement('UPDATE conversation_events SET body = ?, created_at = ?, complete = ?, incomplete_reason = ? WHERE id = ?').run(nextBody, event.createdAt, complete, nextReason, current.id);
        return { ...current, body: nextBody, createdAt: event.createdAt, complete: complete === 1, incompleteReason: nextReason };
      }
    }
    if (event.kind === 'tool' && event.toolKey) {
      const existing = this.statement(
        `SELECT * FROM conversation_events
         WHERE session_id = ? AND tool_key = ? AND kind = 'tool'`,
      ).get(event.sessionId, event.toolKey);
      if (existing) {
        const current = this.event(existing);
        this.statement('UPDATE conversation_events SET body = ?, created_at = ?, complete = ?, incomplete_reason = ? WHERE id = ?').run(body, event.createdAt, complete, reason, current.id);
        return { ...current, body, createdAt: event.createdAt, complete: complete === 1, incompleteReason: reason };
      }
    }
    this.statement(
      `INSERT INTO conversation_events(
         id, session_id, instruction_id, turn_id, kind, visibility, origin, body, created_at, sequence, tool_key, complete, incomplete_reason
       ) VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      event.id,
      event.sessionId,
      event.instructionId,
      event.turnId,
      event.kind,
      event.visibility,
      event.origin,
      body,
      event.createdAt,
      event.sequence,
      event.toolKey,
      complete,
      reason,
    );
    this.trimSession(event.sessionId);
    return { ...event, body, complete: complete === 1, incompleteReason: reason };
  }

  repairHistory(sessionId: string): RepairPlan {
    const session = this.getSession(sessionId);
    if (!session) {
      return { sessionId, apply: false, reason: 'sesion_ausente', eventId: null, body: null };
    }
    const plan = planHistoryRepair(session, this.listEvents(sessionId));
    if (!plan.apply || !plan.eventId || plan.body === null) {
      return plan;
    }
    this.db.exec('BEGIN');
    try {
      this.statement('UPDATE conversation_events SET body = ?, complete = 1, incomplete_reason = NULL WHERE id = ? AND session_id = ?')
        .run(plan.body, plan.eventId, sessionId);
      this.db.exec('COMMIT');
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
    return plan;
  }

  savePermission(row: StoredPermission): void {
    this.statement(
      `INSERT INTO permission_requests(
         id, session_id, tool_call_id, title, kind, path, options_json, state, decision_option, reason, created_at, expires_at, resolved_at
       ) VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET
         state = excluded.state,
         decision_option = excluded.decision_option,
         reason = excluded.reason,
         resolved_at = excluded.resolved_at`,
    ).run(
      row.id,
      row.sessionId,
      row.toolCallId,
      row.title,
      row.kind,
      row.path,
      JSON.stringify(row.options),
      row.state,
      row.decisionOptionId,
      row.reason,
      row.createdAt,
      row.expiresAt,
      row.resolvedAt,
    );
  }

  getPermission(id: string): StoredPermission | null {
    const row = this.statement('SELECT * FROM permission_requests WHERE id = ?').get(id);
    return row ? this.permission(row) : null;
  }

  listPermissions(): StoredPermission[] {
    return this.statement('SELECT * FROM permission_requests ORDER BY created_at ASC').all().map((row) => this.permission(row));
  }

  configOptions(sessionId: string): ConfigOption[] {
    return parseStoredConfig(this.getMeta(`config:${sessionId}`));
  }

  saveConfigOptions(sessionId: string, options: readonly ConfigOption[]): void {
    const payload = JSON.stringify(options);
    if (payload.length > 8_000) {
      return;
    }
    this.setMeta(`config:${sessionId}`, payload);
  }

  private trimSession(sessionId: string): void {
    const events = this.listEvents(sessionId);
    for (const id of trimEvents(events)) {
      this.statement('DELETE FROM conversation_events WHERE id = ?').run(id);
    }
  }

  listUsage(): UsageSample[] {
    return this.statement('SELECT * FROM usage_samples ORDER BY created_at ASC').all().map((row) => this.usage(row));
  }

  saveUsage(sample: UsageSample): UsageSample {
    const existing = this.statement('SELECT * FROM usage_samples WHERE invocation_id = ?').get(sample.invocationId);
    const next = existing ? mergeUsage(this.usage(existing), sample) : sample;
    this.statement(
      `INSERT INTO usage_samples(
         id, session_id, invocation_id, model, input_tokens, output_tokens, cache_tokens,
         reasoning_tokens, reported_total, duration_ms, equivalent_cost, cost_currency, available, created_at
       ) VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(invocation_id) DO UPDATE SET
         model = excluded.model,
         input_tokens = excluded.input_tokens,
         output_tokens = excluded.output_tokens,
         cache_tokens = excluded.cache_tokens,
         reasoning_tokens = excluded.reasoning_tokens,
         reported_total = excluded.reported_total,
         duration_ms = excluded.duration_ms,
         equivalent_cost = excluded.equivalent_cost,
         cost_currency = excluded.cost_currency,
         available = excluded.available`,
    ).run(
      next.id,
      next.sessionId,
      next.invocationId,
      next.model,
      next.inputTokens,
      next.outputTokens,
      next.cacheTokens,
      next.reasoningTokens,
      next.reportedTotal,
      next.durationMs,
      next.equivalentCost,
      next.costCurrency,
      next.available ? 1 : 0,
      next.createdAt,
    );
    return next;
  }

  getOffset(): number {
    const value = this.getMeta('telegram_offset');
    const parsed = value === null ? 0 : Number(value);
    return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : 0;
  }

  setOffset(offset: number): void {
    this.setMeta('telegram_offset', String(offset));
  }

  recover(now: number): void {
    const recovered = recoverAfterRestart(this.listSessions(), this.listInstructions(), now);
    for (const session of recovered.sessions) {
      this.saveSession(session);
    }
    for (const instruction of recovered.instructions) {
      this.saveInstruction(instruction);
    }
  }

  private session(row: Row): SessionRecord {
    return {
      id: requiredText(row.id),
      agent: 'grok',
      mode: row.mode === 'acp' ? 'acp' : row.mode === 'shared' ? 'shared' : 'interactive',
      grokSessionId: text(row.grok_session_id),
      project: requiredText(row.project),
      cwd: requiredText(row.cwd),
      pid: integer(row.pid),
      model: text(row.model),
      state: sessionState(row.state),
      remoteEnabled: flag(row.remote_enabled),
      createdAt: integer(row.created_at) ?? 0,
      lastActivityAt: integer(row.last_activity_at) ?? 0,
      turnStartedAt: integer(row.turn_started_at),
      turnDurationMs: integer(row.turn_duration_ms),
      lastResult: text(row.last_result),
      lastResultAvailable: flag(row.last_result_available),
      lastResultComplete: row.last_result_complete === undefined || row.last_result_complete === null ? true : flag(row.last_result_complete),
      lastResultNote: text(row.last_result_note),
      connected: flag(row.connected),
      awaitingReconnect: flag(row.awaiting_reconnect),
    };
  }

  private instruction(row: Row): InstructionRecord {
    const state = requiredText(row.state, 'uncertain') as InstructionRecord['state'];
    const reason = text(row.reason);
    const origin = isOrigin(row.origin) ? row.origin : 'telegram';
    const received = integer(row.received_at) ?? 0;
    return annotateInstruction({
      id: requiredText(row.id),
      sessionId: text(row.session_id),
      updateId: integer(row.update_id),
      body: requiredText(row.body),
      state,
      reason,
      createdAt: integer(row.created_at) ?? 0,
      updatedAt: integer(row.updated_at) ?? 0,
      origin,
      receivedAt: received > 0 ? received : integer(row.created_at) ?? 0,
      ...(isDeliveryState(row.delivery_state) ? { deliveryState: row.delivery_state } : {}),
      ...(isExecutionState(row.execution_state) ? { executionState: row.execution_state } : {}),
    });
  }

  private event(row: Row): ConversationEvent {
    const kind = text(row.kind);
    const visibility = text(row.visibility);
    const origin = text(row.origin);
    const eventKind: EventKind = kind === 'user' || kind === 'agent' || kind === 'tool' || kind === 'status' || kind === 'permission' || kind === 'system'
      ? kind
      : 'system';
    const eventVisibility: EventVisibility = visibility === 'diagnostic' ? 'diagnostic' : 'user';
    const eventOrigin: EventOrigin = origin === 'local' || origin === 'telegram' || origin === 'agent' || origin === 'system'
      ? origin
      : 'system';
    return {
      id: requiredText(row.id),
      sessionId: requiredText(row.session_id),
      instructionId: text(row.instruction_id),
      turnId: text(row.turn_id),
      kind: eventKind,
      visibility: eventVisibility,
      origin: eventOrigin,
      body: requiredText(row.body),
      createdAt: integer(row.created_at) ?? 0,
      sequence: integer(row.sequence) ?? 0,
      toolKey: text(row.tool_key),
      complete: row.complete === undefined || row.complete === null ? true : flag(row.complete),
      incompleteReason: text(row.incomplete_reason),
    };
  }

  private permission(row: Row): StoredPermission {
    let options: PermissionOption[] = [];
    try {
      const parsed = JSON.parse(requiredText(row.options_json, '[]')) as unknown;
      if (Array.isArray(parsed)) {
        options = parsed.filter((item): item is PermissionOption => Boolean(
          item && typeof item === 'object' && typeof (item as PermissionOption).optionId === 'string',
        ));
      }
    } catch {
      options = [];
    }
    const stateText = text(row.state);
    const state: PermissionState = stateText === 'pending' || stateText === 'denied' || stateText === 'approved' || stateText === 'expired' || stateText === 'rejected'
      ? stateText
      : 'denied';
    return {
      id: requiredText(row.id),
      sessionId: requiredText(row.session_id),
      toolCallId: text(row.tool_call_id),
      title: text(row.title),
      kind: text(row.kind),
      path: text(row.path),
      options,
      state,
      decisionOptionId: text(row.decision_option),
      reason: text(row.reason),
      createdAt: integer(row.created_at) ?? 0,
      expiresAt: integer(row.expires_at) ?? 0,
      resolvedAt: integer(row.resolved_at),
    };
  }

  private usage(row: Row): UsageSample {
    return {
      id: requiredText(row.id),
      sessionId: text(row.session_id),
      invocationId: requiredText(row.invocation_id),
      model: text(row.model),
      inputTokens: integer(row.input_tokens),
      outputTokens: integer(row.output_tokens),
      cacheTokens: integer(row.cache_tokens),
      reasoningTokens: integer(row.reasoning_tokens),
      reportedTotal: integer(row.reported_total),
      durationMs: integer(row.duration_ms),
      equivalentCost: typeof row.equivalent_cost === 'number' ? row.equivalent_cost : null,
      costCurrency: text(row.cost_currency),
      available: flag(row.available),
      createdAt: integer(row.created_at) ?? 0,
    };
  }
}
