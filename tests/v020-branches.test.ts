import { PassThrough } from 'node:stream';
import { describe, expect, it, vi } from 'vitest';
import { JsonRpcPeer } from '../src/acp/jsonrpc.js';
import { readAgentCapabilities, readSessionList } from '../src/acp/capabilities.js';
import { foldVisibleUpdate, emptyFold, foldedText, readConfigOptions, readPermissionRequest, readToolActivity } from '../src/acp/updates.js';
import { createRelayContext } from '../src/app/context.js';
import { ConnectionHub } from '../src/coordinator/hub.js';
import { parseClientEvent } from '../src/coordinator/protocol.js';
import { SessionGate } from '../src/sessions/gate.js';
import { decidePrompt, decideStop } from '../src/sessions/route.js';
import { classifyKey, createEditor, reduceEditor } from '../src/shared/console.js';
import { outcomeOf, settleTurn, promptAccepted, cancelRequested, idleTurn } from '../src/shared/drive.js';
import { formatHistory, presentHistory, trimEvents, userEvent, type ConversationEvent } from '../src/shared/events.js';
import { deliveryFor, executionFor, executionFromOutcome, isDeliveryState, isExecutionState, isOrigin } from '../src/shared/instructions.js';
import { parseStoredConfig, planModelChange } from '../src/shared/models.js';
import { applyPermissionResolution, resolvePermission } from '../src/shared/permissions.js';
import { planAfterCapabilities, planBeforeSpawn } from '../src/shared/recovery.js';
import { decideSharedPrompt, decideSharedStop } from '../src/shared/routing.js';
import { enqueueInstruction } from '../src/shared/submit.js';
import { runAttachClient, runSharedOwner, readLookupPayload, readReadyPayload, projectNameOf, type SharedAgent, type SharedChannel, type SharedOwnerOptions } from '../src/runtime/shared-session.js';
import { handleTelegramUpdate } from '../src/telegram/dispatch.js';
import { messageUpdate, session, tempDirectory } from './helpers.js';
import path from 'node:path';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';

const SESSION = 's000000000001';

function queueChannel(): SharedChannel & { sent: unknown[]; push(message: unknown): void; fail(): void } {
  const sent: unknown[] = [];
  const queued: unknown[] = [];
  let waiter: ((result: { status: 'message'; message: unknown } | { status: 'closed' } | { status: 'cancelled' }) => void) | null = null;
  let open = true;
  return {
    sent,
    push(message) {
      if (!open) {
        return;
      }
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
      const body = message as { type?: string; event?: { type?: string } };
      if (body.type === 'event' && body.event?.type === 'ready') {
        const applied = { type: 'applied', state: 'IDLE', accepted: true };
        if (waiter) {
          const current = waiter;
          waiter = null;
          current({ status: 'message', message: applied });
        } else {
          queued.push(applied);
        }
      }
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
        waiter = resolve;
        signal.addEventListener('abort', () => {
          if (waiter === resolve) {
            waiter = null;
          }
          resolve({ status: 'cancelled' });
        }, { once: true });
      });
    },
  };
}

interface AgentBehavior {
  protocol?: number;
  resume?: boolean;
  load?: boolean;
  list?: boolean;
  close?: boolean;
  listed?: string[];
  alwaysCursor?: boolean;
  failInitialize?: boolean;
  failList?: boolean;
  failSession?: boolean;
  failConfig?: boolean;
  failClose?: boolean;
  emptyConfig?: boolean;
  missingSessionId?: boolean;
  prompt: 'ok' | 'busy';
  notify: boolean;
  dead: boolean;
}

function fakeAgent(behavior: AgentBehavior): SharedAgent & {
  calls: string[];
  resolvePrompt(value: unknown): void;
  rejectPrompt(): void;
  emit(method: string, params: unknown): void;
  emitPermission(params: unknown): void;
} {
  const calls: string[] = [];
  let onUpdate: (method: string, params: unknown) => void = () => undefined;
  let onPermission: (params: unknown) => void = () => undefined;
  let resolveCurrent: (value: unknown) => void = () => undefined;
  let rejectCurrent: (error: Error) => void = () => undefined;
  return {
    pid: 7,
    calls,
    resolvePrompt(value) {
      resolveCurrent(value);
    },
    rejectPrompt() {
      rejectCurrent(new Error('closed'));
    },
    emit(method, params) {
      onUpdate(method, params);
    },
    emitPermission(params) {
      onPermission(params);
    },
    request(method) {
      calls.push(method);
      if (behavior.failInitialize && method === 'initialize') {
        return Promise.reject(new Error('init'));
      }
      if (behavior.failList && method === 'session/list') {
        return Promise.reject(new Error('list'));
      }
      if (behavior.failSession && (method === 'session/new' || method === 'session/load' || method === 'session/resume')) {
        return Promise.reject(new Error('session'));
      }
      if (method === 'initialize') {
        return Promise.resolve({
          protocolVersion: behavior.protocol ?? 1,
          agentCapabilities: {
            loadSession: behavior.load === true,
            sessionCapabilities: {
              ...(behavior.resume ? { resume: {} } : {}),
              ...(behavior.list ? { list: {} } : {}),
              ...(behavior.close ? { close: {} } : {}),
            },
          },
        });
      }
      if (method === 'session/list') {
        return Promise.resolve({
          sessions: (behavior.listed ?? ['grok-1']).map((sessionId) => ({ sessionId, cwd: 'C:\\work', title: 'Trabajo' })),
          nextCursor: behavior.alwaysCursor ? 'next' : null,
        });
      }
      if (method === 'session/load') {
        onUpdate('session/update', { update: { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'no' } } });
        onUpdate('session/update', { update: { sessionUpdate: 'tool_call', toolCallId: 'tr', title: 'read', kind: 'read', status: 'completed' } });
        onUpdate('session/update', { update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'previo' } } });
        return Promise.resolve({ sessionId: 'grok-1' });
      }
      if (method === 'session/set_config_option') {
        if (behavior.failConfig) {
          return Promise.reject(new Error('config'));
        }
        if (behavior.emptyConfig) {
          return Promise.resolve({});
        }
        return Promise.resolve({ configOptions: [{ id: 'model', name: 'Modelo', category: 'model', type: 'select', currentValue: 'grok-2', options: [{ value: 'grok-2', name: 'Grok 2' }] }] });
      }
      if (method === 'session/close') {
        if (behavior.failClose) {
          return Promise.reject(new Error('close'));
        }
        return Promise.resolve({});
      }
      if (behavior.missingSessionId) {
        return Promise.resolve({});
      }
      return Promise.resolve({
        sessionId: 'grok-1',
        configOptions: [{ id: 'model', name: 'Modelo', category: 'model', type: 'select', currentValue: 'grok-2', options: [{ value: 'grok-2', name: 'Grok 2' }] }],
      });
    },
    beginPrompt() {
      if (behavior.prompt === 'busy') {
        return { ok: false, reason: 'busy' as const };
      }
      const done = new Promise((resolve, reject) => {
        resolveCurrent = resolve;
        rejectCurrent = reject;
      });
      return { ok: true as const, done };
    },
    notify() {
      calls.push('session/cancel');
      return behavior.notify;
    },
    onUpdate(listener) {
      onUpdate = listener;
    },
    onPermission(listener) {
      onPermission = listener;
    },
    kill() {
      calls.push('kill');
    },
    exited: () => behavior.dead,
  };
}

async function until(read: () => boolean): Promise<void> {
  await vi.waitFor(() => {
    expect(read()).toBe(true);
  });
}

function ownerInput(agent: SharedAgent, channel: SharedChannel, extra: Partial<SharedOwnerOptions> = {}) {
  const errors: string[] = [];
  const ready: string[] = [];
  const task = runSharedOwner({
    cwd: 'C:\\work',
    project: 'relay',
    resumeId: null,
    sessions: [],
    pendingInstructions: [],
    liveSessionIds: [],
    newRelayId: 's00000000000a',
    io: { write() { return undefined; }, writeError(text) { errors.push(text); } },
    agent,
    channel,
    now: () => 10,
    onReady(sessionId) { ready.push(sessionId); },
    heartbeat: (send) => {
      send();
      return () => undefined;
    },
    ...extra,
  });
  return { errors, ready, task };
}

describe('owner branches', () => {
  it('refuses a live attach, a failed initialize and an unadvertised restore', async () => {
    const live = session({ id: SESSION, mode: 'shared', cwd: 'C:\\work' });
    const attachChannel = queueChannel();
    const attachAgent = fakeAgent({ prompt: 'ok', notify: true, dead: false });
    const attached = ownerInput(attachAgent, attachChannel, { sessions: [live], liveSessionIds: [live.id] });
    expect(await attached.task).toBe(2);
    expect(attachAgent.calls).toContain('kill');
    expect(attachChannel.isOpen()).toBe(false);

    const initChannel = queueChannel();
    const initAgent = fakeAgent({ prompt: 'ok', notify: true, dead: false, failInitialize: true });
    const initialized = ownerInput(initAgent, initChannel);
    expect(await initialized.task).toBe(1);
    expect(initialized.errors.join('\n')).toContain('inicializar');

    const protocolChannel = queueChannel();
    const protocolAgent = fakeAgent({ prompt: 'ok', notify: true, dead: false, protocol: 2 });
    expect(await ownerInput(protocolAgent, protocolChannel).task).toBe(1);

    const stored = session({ id: 's00000000000b', mode: 'shared', cwd: 'C:\\work', grokSessionId: 'grok-1', connected: false });
    const restoreChannel = queueChannel();
    const restoreAgent = fakeAgent({ prompt: 'ok', notify: true, dead: false });
    const restored = ownerInput(restoreAgent, restoreChannel, { resumeId: stored.id, sessions: [stored] });
    expect(await restored.task).toBe(2);
    expect(restored.errors.join('\n')).toContain('no abre una conversación nueva');

    const listChannel = queueChannel();
    const listAgent = fakeAgent({ prompt: 'ok', notify: true, dead: false, load: true, list: true, failList: true });
    const listed = ownerInput(listAgent, listChannel, { resumeId: 'grok-1' });
    expect(await listed.task).toBe(2);
    expect(listed.errors.join('\n')).toContain('session/list falló');

    const pages = queueChannel();
    const paging = fakeAgent({ prompt: 'ok', notify: true, dead: false, load: true, list: true, alwaysCursor: true, listed: ['grok-1'] });
    const paged = ownerInput(paging, pages, { resumeId: 'grok-1' });
    await until(() => pages.sent.some((item) => JSON.stringify(item).includes('register')));
    pages.fail();
    expect(await paged.task).toBe(2);
    expect(paging.calls.filter((call) => call === 'session/list').length).toBeGreaterThanOrEqual(5);
  });

  it('drives prompts, cancellation, model changes and a failed turn', async () => {
    const channel = queueChannel();
    const behavior: AgentBehavior = { prompt: 'ok', notify: true, dead: false, close: true };
    const agent = fakeAgent(behavior);
    const run = ownerInput(agent, channel);
    await until(() => channel.sent.some((item) => JSON.stringify(item).includes('register')));
    channel.push({ type: 'registered' });
    await until(() => run.ready.includes('s00000000000a'));
    channel.push({ type: 'prompt', instructionId: 'i000000000001', text: 'hola', origin: 'telegram' });
    await until(() => channel.sent.some((item) => JSON.stringify(item).includes('"accepted"')));
    agent.emit('session/update', { update: { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'secreto' } } });
    agent.emit('other', {});
    agent.emit('session/update', { update: { sessionUpdate: 'tool_call', toolCallId: 't1', title: 'leer' } });
    agent.emit('session/update', { update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'hola' } } });
    agent.emit('session/update', { update: { sessionUpdate: 'agent_message', content: { type: 'text', text: 'hola' } } });
    agent.emitPermission(null);
    agent.emitPermission({ toolCall: { toolCallId: 'c1', title: 'escribir', kind: 'edit' }, options: [] });
    channel.push({ type: 'prompt', instructionId: 'i000000000002', text: 'otra', origin: 'local' });
    await until(() => channel.sent.some((item) => JSON.stringify(item).includes('"busy"')));
    channel.push({ type: 'cancel', instructionId: 'i000000000001' });
    await until(() => channel.sent.some((item) => JSON.stringify(item).includes('cancel_requested')));
    agent.resolvePrompt({ stopReason: 'cancelled' });
    await until(() => channel.sent.some((item) => JSON.stringify(item).includes('"cancelled"')));
    channel.push({ type: 'model_set', instructionId: 'i000000000003', value: 'grok-2' });
    await until(() => channel.sent.some((item) => JSON.stringify(item).includes('session/set_config_option') || channel.sent.filter((item) => JSON.stringify(item).includes('"accepted"')).length > 1));
    channel.push({ type: 'model_set', instructionId: 'i000000000004', value: 'otro' });
    await until(() => channel.sent.some((item) => JSON.stringify(item).includes('model_unavailable')));
    behavior.prompt = 'busy';
    channel.push({ type: 'prompt', instructionId: 'i000000000005', text: 'no', origin: 'local' });
    await until(() => channel.sent.some((item) => JSON.stringify(item).includes('"uncertain"')));
    behavior.prompt = 'ok';
    channel.push({ type: 'prompt', instructionId: 'i000000000006', text: 'falla', origin: 'local' });
    await until(() => channel.sent.some((item) => JSON.stringify(item).includes('i000000000006')));
    agent.rejectPrompt();
    await until(() => channel.sent.some((item) => JSON.stringify(item).includes('"failed"')));
    behavior.failConfig = true;
    channel.push({ type: 'model_set', instructionId: 'i000000000007', value: 'grok-2' });
    await until(() => channel.sent.some((item) => JSON.stringify(item).includes('model_failed')));
    behavior.failConfig = false;
    behavior.emptyConfig = true;
    channel.push({ type: 'model_set', instructionId: 'i000000000008', value: 'grok-2' });
    await until(() => channel.sent.filter((item) => JSON.stringify(item).includes('"type":"ack"')).length >= 4);
    channel.push({ type: 'cancel', instructionId: 'i000000000009' });
    behavior.notify = false;
    channel.push({ type: 'prompt', instructionId: 'i00000000000a', text: 'activa', origin: 'local' });
    await until(() => channel.sent.some((item) => JSON.stringify(item).includes('i00000000000a') && JSON.stringify(item).includes('accepted')));
    channel.push({ type: 'cancel', instructionId: 'i00000000000a' });
    await until(() => channel.sent.some((item) => JSON.stringify(item).includes('cancel_failed')));
    behavior.failClose = true;
    channel.push([]);
    channel.push({ type: 'shutdown_session' });
    expect(await run.task).toBe(0);
    expect(agent.calls).toContain('session/close');
  });

  it('publishes a load replay only when the local history is empty', async () => {
    const stored = session({ id: 's00000000000b', mode: 'shared', cwd: 'C:\\work', grokSessionId: 'grok-1', connected: false });
    const fresh = queueChannel();
    const agent = fakeAgent({ prompt: 'ok', notify: true, dead: false, load: true });
    const errors: string[] = [];
    const task = runSharedOwner({
      cwd: 'C:\\work',
      project: 'relay',
      resumeId: stored.id,
      sessions: [stored],
      pendingInstructions: [],
      liveSessionIds: [],
      newRelayId: 's00000000000c',
      priorHistory: false,
      io: { write() { return undefined; }, writeError(text) { errors.push(text); } },
      agent,
      channel: fresh,
      now: () => 11,
      heartbeat: () => () => undefined,
    });
    await until(() => fresh.sent.some((item) => JSON.stringify(item).includes('register')));
    fresh.push({ type: 'registered' });
    await until(() => fresh.sent.some((item) => JSON.stringify(item).includes('previo')));
    fresh.push({ type: 'shutdown_session' });
    expect(await task).toBe(0);

    const hidden = queueChannel();
    const again = fakeAgent({ prompt: 'ok', notify: true, dead: false, load: true });
    const second = runSharedOwner({
      cwd: 'C:\\work',
      project: 'relay',
      resumeId: stored.id,
      sessions: [stored],
      pendingInstructions: [{ id: 'i9', sessionId: stored.id, updateId: null, body: '', state: 'queued', reason: null, createdAt: 1, updatedAt: 1 }],
      liveSessionIds: [],
      newRelayId: 's00000000000d',
      priorHistory: true,
      io: { write() { return undefined; }, writeError() { return undefined; } },
      agent: again,
      channel: hidden,
      now: () => 12,
      heartbeat: () => () => undefined,
    });
    await until(() => hidden.sent.some((item) => JSON.stringify(item).includes('register')));
    hidden.push({ type: 'registered' });
    await until(() => hidden.sent.some((item) => JSON.stringify(item).includes('no se restauran')));
    expect(hidden.sent.some((item) => JSON.stringify(item).includes('previo'))).toBe(false);
    hidden.fail();
    expect(await second).toBe(0);
  });

  it('stops when the session id is missing and when the local attach is not a snapshot', async () => {
    const channel = queueChannel();
    const agent = fakeAgent({ prompt: 'ok', notify: true, dead: false, missingSessionId: true });
    const run = ownerInput(agent, channel);
    await until(() => channel.sent.some((item) => JSON.stringify(item).includes('register')));
    channel.push({ type: 'registered' });
    expect(await run.task).toBe(2);
    expect(channel.sent.some((item) => JSON.stringify(item).includes('spawn_failed'))).toBe(true);

    const closed = queueChannel();
    const lines = (async function* () {
      yield '/shutdown';
    })();
    const task = runAttachClient({
      channel: closed,
      sessionId: SESSION,
      io: { write() { return undefined; }, writeError() { return undefined; } },
      lines,
    });
    await until(() => closed.sent.some((item) => JSON.stringify(item).includes('attach')));
    closed.fail();
    expect(await task).toBe(2);

    const other = queueChannel();
    const written: string[] = [];
    let release = (): void => undefined;
    const hold = new Promise<void>((resolve) => {
      release = resolve;
    });
    const attached = runAttachClient({
      channel: other,
      sessionId: SESSION,
      io: { write(text) { written.push(text); }, writeError(text) { written.push(text); } },
      lines: (async function* () {
        yield 'linea\\';
        yield 'sigue';
        yield '   ';
        await hold;
        yield '/detach';
      })(),
    });
    await until(() => other.sent.some((item) => JSON.stringify(item).includes('attach')));
    other.push({ type: 'snapshot', project: null, state: 'IDLE', model: null, events: [] });
    await until(() => other.sent.some((item) => JSON.stringify(item).includes('submit')));
    other.push({ type: 'feed', event: { origin: 'nope' } });
    other.push({ type: 'feed', event: { origin: 'local', body: 'eco' } });
    other.push({ type: 'status', state: 'IDLE' });
    release();
    expect(await attached).toBe(0);
    expect(written.join('\n')).toContain('No hay mensajes visibles');
    expect(other.sent.some((item) => JSON.stringify(item).includes('linea\\nsigue') || JSON.stringify(item).includes('linea\nsigue'))).toBe(true);

    const weird = queueChannel();
    const weirdTask = runAttachClient({
      channel: weird,
      sessionId: SESSION,
      io: { write() { return undefined; }, writeError(text) { written.push(text); } },
      lines: (async function* () { yield '/detach'; })(),
    });
    await until(() => weird.sent.some((item) => JSON.stringify(item).includes('attach')));
    weird.push({ type: 'ready' });
    expect(await weirdTask).toBe(2);
    expect(readReadyPayload('{"ok":true,"sessionId":"no"}').ok).toBe(false);
    expect(readReadyPayload('{"ok":false,"message":"falla"}')).toEqual({ ok: false, message: 'falla', attempt: null });
    expect(readReadyPayload('{"ok":true}')).toMatchObject({ ok: false });
    expect(readLookupPayload(null)).toBeNull();
    expect(readLookupPayload({ type: 'lookup_result', sessions: 'no' })).toBeNull();
    const snapshot = readLookupPayload({
      type: 'lookup_result',
      sessions: [{ id: SESSION, cwd: 'C:\\work' }, { id: 1 }, 'bad', { id: 's000000000002', cwd: 'C:\\other', mode: 'acp', state: 'IDLE', remoteEnabled: false }],
      instructions: [{ id: 'i1', state: 'nope' }, { state: 'queued' }, { id: 'i2', state: 'sending' }],
      liveSessionIds: 'no',
      historySessionIds: [SESSION, 4],
    });
    expect(snapshot?.sessions).toHaveLength(2);
    expect(snapshot?.instructions.map((item) => item.state)).toEqual(['sending']);
    expect(snapshot?.liveSessionIds).toEqual([]);
  });
});

describe('parsers and decisions', () => {
  const target = { id: SESSION, mode: 'shared' as const, state: 'IDLE' as const, remoteEnabled: true, connected: true };

  it('covers recovery, routing, history and permission edges', () => {
    const stored = session({ id: SESSION, mode: 'shared', cwd: 'C:\\work', grokSessionId: null });
    const other = session({ id: 's000000000002', mode: 'shared', cwd: 'C:\\work' });
    expect(planBeforeSpawn({ requestedId: null, cwd: 'C:\\work', sessions: [stored, other], liveSessionIds: [stored.id, other.id], newRelayId: 's000000000009' }).action).toBe('refuse');
    expect(planBeforeSpawn({ requestedId: SESSION, cwd: 'C:\\work', sessions: [stored, { ...stored }], liveSessionIds: [], newRelayId: 's000000000009' }).action).toBe('refuse');
    expect(planBeforeSpawn({ requestedId: SESSION, cwd: 'C:\\work', sessions: [stored], liveSessionIds: [SESSION], newRelayId: 's000000000009' }).action).toBe('attach');
    expect(planBeforeSpawn({ requestedId: SESSION, cwd: 'C:\\work', sessions: [stored], liveSessionIds: [], newRelayId: 's000000000009' }).action).toBe('refuse');
    expect(planBeforeSpawn({ requestedId: '   ', cwd: 'C:\\work', sessions: [], liveSessionIds: [], newRelayId: 's000000000009' }).action).toBe('refuse');
    const intent = planBeforeSpawn({ requestedId: null, cwd: 'C:\\work', sessions: [], liveSessionIds: [], newRelayId: 's000000000009' });
    expect(planAfterCapabilities({ action: 'attach', sessionId: SESSION, kind: 'runtime_active', message: 'activa' }, readAgentCapabilities(null)).action).toBe('refuse');
    expect(planAfterCapabilities(intent, readAgentCapabilities({ protocolVersion: Number.NaN })).action).toBe('new');
    expect(readSessionList({ sessions: [{ sessionId: 'x'.repeat(201), cwd: 'C:\\work', title: '' }, { sessionId: 'ok', cwd: 'C:\\work', title: '  titulo largo  ' }], nextCursor: '' }).sessions[0]?.title).toBe('titulo largo');
    expect(decideSharedPrompt({ sessionId: SESSION, sessions: [target, target], instruction: { ok: true, text: 'a' }, gateHeld: false })).toMatchObject({ reason: 'ambiguous' });
    expect(decideSharedPrompt({ sessionId: SESSION, sessions: [target], instruction: { ok: false, reason: 'empty' }, gateHeld: false })).toMatchObject({ reason: 'invalid_instruction' });
    expect(decideSharedPrompt({ sessionId: SESSION, sessions: [{ ...target, connected: false }], instruction: { ok: true, text: 'a' }, gateHeld: false })).toMatchObject({ reason: 'disconnected' });
    expect(decideSharedPrompt({ sessionId: SESSION, sessions: [{ ...target, state: 'RUNNING' }], instruction: { ok: true, text: 'a' }, gateHeld: true })).toMatchObject({ reason: 'unsafe_state' });
    expect(decideSharedStop({ sessionId: SESSION, sessions: [{ ...target, mode: 'interactive', state: 'RUNNING' }] })).toMatchObject({ reason: 'interactive_unverified' });
    expect(decideSharedStop({ sessionId: SESSION, sessions: [{ ...target, connected: false, state: 'RUNNING' }] })).toMatchObject({ reason: 'disconnected' });
    expect(decidePrompt({ paused: false, selectedId: SESSION, sessions: [target, target], instruction: { ok: true, text: 'a' }, gateHeld: false })).toMatchObject({ reason: 'ambiguous' });
    expect(decideStop({ selectedId: SESSION, sessions: [{ ...target, connected: false, state: 'RUNNING' }] })).toMatchObject({ reason: 'disconnected' });
    expect(deliveryFor('accepted')).toBe('accepted');
    expect(deliveryFor('uncertain')).toBe('uncertain');
    expect(deliveryFor('rejected')).toBe('rejected');
    expect(executionFor('completed', 'failed')).toBe('failed');
    expect(executionFor('completed', null)).toBe('finished');
    expect(executionFromOutcome('cancelled')).toBe('cancelled');
    expect(executionFromOutcome('failed')).toBe('failed');
    expect(isExecutionState('nope')).toBe(false);
    expect(isDeliveryState('nope')).toBe(false);
    expect(isOrigin('nope')).toBe(false);
    expect(outcomeOf(settleTurn(cancelRequested(promptAccepted(idleTurn())), { stopReason: 'cancelled' }, false))).toBe('cancelled');
    const events: ConversationEvent[] = [
      userEvent({ id: 'e1', sessionId: SESSION, instructionId: 'i1', origin: 'telegram', body: 'hola', createdAt: 1, sequence: 1 }),
      { id: 'e2', sessionId: SESSION, instructionId: 'i1', turnId: 'i1', kind: 'agent', visibility: 'user', origin: 'agent', body: 'respuesta', createdAt: 2, sequence: 2, toolKey: null },
      { id: 'e3', sessionId: SESSION, instructionId: 'i1', turnId: 'i1', kind: 'tool', visibility: 'user', origin: 'agent', body: 'leer', createdAt: 3, sequence: 3, toolKey: 't1' },
      { id: 'e4', sessionId: SESSION, instructionId: null, turnId: null, kind: 'permission', visibility: 'user', origin: 'system', body: 'permiso', createdAt: 4, sequence: 4, toolKey: null },
      { id: 'e5', sessionId: SESSION, instructionId: null, turnId: null, kind: 'status', visibility: 'user', origin: 'system', body: 'estado', createdAt: 5, sequence: 5, toolKey: null },
    ];
    const history = formatHistory({ sessionId: SESSION, project: null, state: null, model: 'grok-2', events });
    expect(history).toContain('Grok');
    expect(history).toContain('Herramienta');
    expect(history).toContain('Permiso');
    expect(history).toContain('Estado');
    expect(formatHistory({ sessionId: SESSION, project: 'relay', state: 'IDLE', model: null, events: [] })).toContain('No hay mensajes visibles');
    expect(presentHistory({ requested: null, selected: SESSION, sessions: [{ id: SESSION, project: 'relay', state: 'IDLE', model: null }], events }).code).toBe(0);
    expect(trimEvents([events[0]!], 0)).toEqual(['e1']);
    let editor = createEditor(0, 0);
    expect(reduceEditor(editor, { type: 'history', direction: -1 }).state.draft).toBe('');
    editor = reduceEditor(editor, { type: 'newline' }).state;
    expect(editor.draft).toBe('\n');
    expect(reduceEditor(createEditor(), { type: 'submit' }).submit).toBeNull();
    expect(reduceEditor(editor, { type: 'backspace' }).state.draft.length).toBe(0);
    expect(classifyKey('\u0004', 'IDLE')).toEqual({ type: 'command', command: '/detach' });
    expect(classifyKey('\u007f', 'IDLE').type).toBe('editor');
    expect(classifyKey('\u001b[A', 'IDLE')).toEqual({ type: 'editor', action: { type: 'history', direction: -1 } });
    expect(classifyKey('\u001b[B', 'RUNNING')).toEqual({ type: 'editor', action: { type: 'history', direction: 1 } });
    expect(classifyKey('ab\u0001', 'IDLE')).toEqual({ type: 'editor', action: { type: 'text', text: 'ab' } });
    expect(reduceEditor(createEditor(), { type: 'resize', cols: 0, rows: 0 }).state.cols).toBe(80);
    const blocked = {
      id: 'p000000000001', sessionId: SESSION, toolCallId: 'call', title: null, kind: null, path: null,
      options: [{ optionId: 'once', name: 'Una vez', kind: 'allow_once' as const }, { optionId: 'odd', name: 'Rara', kind: 'unknown' as const }],
      state: 'pending' as const, decisionOptionId: null, reason: null, createdAt: 1, expiresAt: 10_000, resolvedAt: null,
    };
    expect(resolvePermission({ request: blocked, sessionId: 's000000000002', optionId: 'once', now: 1, actorAuthorized: true })).toMatchObject({ reason: 'other_session' });
    expect(resolvePermission({ request: blocked, sessionId: SESSION, optionId: null, now: 1, actorAuthorized: true })).toMatchObject({ outcome: 'cancelled' });
    expect(resolvePermission({ request: blocked, sessionId: SESSION, optionId: 'odd', now: 1, actorAuthorized: true, remoteApprovalEnabled: true })).toMatchObject({ reason: 'unsupported_option' });
    expect(applyPermissionResolution({ ...blocked, state: 'approved' }, { ok: false, reason: 'expired' }, 2).state).toBe('approved');
    expect(parseStoredConfig('x'.repeat(8001))).toEqual([]);
    expect(parseStoredConfig('{"id":"model"}')).toEqual([]);
    expect(parseStoredConfig(JSON.stringify([{ id: '', name: 'n' }, { id: 'model', name: 'Modelo', choices: [{ value: 1 }, { value: 'grok-2', name: 'Grok' }] }]))[0]?.id).toBe('model');
    expect(planModelChange('Grok 2', [{ id: 'model', name: 'Modelo', category: 'model', currentValue: null, choices: [{ value: 'grok-2', name: 'Grok 2' }] }])).toMatchObject({ action: 'set', value: 'grok-2' });
    let fold = emptyFold();
    fold = foldVisibleUpdate(fold, { update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '' } } });
    fold = foldVisibleUpdate(fold, { update: { sessionUpdate: 'agent_message_chunk', content: { type: 'image' } } });
    fold = foldVisibleUpdate(fold, { update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'largo' } } });
    fold = foldVisibleUpdate(fold, { update: { sessionUpdate: 'agent_message', content: { type: 'text', text: 'lar' } } });
    expect(foldedText(fold).text).toBe('largo');
    expect(readToolActivity({ update: { sessionUpdate: 'tool_call_update', toolCallId: 't2', title: 'x' } })?.id).toBe('t2');
    expect(readPermissionRequest({ options: [{ optionId: 'once' }] })?.options[0]?.name).toBe('once');
    expect(readConfigOptions({ configOptions: [{ id: 'model', type: 'select', options: [{ value: '', name: 'no' }, { value: 'grok-2' }] }] })[0]?.choices[0]?.name).toBe('grok-2');
    expect(readAgentCapabilities({ protocolVersion: Number.NaN }).protocolVersion).toBeNull();
    const dir = mkdtempSync(path.join(tmpdir(), 'relay-name-'));
    writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: 'nombre con espacios' }));
    expect(projectNameOf(dir)).toBe(path.basename(dir));
    writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: 4 }));
    expect(projectNameOf(dir)).toBe(path.basename(dir));
    rmSync(dir, { recursive: true, force: true });
  });

  it('parses shared coordinator messages and hub failures', async () => {
    const view = { sessionId: SESSION, toolCallId: 'call', title: 'escribir', kind: 'edit', path: 'a.txt', options: [{ optionId: 'once', name: 'Una vez', kind: 'allow_once' }] };
    const option = { id: 'model', name: 'Modelo', category: 'model', currentValue: 'grok-2', choices: [{ value: 'grok-2', name: 'Grok 2' }] };
    expect(parseClientEvent({ type: 'lookup', cwd: 'C:\\work' })).toMatchObject({ type: 'lookup' });
    expect(parseClientEvent({ type: 'lookup', cwd: '   ' })).toBeNull();
    expect(parseClientEvent({ type: 'attach', sessionId: SESSION })?.type).toBe('attach');
    expect(parseClientEvent({ type: 'attach', sessionId: 'no' })).toBeNull();
    expect(parseClientEvent({ type: 'submit', sessionId: SESSION, text: 'hola' })?.type).toBe('submit');
    expect(parseClientEvent({ type: 'submit', sessionId: SESSION, text: '' })).toBeNull();
    expect(parseClientEvent({ type: 'model_query', sessionId: SESSION, value: 'grok-2' })).toMatchObject({ value: 'grok-2' });
    expect(parseClientEvent({ type: 'model_query', sessionId: SESSION, value: 'x'.repeat(121) })).toBeNull();
    expect(parseClientEvent({ type: 'execution', sessionId: SESSION, instructionId: 'i1', execution: 'cancel_requested' })).toMatchObject({ execution: 'cancel_requested' });
    expect(parseClientEvent({ type: 'execution', sessionId: SESSION, instructionId: 'i1', execution: 'later' })).toBeNull();
    expect(parseClientEvent({ type: 'permission_request', sessionId: SESSION, view })).toMatchObject({ type: 'permission_request' });
    expect(parseClientEvent({ type: 'permission_request', sessionId: SESSION, view: { options: [] } })).toMatchObject({ type: 'permission_request' });
    expect(parseClientEvent({ type: 'permission_request', sessionId: SESSION, view: { options: [{ optionId: '', name: 'a', kind: 'allow_once' }] } })).toBeNull();
    expect(parseClientEvent({ type: 'permission_request', sessionId: 'no', view })).toBeNull();
    expect(parseClientEvent({ type: 'config', sessionId: SESSION, options: [option] })).toMatchObject({ type: 'config' });
    expect(parseClientEvent({ type: 'config', sessionId: SESSION, options: [{ id: 'model', name: 'Modelo', choices: [{ value: '', name: 'no' }] }] })).toBeNull();
    expect(parseClientEvent({ type: 'config', sessionId: SESSION, options: 'no' })).toBeNull();
    expect(parseClientEvent({
      type: 'transcript', sessionId: SESSION, instructionId: null, kind: 'agent', visibility: 'user', origin: 'agent', body: 'hola', replace: false, toolKey: null,
    })).toMatchObject({ replace: false });
    expect(parseClientEvent({
      type: 'transcript', sessionId: SESSION, instructionId: '   ', kind: 'agent', visibility: 'user', origin: 'agent', body: 'hola', toolKey: '   ',
    })).toBeNull();
    expect(parseClientEvent({ type: 'transcript', sessionId: SESSION, kind: 'nope', visibility: 'user', origin: 'agent', body: 'hola' })).toBeNull();
    expect(parseClientEvent({ type: 'unknown' })).toBeNull();
    const hub = new ConnectionHub(30);
    expect(hub.send(SESSION, { type: 'shutdown_session' })).toBe(false);
    let failSend = false;
    hub.attach(SESSION, () => {
      if (failSend) {
        throw new Error('closed');
      }
    });
    expect(hub.send(SESSION, { type: 'shutdown_session' })).toBe(true);
    failSend = true;
    expect(hub.send(SESSION, { type: 'shutdown_session' })).toBe(false);
    failSend = false;
    const pending = hub.request(SESSION, 'i1', { type: 'prompt' });
    await expect(hub.request(SESSION, 'i1', { type: 'prompt' })).resolves.toMatchObject({ reason: 'in_flight' });
    const watcher = (): void => {
      throw new Error('watcher');
    };
    hub.watch(SESSION, watcher);
    hub.feed(SESSION, { type: 'status' });
    hub.unwatch('missing', watcher);
    hub.unwatch(SESSION, watcher);
    hub.unwatch(SESSION, watcher);
    hub.detach(SESSION);
    await expect(pending).resolves.toMatchObject({ reason: 'disconnected' });
    await expect(hub.request('missing', 'i2', {})).resolves.toMatchObject({ reason: 'disconnected' });
  });
});

describe('delivery edges', () => {
  it('rejects invalid, rate-limited and uncertain work without a second send', async () => {
    const { dir, remove } = tempDirectory();
    const store = (await import('../src/storage/store.js')).Store.open(path.join(dir, 'relay.sqlite'));
    let calls = 0;
    const ctx = createRelayContext({
      store,
      now: () => 1_700_000_000_000,
      ids: (() => {
        let n = 0;
        return (prefix: string) => `${prefix}${(n++).toString(16).padStart(12, '0')}`;
      })(),
      delivery: {
        async submit(_sessionId, instructionId) {
          calls += 1;
          if (calls === 1) {
            throw new Error('socket');
          }
          const current = store.getInstruction(instructionId);
          if (current && calls === 2) {
            store.saveInstruction({ ...current, state: 'completed', reason: 'finished' });
          }
          return { disposition: 'accepted' };
        },
        async cancel() {
          return { disposition: 'rejected', reason: 'not_running' };
        },
      },
    });
    store.saveSession(session({ mode: 'shared', state: 'IDLE' }));
    const invalid = await enqueueInstruction(ctx, { origin: 'local', text: '\u0000', updateId: null, sessionId: SESSION, chatId: 'local', kind: 'prompt' });
    expect(invalid.delivery?.reason).toBe('invalid_instruction');
    const lost = await enqueueInstruction(ctx, { origin: 'local', text: 'cae', updateId: null, sessionId: SESSION, chatId: 'local', kind: 'prompt' });
    expect(lost.delivery?.disposition).toBe('uncertain');
    store.saveSession(session({ mode: 'shared', state: 'IDLE' }));
    ctx.releaseAll(SESSION);
    const raced = await enqueueInstruction(ctx, { origin: 'local', text: 'cambia', updateId: null, sessionId: SESSION, chatId: 'local', kind: 'prompt' });
    expect(raced.outgoing).toEqual([]);
    expect(raced.delivery?.disposition).toBe('accepted');
    for (let index = 0; index < 6; index += 1) {
      store.saveSession(session({ mode: 'shared', state: 'IDLE' }));
      ctx.releaseAll(SESSION);
      await enqueueInstruction(ctx, { origin: 'local', text: `n${index}`, updateId: null, sessionId: SESSION, chatId: 'local', kind: 'prompt' });
    }
    store.saveSession(session({ mode: 'shared', state: 'IDLE' }));
    ctx.releaseAll(SESSION);
    const limited = await enqueueInstruction(ctx, { origin: 'local', text: 'demasiado', updateId: null, sessionId: SESSION, chatId: 'local', kind: 'prompt' });
    expect(limited.delivery?.reason).toBe('rate_limited');
    const gate = new SessionGate();
    gate.tryAcquire(SESSION, 'other');
    class OpenGate extends SessionGate {
      override isHeld(): boolean {
        return false;
      }
      override tryAcquire(): boolean {
        return false;
      }
    }
    const busyStore = (await import('../src/storage/store.js')).Store.open(path.join(dir, 'busy.sqlite'));
    const busy = createRelayContext({
      store: busyStore,
      gate: new OpenGate(),
      now: () => 1_700_000_000_000,
      delivery: { async submit() { return { disposition: 'accepted' }; }, async cancel() { return { disposition: 'rejected' }; } },
    });
    busyStore.saveSession(session({ mode: 'shared', state: 'IDLE' }));
    const held = await enqueueInstruction(busy, { origin: 'local', text: 'ocupada', updateId: null, sessionId: SESSION, chatId: 'local', kind: 'prompt' });
    expect(held.delivery?.reason).toBe('busy');
    expect(busyStore.getInstruction(held.instructionId ?? '')?.state).toBe('rejected');
    store.setBinding({ botId: '1', botUsername: 'relay_bot', userId: '42', chatId: '42' }, 1);
    store.setSelection(SESSION);
    store.saveConfigOptions(SESSION, [{ id: 'model', name: 'Modelo', category: 'model', currentValue: 'grok-2', choices: [{ value: 'grok-2', name: 'Grok 2' }] }]);
    const shown = await handleTelegramUpdate(ctx, messageUpdate(20, '/model'));
    expect(JSON.stringify(shown)).toContain('no son consumo facturable');
    const missing = await handleTelegramUpdate(ctx, messageUpdate(21, '/model otro'));
    expect(JSON.stringify(missing)).toContain('no está entre las opciones');
    ctx.releaseAll(SESSION);
    store.saveSession(session({ mode: 'shared', state: 'IDLE' }));
    const configured = createRelayContext({
      store,
      now: () => 1_700_000_000_000,
      delivery: {
        async submit() { return { disposition: 'rejected' }; },
        async cancel() { return { disposition: 'rejected' }; },
        async configure() { return { disposition: 'accepted' }; },
      },
    });
    const changed = await handleTelegramUpdate(configured, messageUpdate(22, '/model grok-2'));
    expect(JSON.stringify(changed)).toContain('no son consumo facturable');
    store.saveSession(session({ mode: 'shared', state: 'RUNNING' }));
    const stopped = await handleTelegramUpdate(configured, messageUpdate(23, '/stop'));
    expect(JSON.stringify(stopped).length).toBeGreaterThan(0);
    const unknown = await handleTelegramUpdate(ctx, callbackUpdateSafe(24));
    expect(JSON.stringify(unknown)).toContain('no disponible');
    busyStore.close();
    store.close();
    remove();
    void gate;
  });
});

function callbackUpdateSafe(updateId: number): unknown {
  return {
    update_id: updateId,
    callback_query: {
      id: `cb-${updateId}`,
      data: 'sel:s000000000099',
      from: { id: 42 },
      message: { chat: { id: 42, type: 'private' } },
    },
  };
}

describe('jsonrpc write failures', () => {
  it('reports a failed write without leaving the prompt open', async () => {
    const input = new PassThrough();
    const output = new PassThrough();
    output.write = () => {
      throw new Error('closed');
    };
    const peer = new JsonRpcPeer(input, output, {
      onNotification() { return undefined; },
      onPermission() { return undefined; },
      onClose() { return undefined; },
    });
    expect(peer.beginPrompt('grok-1', 'hola')).toMatchObject({ ok: false, reason: 'write_failed' });
    expect(peer.notify('session/cancel', {})).toBe(false);
    await expect(peer.request('session/new', {})).rejects.toThrow('closed');
    input.end();
  });
});
