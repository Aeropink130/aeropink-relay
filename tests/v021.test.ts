import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { parseClientEvent } from '../src/coordinator/protocol.js';
import { ConnectionHub } from '../src/coordinator/hub.js';
import { CoordinatorService, type Peer } from '../src/coordinator/service.js';
import { beginExplicitRecovery, isTerminal, transition } from '../src/core/states.js';
import { authorizeRegistration, heartbeatRecovery } from '../src/sessions/recover.js';
import {
  availabilityText,
  canSendDraft,
  createConsoleSurface,
  createEditor,
  feedIdentity,
  flushFeed,
  originLabel,
  reduceEditor,
  renderFeedUpdate,
  restoreDraft,
  submissionNotice,
} from '../src/shared/console.js';
import { classifyConsoleCommand, classifyProcessClose, closeIsExpected, requestedStopForExit } from '../src/shared/shutdown.js';
import { readReadyPayload, runAttachClient, runSharedOwner, type SharedAgent, type SharedChannel } from '../src/runtime/shared-session.js';
import { session } from './helpers.js';
import { Store } from '../src/storage/store.js';

function tempStore(): { store: Store; remove: () => void } {
  const dir = mkdtempSync(path.join(tmpdir(), 'relay-v021-'));
  const store = Store.open(path.join(dir, 'relay.sqlite'));
  return { store, remove: () => { store.close(); rmSync(dir, { recursive: true, force: true }); } };
}

function peer(sent: unknown[]): Peer {
  return {
    send(message) {
      sent.push(message);
    },
    close() {
      sent.push('closed');
    },
  };
}

function serviceFor(store: Store, logs: string[] = []): CoordinatorService {
  return new CoordinatorService(store, 'secret', () => undefined, () => undefined, () => undefined, {
    info(message) {
      logs.push(message);
    },
    error(message) {
      logs.push(message);
    },
  }, new ConnectionHub(50));
}

function authorize(service: CoordinatorService, client: Peer): void {
  service.addPeer(client);
  service.onMessage(client, { type: 'auth', secret: 'secret' });
}

function register(service: CoordinatorService, client: Peer, body: Record<string, unknown>): void {
  service.onMessage(client, { type: 'register', session: body });
}

const shared = {
  id: 's000000000001',
  mode: 'shared' as const,
  project: 'relay',
  cwd: 'C:\\work',
  pid: 4,
  remoteEnabled: true,
};

function strictChannel(): SharedChannel & { sent: unknown[]; push(message: unknown): void; fail(): void } {
  const sent: unknown[] = [];
  const queued: unknown[] = [];
  let waiter: ((result: { status: 'message'; message: unknown } | { status: 'closed' } | { status: 'cancelled' }) => void) | null = null;
  let open = true;
  return {
    sent,
    push(message) {
      if (waiter) {
        const current = waiter;
        waiter = null;
        current({ status: 'message', message });
        return;
      }
      queued.push(message);
    },
    fail() {
      open = false;
      waiter?.({ status: 'closed' });
      waiter = null;
    },
    send(message) {
      sent.push(message);
    },
    isOpen: () => open,
    close() {
      open = false;
      waiter?.({ status: 'closed' });
      waiter = null;
    },
    receive(signal) {
      if (signal.aborted) {
        return Promise.resolve({ status: 'cancelled' });
      }
      if (!open) {
        return Promise.resolve({ status: 'closed' });
      }
      const next = queued.shift();
      if (next !== undefined) {
        return Promise.resolve({ status: 'message', message: next });
      }
      return new Promise((resolve) => {
        const finish = (result: { status: 'message'; message: unknown } | { status: 'closed' } | { status: 'cancelled' }): void => {
          signal.removeEventListener('abort', onAbort);
          resolve(result);
        };
        const onAbort = (): void => {
          waiter = null;
          finish({ status: 'cancelled' });
        };
        waiter = finish;
        signal.addEventListener('abort', onAbort, { once: true });
      });
    },
  };
}

function fakeAgent(behavior: { resume?: boolean; failResume?: boolean } = {}): SharedAgent & { calls: string[] } {
  const calls: string[] = [];
  return {
    calls,
    pid: 9,
    async request(method: string) {
      calls.push(method);
      if (method === 'initialize') {
        return {
          protocolVersion: 1,
          agentCapabilities: { sessionCapabilities: behavior.resume ? { resume: {} } : {} },
        };
      }
      if (method === 'session/resume' && behavior.failResume) {
        throw new Error('resume failed');
      }
      if (method === 'session/new') {
        return { sessionId: 'grok-new' };
      }
      return { sessionId: 'grok-1' };
    },
    beginPrompt() {
      return { ok: false as const, reason: 'closed' as const };
    },
    notify() {
      calls.push('session/cancel');
      return false;
    },
    onUpdate() {
      return undefined;
    },
    onPermission() {
      return undefined;
    },
    kill() {
      calls.push('kill');
    },
    exited: () => false,
  };
}

async function until(read: () => boolean): Promise<void> {
  const started = Date.now();
  while (!read()) {
    if (Date.now() - started > 3_000) {
      throw new Error('timeout');
    }
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

describe('explicit session recovery', () => {
  it('moves STOPPED to STARTING only when recovery is explicit, then IDLE after ready', () => {
    const { store, remove } = tempStore();
    const logs: string[] = [];
    const service = serviceFor(store, logs);
    const stopped = session({
      ...shared,
      state: 'STOPPED',
      connected: false,
      grokSessionId: 'grok-1',
      lastResult: 'anterior',
      lastResultAvailable: true,
      mode: 'shared',
    });
    store.saveSession(stopped);
    store.appendEvent({
      id: 'e000000000001',
      sessionId: stopped.id,
      instructionId: 'i000000000001',
      turnId: 'i000000000001',
      kind: 'agent',
      visibility: 'user',
      origin: 'agent',
      body: 'anterior',
      createdAt: 1,
      sequence: 1,
      toolKey: null,
    });
    store.saveInstruction({
      id: 'i000000000009',
      sessionId: stopped.id,
      updateId: null,
      body: 'pendiente',
      state: 'queued',
      reason: null,
      createdAt: 1,
      updatedAt: 1,
    });
    const other = session({ id: 's000000000002', mode: 'shared', project: 'otro', cwd: 'C:\\other', state: 'IDLE', connected: false });
    store.saveSession(other);
    const denied = peer([]);
    authorize(service, denied);
    register(service, denied, { ...shared, intent: 'create', grokSessionId: 'grok-1' });
    expect(store.getSession(stopped.id)?.state).toBe('STOPPED');
    register(service, denied, { ...shared, pid: 8 });
    expect(store.getSession(stopped.id)?.state).toBe('STOPPED');
    const ownerSent: unknown[] = [];
    const owner = peer(ownerSent);
    authorize(service, owner);
    register(service, owner, { ...shared, cwd: 'C:\\otro', intent: 'recover', grokSessionId: 'grok-1', pid: 8 });
    expect(store.getSession(stopped.id)?.state).toBe('STOPPED');
    register(service, owner, { ...shared, intent: 'recover', grokSessionId: 'otro-grok', pid: 8 });
    expect(store.getSession(stopped.id)?.state).toBe('STOPPED');
    register(service, owner, { ...shared, intent: 'recover', grokSessionId: 'grok-1', pid: 8 });
    expect(ownerSent.at(-1)).toMatchObject({ type: 'registered', state: 'STARTING', kind: 'recover' });
    expect(store.getSession(stopped.id)).toMatchObject({
      state: 'STARTING',
      grokSessionId: 'grok-1',
      lastResult: 'anterior',
      connected: true,
      pid: 8,
    });
    expect(store.listEvents(stopped.id).map((event) => event.body)).toEqual(['anterior']);
    expect(store.getInstruction('i000000000009')?.state).toBe('queued');
    expect(store.getSession(other.id)?.state).toBe('IDLE');
    service.onMessage(denied, { type: 'event', sessionId: stopped.id, event: { type: 'ready' } });
    expect(store.getSession(stopped.id)?.state).toBe('STARTING');
    service.onMessage(denied, { type: 'heartbeat', sessionId: stopped.id, state: 'IDLE', promptOpen: false, processAlive: true, ipcConnected: true, receiverAlive: true, agentTransportOpen: true, localState: 'IDLE', uncertainDelivery: false });
    expect(store.getSession(stopped.id)?.state).toBe('STARTING');
    service.onMessage(owner, { type: 'event', sessionId: stopped.id, event: { type: 'ready' } });
    expect(store.getSession(stopped.id)?.state).toBe('IDLE');
    expect(ownerSent.at(-1)).toMatchObject({ type: 'applied', state: 'IDLE', accepted: true });
    expect(logs.join('\n')).toContain('event=recovery_requested');
    expect(logs.join('\n')).toContain('event=coordinator_confirmed');
    expect(logs.join('\n')).not.toContain('pendiente');
    expect(logs.join('\n')).not.toContain('anterior');
    const late = peer([]);
    authorize(service, late);
    register(service, late, { ...shared, intent: 'recover', grokSessionId: 'grok-1', pid: 10 });
    expect(store.getSession(stopped.id)?.pid).toBe(8);
    remove();
  });

  it('recovers DISCONNECTED and FAILED without letting a heartbeat revive them', () => {
    const disconnected = session({ ...shared, id: 's000000000003', state: 'DISCONNECTED', connected: false, grokSessionId: 'g', mode: 'shared', cwd: 'C:\\work', project: 'relay' });
    const failed = session({ ...shared, id: 's000000000004', state: 'FAILED', connected: false, grokSessionId: 'g2', mode: 'shared' });
    expect(authorizeRegistration({ existing: disconnected, request: { ...shared, id: disconnected.id, intent: 'recover', grokSessionId: 'g', pid: 3 }, liveOwner: false, now: 5 }).ok).toBe(true);
    const revived = authorizeRegistration({ existing: failed, request: { ...shared, id: failed.id, intent: 'recover', grokSessionId: 'g2', pid: 4 }, liveOwner: false, now: 5 });
    expect(revived.ok && revived.session.state).toBe('STARTING');
    expect(authorizeRegistration({ existing: null, request: { ...shared, intent: 'recover', grokSessionId: null, pid: 1 }, liveOwner: false, now: 5 })).toMatchObject({ reason: 'session_missing' });
    expect(authorizeRegistration({ existing: failed, request: { ...shared, id: failed.id, intent: 'recover', grokSessionId: 'g2', pid: 4 }, liveOwner: true, now: 5 })).toMatchObject({ reason: 'owner_exists' });
    expect(authorizeRegistration({ existing: failed, request: { ...shared, id: failed.id, intent: 'reconnect', grokSessionId: 'g2', pid: 4 }, liveOwner: false, now: 5 })).toMatchObject({ reason: 'recovery_required' });
    expect(authorizeRegistration({ existing: { ...failed, state: 'IDLE' }, request: { ...shared, id: failed.id, intent: 'recover', grokSessionId: 'g2', pid: 4 }, liveOwner: false, now: 5 })).toMatchObject({ reason: 'not_recoverable' });
    expect(heartbeatRecovery(failed, {
      state: 'IDLE', promptOpen: false, processAlive: true, ipcConnected: true, receiverAlive: true, agentTransportOpen: true, localState: 'IDLE', uncertainDelivery: false,
    })).toBeNull();
    expect(isTerminal(failed.state)).toBe(true);
    expect(transition(beginExplicitRecovery('FAILED').state, { type: 'ready' }).state).toBe('IDLE');
  });

  it('does not replace a failed resume with session/new and waits for coordinator confirmation', async () => {
    const stored = session({ id: 's00000000000b', mode: 'shared', cwd: 'C:\\work', project: 'relay', grokSessionId: 'grok-1', state: 'STOPPED', connected: false, lastResult: 'antes', lastResultAvailable: true });
    const channel = strictChannel();
    const agent = fakeAgent({ resume: true, failResume: true });
    const ready: string[] = [];
    const errors: string[] = [];
    const logs: string[] = [];
    const task = runSharedOwner({
      cwd: 'C:\\work',
      project: 'relay',
      resumeId: stored.id,
      sessions: [stored],
      pendingInstructions: [{ id: 'i9', sessionId: stored.id, updateId: null, body: 'no reenviar', state: 'uncertain', reason: null, createdAt: 1, updatedAt: 1 }],
      liveSessionIds: [],
      newRelayId: 's00000000000c',
      io: { write() { return undefined; }, writeError(text) { errors.push(text); } },
      agent,
      channel,
      now: () => 11,
      onReady(sessionId) { ready.push(sessionId); },
      heartbeat: () => () => undefined,
      log: { info(message) { logs.push(message); }, error(message) { logs.push(message); } },
    });
    await until(() => channel.sent.some((item) => JSON.stringify(item).includes('"intent":"recover"')));
    channel.push({ type: 'registered', state: 'FAILED' });
    expect(await task).toBe(2);
    expect(agent.calls).not.toContain('session/resume');
    expect(agent.calls).not.toContain('session/new');
    expect(ready).toEqual([]);

    const again = strictChannel();
    const restoring = fakeAgent({ resume: true });
    const confirmed: string[] = [];
    const second = runSharedOwner({
      cwd: 'C:\\work',
      project: 'relay',
      resumeId: stored.id,
      sessions: [stored],
      pendingInstructions: [],
      liveSessionIds: [],
      newRelayId: 's00000000000c',
      io: { write() { return undefined; }, writeError(text) { errors.push(text); } },
      agent: restoring,
      channel: again,
      now: () => 12,
      onReady(sessionId) { confirmed.push(sessionId); },
      heartbeat: () => () => undefined,
    });
    await until(() => again.sent.some((item) => JSON.stringify(item).includes('register')));
    again.push({ type: 'registered', state: 'STARTING', kind: 'recover' });
    await until(() => again.sent.some((item) => JSON.stringify(item).includes('"type":"ready"')));
    expect(confirmed).toEqual([]);
    again.push({ type: 'applied', state: 'STOPPED', accepted: false });
    expect(await second).toBe(2);
    expect(restoring.calls).toContain('session/resume');
    expect(restoring.calls).not.toContain('session/new');
    expect(errors.join('\n')).toContain('no abre una conversación nueva');
  });
});

describe('shared console rendering', () => {
  it('shows one final answer for accumulated, replaced, long and unicode snapshots', () => {
    const editor = createEditor(24, 10);
    let cursor = createConsoleSurface(24, 10, false).cursor;
    const chunks = ['A', 'AER', 'AEROPINK', 'AEROPINK-Móvil-99\n**listo**'];
    const writes: string[] = [];
    for (const body of chunks) {
      const painted = renderFeedUpdate(cursor, editor, { key: 'agent:i1', header: 'Grok', body, partial: true });
      cursor = painted.cursor;
      writes.push(painted.write);
    }
    expect(writes.every((line) => line === '')).toBe(true);
    const replaced = renderFeedUpdate(cursor, editor, { key: 'agent:i1', header: 'Grok', body: 'respuesta distinta — línea larga que supera el ancho útil', partial: false });
    cursor = replaced.cursor;
    expect(replaced.write.split('Grok')).toHaveLength(2);
    expect(replaced.write).toContain('respuesta distinta');
    expect(replaced.write).not.toContain('\nA\n');
    const duplicate = renderFeedUpdate(cursor, editor, { key: 'agent:i1', header: 'Grok', body: 'respuesta distinta — línea larga que supera el ancho útil', partial: false });
    expect(duplicate.write).toBe('');
    const dynamic = createConsoleSurface(40, 10, true).cursor;
    const first = renderFeedUpdate(dynamic, editor, { key: 'agent:i1', header: 'Grok', body: 'AEROPINK', partial: true });
    const second = renderFeedUpdate(first.cursor, editor, { key: 'agent:i1', header: 'Grok', body: 'OTRO', partial: true });
    const third = renderFeedUpdate(second.cursor, editor, { key: 'agent:i1', header: 'Grok', body: 'OTRO', partial: false });
    expect(first.write).toContain('AEROPINK');
    expect(second.write).toContain('\x1b[2K');
    expect(second.write).toContain('OTRO');
    expect(third.write).toBe('');
    const tool = renderFeedUpdate(createConsoleSurface().cursor, editor, { key: 'tool:t1', header: 'Herramienta', body: 'read · a.txt', partial: true });
    const nextTool = renderFeedUpdate(tool.cursor, editor, { key: 'tool:t1', header: 'Herramienta', body: 'read · b.txt', partial: true });
    const flushed = flushFeed(nextTool.cursor, editor);
    expect(tool.write).toBe('');
    expect(flushed.write).toContain('b.txt');
    expect(flushed.write.split('Herramienta')).toHaveLength(2);
    expect(feedIdentity({ origin: 'agent', kind: 'agent', instructionId: 'i1', toolKey: null, id: null }).key).toBe('agent:i1');
    expect(feedIdentity({ origin: 'local', id: 'e1' }).header).toBe('Windows');
    expect(feedIdentity({ origin: 'telegram', toolKey: 'call' }).key).toBe('tool:call');
    expect(feedIdentity({ origin: 'system' }).header).toBe('Relay');
    expect(feedIdentity({ origin: 'agent', kind: 'tool', instructionId: 'i1' }).header).toBe('Herramienta');
    expect(flushFeed(createConsoleSurface().cursor, editor).write).toBe('');
    const held = renderFeedUpdate(createConsoleSurface().cursor, editor, { key: 'a', header: 'Grok', body: 'uno', partial: true });
    const switched = renderFeedUpdate(held.cursor, editor, { key: 'b', header: 'Grok', body: 'dos', partial: true });
    expect(switched.write).toContain('uno');
    expect(switched.write).not.toContain('dos');
    const replacedKey = renderFeedUpdate(switched.cursor, editor, { key: 'c', header: 'Telegram', body: 'tres', partial: false });
    expect(replacedKey.write).toContain('dos');
    expect(replacedKey.write).toContain('tres');
    expect(submissionNotice('accepted', 'IDLE')).toBe('Instrucción aceptada.');
    expect(submissionNotice('uncertain', 'IDLE')).toContain('incierta');
    expect(submissionNotice('rejected', 'STOPPED')).toContain('detenida');
    expect(availabilityText('COMPLETED')).toContain('terminada');
    expect(availabilityText('WAITING_PERMISSION')).toContain('ocupada');
    expect(availabilityText('IDLE')).toContain('admite');
    expect(originLabel('local')).toBe('Windows');
    expect(originLabel('telegram')).toBe('Telegram');
    expect(originLabel('system')).toBe('Relay');
    const kept = restoreDraft(createEditor(), 'distinto');
    expect(kept.draft).toBe('distinto');
  });

  it('keeps one editor, preserves the draft and rejects input while unavailable', async () => {
    const surface = createConsoleSurface(80, 24, false);
    surface.editor = { ...surface.editor, draft: 'pendiente' };
    const channel = strictChannel();
    const written: string[] = [];
    const logs: string[] = [];
    let release = (): void => undefined;
    const hold = new Promise<void>((resolve) => {
      release = resolve;
    });
    const task = runAttachClient({
      channel,
      sessionId: 's000000000001',
      io: { write(text) { written.push(text); }, writeError(text) { written.push(text); } },
      lines: (async function* () {
        yield 'durante el arranque';
        await hold;
        yield '/stop';
        yield '/shutdown';
      })(),
      surface,
      log: { info(message) { logs.push(message); }, error(message) { logs.push(message); } },
    });
    await until(() => channel.sent.some((item) => JSON.stringify(item).includes('attach')));
    channel.push({ type: 'snapshot', project: 'relay', state: 'STARTING', model: null, events: [] });
    await until(() => written.some((line) => line.includes('iniciando o recuperándose')));
    expect(channel.sent.some((item) => JSON.stringify(item).includes('submit'))).toBe(false);
    expect(surface.editor.draft).toContain('durante el arranque');
    expect(surface.editor.draft).toContain('pendiente');
    channel.push({ type: 'feed', event: { origin: 'telegram', body: 'desde telegram', id: 'e9' }, partial: false });
    await until(() => written.join('\n').includes('desde telegram'));
    expect(surface.editor.draft).toContain('pendiente');
    expect(written.join('\n')).toContain('Telegram');
    const promptsBefore = written.filter((line) => line.includes('[STARTING]')).length;
    channel.push({ type: 'status', state: 'STARTING' });
    await new Promise((resolve) => setImmediate(resolve));
    expect(written.filter((line) => line.includes('[STARTING]')).length).toBe(promptsBefore);
    channel.push({
      type: 'feed',
      partial: true,
      event: { origin: 'agent', kind: 'agent', instructionId: 'i000000000001', body: 'A', id: 'e1' },
    });
    channel.push({
      type: 'feed',
      partial: true,
      event: { origin: 'agent', kind: 'agent', instructionId: 'i000000000001', body: 'AEROPINK-Móvil', id: 'e1' },
    });
    await new Promise((resolve) => setImmediate(resolve));
    expect(written.join('\n')).not.toContain('\nA\n');
    channel.push({ type: 'status', state: 'IDLE' });
    const startingPrompts = written.filter((line) => line.includes('[STARTING]')).length;
    await until(() => written.join('\n').includes('AEROPINK-Móvil'));
    expect(written.join('\n').split('Grok').length).toBe(2);
    expect(written.filter((line) => line.includes('[STARTING]')).length).toBe(startingPrompts);
    expect(written.join('\n')).toContain('[IDLE]');
    release();
    await until(() => channel.sent.some((item) => JSON.stringify(item).includes('submit_cancel')));
    channel.push({ type: 'submit_result', disposition: 'rejected', reason: 'not_running' });
    await until(() => channel.sent.some((item) => JSON.stringify(item).includes('shutdown_session')));
    await task;
    expect(channel.sent.some((item) => JSON.stringify(item).includes('durante el arranque'))).toBe(false);
    expect(logs.join('\n')).toContain('event=local_instruction_rejected');
    expect(logs.join('\n')).toContain('kind=turn_cancel');
    expect(logs.join('\n')).toContain('kind=voluntary_stop');
    expect(canSendDraft('IDLE')).toBe(true);
    expect(canSendDraft('STOPPED')).toBe(false);
    expect(submissionNotice('rejected', 'STARTING')).toContain('recuperándose');
    expect(availabilityText('DISCONNECTED')).toContain('desconectada');
    expect(availabilityText('RUNNING')).toContain('ocupada');
    const restored = restoreDraft(reduceEditor(reduceEditor(createEditor(), { type: 'text', text: 'hola' }).state, { type: 'submit' }).state, 'hola');
    expect(restored.draft).toBe('hola');
    expect(restored.history).toEqual([]);
  });
});

describe('unavailable local input', () => {
  it('keeps a STOPPED draft and shows the rejection', async () => {
    const surface = createConsoleSurface(80, 24, false);
    const channel = strictChannel();
    const written: string[] = [];
    const task = runAttachClient({
      channel,
      sessionId: 's000000000001',
      io: { write(text) { written.push(text); }, writeError(text) { written.push(text); } },
      lines: (async function* () {
        yield 'no enviar';
      })(),
      surface,
    });
    await until(() => channel.sent.some((item) => JSON.stringify(item).includes('attach')));
    channel.push({ type: 'snapshot', project: 'relay', state: 'STOPPED', model: null, events: [] });
    await until(() => written.join('\n').includes('detenida'));
    expect(surface.editor.draft).toContain('no enviar');
    expect(channel.sent.some((item) => JSON.stringify(item).includes('"type":"submit"'))).toBe(false);
    await task;
  });
});

describe('close classification', () => {
  it('separates detach, cancellation, voluntary stop, unexpected exit and process failure', () => {
    expect(classifyConsoleCommand('/detach')).toBe('console_detach');
    expect(classifyConsoleCommand('/stop')).toBe('turn_cancel');
    expect(classifyConsoleCommand('/shutdown')).toBe('voluntary_stop');
    expect(requestedStopForExit({ voluntary: true, spawnError: false })).toBe(true);
    expect(requestedStopForExit({ voluntary: true, spawnError: true })).toBe(false);
    expect(requestedStopForExit({ voluntary: false, spawnError: false })).toBe(false);
    expect(classifyProcessClose({ requestedStop: true, code: 1, spawnError: false })).toBe('voluntary_stop');
    expect(classifyProcessClose({ requestedStop: false, code: 1, spawnError: false })).toBe('process_failure');
    expect(classifyProcessClose({ requestedStop: false, code: null, spawnError: false })).toBe('unexpected_disconnect');
    expect(classifyProcessClose({ requestedStop: false, code: 0, spawnError: false })).toBe('process_completed');
    expect(classifyProcessClose({ requestedStop: true, code: 0, spawnError: true })).toBe('process_failure');
    expect(closeIsExpected('console_detach')).toBe(true);
    expect(closeIsExpected('process_failure')).toBe(false);
    expect(closeIsExpected('unexpected_disconnect')).toBe(false);
    expect(parseClientEvent({ type: 'register', session: { ...shared, intent: 'nope' } })).toBeNull();
    expect(parseClientEvent({ type: 'register', session: { ...shared, grokSessionId: 'x'.repeat(201) } })).toBeNull();
    expect(parseClientEvent({ type: 'register', session: { ...shared, intent: 'recover', grokSessionId: 'grok-1' } })).toMatchObject({
      session: { intent: 'recover', grokSessionId: 'grok-1' },
    });
    const file = path.join(mkdtempSync(path.join(tmpdir(), 'relay-ready-')), 'ready.json');
    writeFileSync(file, JSON.stringify({ ok: true, sessionId: 's000000000001', attempt: 'aaaaaaaaaaaaaaaa', state: 'IDLE' }));
    const first = readReadyPayload(readFileSync(file, 'utf8'));
    const stale = readReadyPayload(JSON.stringify({ ok: true, sessionId: 's000000000001', attempt: 'bbbbbbbbbbbbbbbb', state: 'IDLE' }));
    const attached = readReadyPayload(JSON.stringify({ ok: true, sessionId: 's000000000001', attempt: 'aaaaaaaaaaaaaaaa', state: 'ATTACHED' }));
    expect(first).toMatchObject({ ok: true, attempt: 'aaaaaaaaaaaaaaaa', state: 'IDLE' });
    expect(stale.ok && stale.attempt === 'aaaaaaaaaaaaaaaa').toBe(false);
    expect(attached).toMatchObject({ ok: true, state: 'ATTACHED' });
    expect(readReadyPayload('{').ok).toBe(false);
    expect(readReadyPayload(JSON.stringify({ ok: true, sessionId: 's000000000001', attempt: 'aaaaaaaaaaaaaaaa', state: 'RUNNING' })).ok).toBe(false);
    rmSync(path.dirname(file), { recursive: true, force: true });
  });
});
