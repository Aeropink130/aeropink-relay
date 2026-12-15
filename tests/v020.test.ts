import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { DatabaseSync } from 'node:sqlite';
import { describe, expect, it, vi } from 'vitest';
import { JsonRpcPeer } from '../src/acp/jsonrpc.js';
import {
  chooseRestoreMethod,
  emptyCapabilities,
  initializeParams,
  listSessionsParams,
  newSessionParams,
  readAgentCapabilities,
  readSessionList,
  sessionIdOf,
  sessionSetupParams,
} from '../src/acp/capabilities.js';
import {
  currentModel,
  emptyFold,
  foldVisibleUpdate,
  foldedText,
  isHiddenUpdate,
  readConfigOptions,
  readPermissionRequest,
  readToolActivity,
} from '../src/acp/updates.js';
import { createRelayContext } from '../src/app/context.js';
import { ConnectionHub } from '../src/coordinator/hub.js';
import { CoordinatorService, type Peer } from '../src/coordinator/service.js';
import { parseClientEvent } from '../src/coordinator/protocol.js';
import { ControlChannel, type ControlSocket } from '../src/runtime/control.js';
import {
  bindAgent,
  createAgentSlots,
  describeStartup,
  projectNameOf,
  readLookupPayload,
  readReadyPayload,
  runAttachClient,
  runSharedOwner,
  type SharedAgent,
  type SharedChannel,
} from '../src/runtime/shared-session.js';
import { blocksLiveUpgrade, legacyPipeName, pipeName } from '../src/security/paths.js';
import { heartbeatRecovery } from '../src/sessions/recover.js';
import { SessionGate } from '../src/sessions/gate.js';
import { acpPermissionBoundary } from '../src/shared/audit.js';
import { classifyKey, createEditor, originLabel, reduceEditor } from '../src/shared/console.js';
import { cancelRequested, idleTurn, outcomeOf, promptAccepted, settleTurn } from '../src/shared/drive.js';
import { formatHistory, presentHistory, sanitizeEventBody, toolEventId, trimEvents, userEvent, visibleHistory } from '../src/shared/events.js';
import { annotateInstruction, deliveryFor, executionFor, executionFromOutcome } from '../src/shared/instructions.js';
import { renderMarkdown } from '../src/shared/markdown.js';
import { describeModels, parseStoredConfig, planModelChange, setConfigParams } from '../src/shared/models.js';
import {
  applyPermissionResolution,
  createBlockedPermission,
  expirePermissions,
  formatPermission,
  parsePermissionCallback,
  permissionButtons,
  permissionCallbackData,
  permissionForCallback,
  permissionIdentity,
  resolvePermission,
} from '../src/shared/permissions.js';
import { planAfterCapabilities, planBeforeSpawn, recoveryLabel } from '../src/shared/recovery.js';
import { decideSharedPrompt, decideSharedStop } from '../src/shared/routing.js';
import { enqueueInstruction } from '../src/shared/submit.js';
import { Store } from '../src/storage/store.js';
import { handleTelegramUpdate } from '../src/telegram/dispatch.js';
import { callbackUpdate, messageUpdate, session, tempDirectory } from './helpers.js';

const HOUR = 60 * 60 * 1000;

function tempStore(): { store: Store; remove: () => void } {
  const { dir, remove } = tempDirectory();
  return { store: Store.open(path.join(dir, 'relay.sqlite')), remove: () => remove() };
}

function queueChannel(): SharedChannel & { sent: unknown[]; push(message: unknown): void; fail(): void } {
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
        const onAbort = (): void => {
          if (waiter === resolve) {
            waiter = null;
          }
          resolve({ status: 'cancelled' });
        };
        signal.addEventListener('abort', onAbort, { once: true });
      });
    },
  };
}

function fakeAgent(options?: {
  protocol?: number;
  resume?: boolean;
  load?: boolean;
  list?: boolean;
  close?: boolean;
  listed?: string[];
  failInitialize?: boolean;
  failSession?: boolean;
  prompt?: 'ok' | 'busy';
}): SharedAgent & {
  calls: string[];
  resolvePrompt(value: unknown): void;
  rejectPrompt(): void;
  emit(method: string, params: unknown): void;
  emitPermission(params: unknown): void;
} {
  const calls: string[] = [];
  let onUpdate: (method: string, params: unknown) => void = () => undefined;
  let onPermission: (params: unknown) => void = () => undefined;
  let resolvePrompt: (value: unknown) => void = () => undefined;
  let rejectPrompt: (error: Error) => void = () => undefined;
  const resume = options?.resume ?? false;
  const load = options?.load ?? false;
  const list = options?.list ?? false;
  return {
    pid: 7,
    calls,
    resolvePrompt(value) {
      resolvePrompt(value);
    },
    rejectPrompt() {
      rejectPrompt(new Error('closed'));
    },
    emit(method, params) {
      onUpdate(method, params);
    },
    emitPermission(params) {
      onPermission(params);
    },
    request(method, params) {
      calls.push(method);
      if (options?.failInitialize && method === 'initialize') {
        return Promise.reject(new Error('init'));
      }
      if (options?.failSession && (method === 'session/new' || method === 'session/load' || method === 'session/resume')) {
        return Promise.reject(new Error('session'));
      }
      if (method === 'initialize') {
        return Promise.resolve({
          protocolVersion: options?.protocol ?? 1,
          agentCapabilities: {
            loadSession: load,
            sessionCapabilities: {
              ...(resume ? { resume: {} } : {}),
              ...(list ? { list: {} } : {}),
              ...(options?.close ? { close: {} } : {}),
            },
          },
        });
      }
      if (method === 'session/list') {
        const cursor = (params as { cursor?: string | null }).cursor;
        if (cursor) {
          return Promise.resolve({ sessions: [], nextCursor: null });
        }
        return Promise.resolve({
          sessions: (options?.listed ?? ['grok-1']).map((sessionId) => ({ sessionId, cwd: 'C:\\work', title: 'Trabajo' })),
          nextCursor: 'next',
        });
      }
      if (method === 'session/load') {
        onUpdate('session/update', { update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'previo' } } });
        return Promise.resolve({ sessionId: 'grok-1' });
      }
      if (method === 'session/set_config_option') {
        return Promise.resolve({ configOptions: [{ id: 'model', name: 'Modelo', category: 'model', type: 'select', currentValue: 'grok-2', options: [{ value: 'grok-2', name: 'Grok 2' }] }] });
      }
      if (method === 'session/close') {
        return Promise.resolve({});
      }
      return Promise.resolve({
        sessionId: 'grok-1',
        configOptions: [{ id: 'model', name: 'Modelo', category: 'model', type: 'select', currentValue: 'grok-2', options: [{ value: 'grok-2', name: 'Grok 2' }] }],
      });
    },
    beginPrompt() {
      if (options?.prompt === 'busy') {
        return { ok: false, reason: 'busy' };
      }
      const done = new Promise((resolve, reject) => {
        resolvePrompt = resolve;
        rejectPrompt = reject;
      });
      return { ok: true, done };
    },
    notify() {
      calls.push('session/cancel');
      return true;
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
    exited: () => false,
  };
}

function outgoingText(items: { text?: string }[]): string {
  return items.map((item) => item.text ?? '').join('\n');
}

async function until(read: () => boolean): Promise<void> {
  await vi.waitFor(() => {
    expect(read()).toBe(true);
  });
}

describe('shared ACP capabilities', () => {
  it('reads only advertised restore methods and keeps client tools disabled', () => {
    expect(emptyCapabilities().loadSession).toBe(false);
    expect(readAgentCapabilities(null).protocolVersion).toBeNull();
    expect(readAgentCapabilities({ protocolVersion: 1 }).loadSession).toBe(false);
    const both = readAgentCapabilities({
      protocolVersion: 1,
      agentCapabilities: { loadSession: true, sessionCapabilities: { resume: {}, list: {}, close: {} } },
    });
    expect(chooseRestoreMethod(both)).toBe('session/resume');
    expect(chooseRestoreMethod(readAgentCapabilities({
      protocolVersion: 1,
      agentCapabilities: { loadSession: true, sessionCapabilities: { list: null, resume: null } },
    }))).toBe('session/load');
    expect(chooseRestoreMethod(readAgentCapabilities({
      protocolVersion: 1,
      agentCapabilities: { loadSession: 'yes', sessionCapabilities: {} },
    }))).toBeNull();
    expect(initializeParams('0.2.0').clientCapabilities).toEqual({ fs: { readTextFile: false, writeTextFile: false }, terminal: false });
    expect(newSessionParams('C:\\work').mcpServers).toEqual([]);
    expect(sessionSetupParams('grok-1', 'C:\\work').sessionId).toBe('grok-1');
    expect(listSessionsParams('C:\\work', null).cursor).toBeNull();
    expect(readSessionList({ sessions: [{ sessionId: 'grok-1', cwd: 'C:\\work', title: '  Uno  ' }, { sessionId: '' }], nextCursor: 'n' }).sessions).toHaveLength(1);
    expect(readSessionList(null).sessions).toEqual([]);
    expect(sessionIdOf({ sessionId: 'grok-1' })).toBe('grok-1');
    expect(sessionIdOf({})).toBeNull();
    expect(describeStartup(both, false)).toContain('Nueva');
    expect(describeStartup(both, true)).toContain('session/resume');
    expect(describeStartup(emptyCapabilities(), true)).toContain('Sin capacidad');
  });

  it('folds visible text once, ignores thoughts and keeps tool output out of history', () => {
    let fold = emptyFold();
    fold = foldVisibleUpdate(fold, { update: { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'secreto' } } });
    fold = foldVisibleUpdate(fold, { update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 're' } } });
    fold = foldVisibleUpdate(fold, { update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'spuesta' } } });
    fold = foldVisibleUpdate(fold, { update: { sessionUpdate: 'agent_message', content: { type: 'text', text: 'respuesta' } } });
    expect(foldedText(fold)).toEqual({ available: true, text: 'respuesta' });
    fold = foldVisibleUpdate(fold, { update: { sessionUpdate: 'agent_message', content: { type: 'text', text: 'segunda' } } });
    expect(foldedText(fold).text).toBe('respuesta\n\nsegunda');
    expect(isHiddenUpdate({ update: { sessionUpdate: 'agent_thought', content: { type: 'text', text: 'no' } } })).toBe(true);
    expect(readToolActivity({ update: { sessionUpdate: 'tool_call', toolCallId: 't1', title: 'write', kind: 'edit', status: 'completed', locations: [{ path: 'C:\\work\\a.txt' }], rawOutput: 'secreto' } })).toEqual({
      id: 't1', title: 'write', kind: 'edit', status: 'completed', path: 'C:\\work\\a.txt',
    });
    expect(readToolActivity({ update: { sessionUpdate: 'tool_call' } })).toBeNull();
    const permission = readPermissionRequest({
      sessionId: 's000000000001',
      toolCall: { toolCallId: 'call', title: 'escribir', kind: 'edit', locations: [{ path: 'a.txt' }] },
      options: [{ optionId: 'once', name: 'Una vez', kind: 'allow_once' }, { optionId: 'bad' }],
    });
    expect(permission?.options[0]?.kind).toBe('allow_once');
    expect(readPermissionRequest(null)).toBeNull();
    const options = readConfigOptions({
      configOptions: [
        { id: 'model', name: 'Modelo', category: 'model', type: 'select', currentValue: 'grok-2', options: [{ value: 'grok-2', name: 'Grok 2' }] },
        { id: 'flag', name: 'Flag', type: 'boolean' },
      ],
    });
    expect(currentModel(options)).toBe('grok-2');
    expect(readConfigOptions(null)).toEqual([]);
  });
});

describe('shared decisions', () => {
  const target = { id: 's000000000001', mode: 'shared' as const, state: 'IDLE' as const, remoteEnabled: true, connected: true };

  it('keeps local and telegram destinations independent', () => {
    expect(decideSharedPrompt({
      sessionId: 's000000000001',
      sessions: [target, { ...target, id: 's000000000002' }],
      instruction: { ok: true, text: 'sigue' },
      gateHeld: false,
    })).toEqual({ ok: true, sessionId: 's000000000001', text: 'sigue' });
    expect(decideSharedPrompt({
      sessionId: 's000000000001',
      sessions: [{ ...target, mode: 'acp' }],
      instruction: { ok: true, text: 'sigue' },
      gateHeld: false,
    })).toMatchObject({ ok: false, reason: 'not_shared' });
    expect(decideSharedPrompt({
      sessionId: null,
      sessions: [target],
      instruction: { ok: true, text: 'sigue' },
      gateHeld: false,
    }).ok).toBe(false);
    expect(decideSharedStop({ sessionId: 's000000000001', sessions: [{ ...target, state: 'RUNNING' }] }).ok).toBe(true);
    expect(decideSharedStop({ sessionId: 's000000000001', sessions: [target] })).toMatchObject({ reason: 'not_running' });
    expect(originLabel('local')).toBe('Windows');
    expect(originLabel('telegram')).toBe('Telegram');
  });

  it('plans recovery without opening a new conversation on failure', () => {
    const stored = session({ mode: 'shared', cwd: 'C:\\work', grokSessionId: 'grok-1', awaitingReconnect: true, connected: false });
    expect(planBeforeSpawn({ requestedId: null, cwd: 'C:\\work', sessions: [stored], liveSessionIds: [stored.id], newRelayId: 's000000000009' }).action).toBe('attach');
    expect(planBeforeSpawn({ requestedId: null, cwd: 'C:\\work', sessions: [], liveSessionIds: [], newRelayId: 's000000000009' })).toMatchObject({ action: 'create' });
    expect(planBeforeSpawn({ requestedId: stored.id, cwd: 'C:\\work', sessions: [stored], liveSessionIds: [], newRelayId: 's000000000009' })).toMatchObject({ action: 'needs_agent', kind: 'coordinator_restarted' });
    expect(planBeforeSpawn({ requestedId: 's000000000099', cwd: 'C:\\work', sessions: [], liveSessionIds: [], newRelayId: 's000000000009' }).action).toBe('refuse');
    expect(planBeforeSpawn({ requestedId: 'grok-9', cwd: 'C:\\work', sessions: [], liveSessionIds: [], newRelayId: 's000000000009' })).toMatchObject({ action: 'needs_agent', kind: 'agent_exited' });
    const intent = planBeforeSpawn({ requestedId: stored.id, cwd: 'C:\\work', sessions: [{ ...stored, awaitingReconnect: false }], liveSessionIds: [], newRelayId: 's000000000009' });
    expect(planAfterCapabilities(intent, emptyCapabilities()).action).toBe('refuse');
    expect(planAfterCapabilities(intent, readAgentCapabilities({
      protocolVersion: 1,
      agentCapabilities: { loadSession: true, sessionCapabilities: { resume: {} } },
    }))).toMatchObject({ action: 'restore', method: 'session/resume' });
    expect(recoveryLabel('runtime_active')).toContain('runtime');
    expect(recoveryLabel('agent_exited')).toContain('proceso');
    expect(recoveryLabel('coordinator_restarted')).toContain('coordinador');
  });

  it('does not announce idle for a cancel request and confirms only the agent outcome', () => {
    const running = promptAccepted(idleTurn());
    const requested = cancelRequested(running);
    expect(requested.execution).toBe('cancel_requested');
    expect(requested.idleAnnounced).toBe(false);
    expect(outcomeOf(requested)).toBeNull();
    const confirmed = settleTurn(requested, { stopReason: 'cancelled' }, false);
    expect(confirmed).toMatchObject({ execution: 'cancelled', idleAnnounced: true });
    expect(outcomeOf(settleTurn(running, { stopReason: 'end_turn' }, false))).toBe('finished');
    expect(outcomeOf(settleTurn(running, null, true))).toBe('failed');
    expect(settleTurn(idleTurn(), { stopReason: 'end_turn' }, false).phase).toBe('idle');
    expect(cancelRequested(idleTurn()).phase).toBe('idle');
    expect(promptAccepted(running)).toBe(running);
  });

  it('redacts history, replaces streamed text and drops diagnostics first', () => {
    expect(sanitizeEventBody('token: abcdefghijklmnop')).toBe('[redactado]');
    const sessionId = 's000000000001';
    const events = [
      userEvent({ id: 'e1', sessionId, instructionId: 'i1', origin: 'local', body: 'hola', createdAt: 1, sequence: 1 }),
      { id: 'd1', sessionId, instructionId: null, turnId: null, kind: 'system' as const, visibility: 'diagnostic' as const, origin: 'system' as const, body: 'diag', createdAt: 2, sequence: 2, toolKey: null },
    ];
    expect(visibleHistory(events)).toHaveLength(1);
    expect(trimEvents(events, 1)).toEqual(['d1']);
    expect(presentHistory({ requested: null, selected: null, sessions: [], events: [] }).code).toBe(2);
    expect(presentHistory({ requested: 's000000000009', selected: null, sessions: [], events: [] }).text).toContain('no inicia un agente');
    expect(formatHistory({ sessionId, project: 'relay', state: 'IDLE', model: null, events })).toContain('Windows');
    expect(toolEventId(sessionId, 't1')).toMatch(/^t[0-9a-f]{12}$/);
    expect(renderMarkdown('# Titulo\n- punto\n```\ncode largo de ejemplo\n```\n`hola`', 20)).toContain('Titulo');
    expect(deliveryFor('queued')).toBe('pending');
    expect(executionFor('completed', 'cancelled')).toBe('cancelled');
    expect(executionFromOutcome('finished')).toBe('finished');
    expect(annotateInstruction({
      id: 'i1', sessionId, updateId: null, body: 'a', state: 'accepted', reason: null, createdAt: 4, updatedAt: 4,
    }).executionState).toBe('running');
  });

  it('blocks remote approval and resolves each request once', () => {
    const boundary = acpPermissionBoundary();
    expect(boundary.remoteApproval).toBe('blocked');
    expect(boundary.acpArgs.join(' ')).not.toMatch(/bypass|always/i);
    const now = 1_000;
    const request = {
      id: permissionIdentity('s000000000001', 'call', now),
      sessionId: 's000000000001',
      toolCallId: 'call',
      title: 'escribir',
      kind: 'edit',
      path: 'a.txt',
      options: [
        { optionId: 'once', name: 'Una vez', kind: 'allow_once' as const },
        { optionId: 'always', name: 'Siempre', kind: 'allow_always' as const },
        { optionId: 'no', name: 'No', kind: 'reject_once' as const },
        { optionId: 'never', name: 'Nunca', kind: 'reject_always' as const },
      ],
      state: 'pending' as const,
      decisionOptionId: null,
      reason: null,
      createdAt: now,
      expiresAt: now + 120_000,
      resolvedAt: null,
    };
    expect(permissionButtons(request, false)).toEqual([]);
    expect(permissionButtons(request, true).map((row) => row[0]?.data)).toEqual([
      permissionCallbackData(request.id, 0),
      permissionCallbackData(request.id, 2),
    ]);
    expect(parsePermissionCallback(permissionCallbackData(request.id, 0))?.index).toBe(0);
    expect(parsePermissionCallback('prm:nope')).toBeNull();
    expect(resolvePermission({ request: null, sessionId: 's000000000001', optionId: null, now, actorAuthorized: false })).toMatchObject({ reason: 'unauthorized' });
    expect(resolvePermission({ request: null, sessionId: 's000000000001', optionId: null, now, actorAuthorized: true })).toMatchObject({ reason: 'missing' });
    expect(permissionForCallback({ request, claimedSessionId: 's000000000002', optionId: 'once', now, actorAuthorized: true })).toMatchObject({ reason: 'other_session' });
    expect(resolvePermission({ request, sessionId: request.sessionId, optionId: 'once', now, actorAuthorized: true })).toMatchObject({ reason: 'remote_approval_blocked' });
    expect(resolvePermission({ request, sessionId: request.sessionId, optionId: 'always', now, actorAuthorized: true, remoteApprovalEnabled: true })).toMatchObject({ reason: 'global_not_allowed' });
    expect(resolvePermission({ request, sessionId: request.sessionId, optionId: 'never', now, actorAuthorized: true, remoteApprovalEnabled: true })).toMatchObject({ reason: 'global_not_allowed' });
    expect(resolvePermission({ request, sessionId: request.sessionId, optionId: 'missing', now, actorAuthorized: true })).toMatchObject({ reason: 'unknown_option' });
    const allowed = resolvePermission({ request, sessionId: request.sessionId, optionId: 'once', now, actorAuthorized: true, remoteApprovalEnabled: true });
    expect(allowed).toMatchObject({ ok: true, outcome: 'selected' });
    const approved = applyPermissionResolution(request, allowed, now);
    expect(approved.state).toBe('approved');
    expect(resolvePermission({ request: approved, sessionId: request.sessionId, optionId: 'once', now, actorAuthorized: true, remoteApprovalEnabled: true })).toMatchObject({ reason: 'already_resolved' });
    expect(resolvePermission({ request, sessionId: request.sessionId, optionId: 'once', now: request.expiresAt, actorAuthorized: true })).toMatchObject({ reason: 'expired' });
    expect(expirePermissions([request], request.expiresAt)[0]?.state).toBe('expired');
    const rejected = resolvePermission({ request, sessionId: request.sessionId, optionId: 'no', now, actorAuthorized: true });
    expect(applyPermissionResolution(request, rejected, now).state).toBe('rejected');
    expect(applyPermissionResolution(request, { ok: true, outcome: 'cancelled' }, now).state).toBe('denied');
    const blocked = createBlockedPermission({ id: request.id, sessionId: request.sessionId, view: { sessionId: request.sessionId, toolCallId: 'call', title: 'escribir', kind: 'edit', path: 'a.txt', options: request.options }, now });
    expect(formatPermission({ project: 'relay', sessionId: request.sessionId, request: blocked })).toContain('bloqueada');
    expect(describeModels([])).toMatchObject({ available: false });
    const view = describeModels([{ id: 'model', name: 'Modelo', category: 'model', currentValue: 'grok-2', choices: [{ value: 'grok-2', name: 'Grok 2' }] }, { id: 'thought_level', name: 'Esfuerzo', category: 'thought_level', currentValue: 'low', choices: [{ value: 'low', name: 'Bajo' }] }]);
    expect(view.lines.join('\n')).toContain('no son consumo facturable');
    expect(planModelChange('', view.available ? [{ id: 'model', name: 'Modelo', category: 'model', currentValue: 'grok-2', choices: [{ value: 'grok-2', name: 'Grok 2' }] }] : []).action).toBe('show');
    expect(planModelChange('grok-2', [{ id: 'model', name: 'Modelo', category: 'model', currentValue: 'grok-2', choices: [{ value: 'grok-2', name: 'Grok 2' }] }]).action).toBe('set');
    expect(planModelChange('otro', [{ id: 'model', name: 'Modelo', category: 'model', currentValue: null, choices: [] }]).action).toBe('reject');
    expect(planModelChange('low', [{ id: 'thought_level', name: 'Esfuerzo', category: 'thought_level', currentValue: 'low', choices: [{ value: 'low', name: 'Bajo' }] }]).action).toBe('reject');
    expect(parseStoredConfig('no-json')).toEqual([]);
    expect(parseStoredConfig(JSON.stringify([{ id: 'model', name: 'Modelo', category: 'model', currentValue: 'grok-2', choices: [{ value: 'grok-2', name: 'Grok 2' }] }]))[0]?.id).toBe('model');
    expect(setConfigParams('grok-1', 'model', 'grok-2').configId).toBe('model');
  });

  it('edits the local console without injecting keys into Grok', () => {
    let editor = createEditor(20, 8);
    editor = reduceEditor(editor, { type: 'text', text: 'linea\\' }).state;
    const continued = reduceEditor(editor, { type: 'submit' });
    expect(continued.submit).toBeNull();
    expect(continued.state.draft.endsWith('\n')).toBe(true);
    const submitted = reduceEditor(reduceEditor(continued.state, { type: 'text', text: 'sigue' }).state, { type: 'submit' });
    expect(submitted.submit).toBe('linea\nsigue');
    const recalled = reduceEditor(submitted.state, { type: 'history', direction: -1 });
    expect(recalled.state.draft).toContain('sigue');
    expect(reduceEditor(recalled.state, { type: 'backspace' }).state.draft.length).toBeLessThan(recalled.state.draft.length);
    expect(classifyKey('\u0003', 'IDLE')).toEqual({ type: 'command', command: '/detach' });
    expect(classifyKey('\u0003', 'RUNNING')).toEqual({ type: 'command', command: '/stop' });
    expect(classifyKey('\n', 'IDLE')).toEqual({ type: 'editor', action: { type: 'newline' } });
    expect(classifyKey('\r', 'IDLE')).toEqual({ type: 'editor', action: { type: 'submit' } });
    expect(reduceEditor(createEditor(), { type: 'interrupt' }).interrupt).toBe(true);
    expect(reduceEditor(createEditor(), { type: 'resize', cols: 10, rows: 4 }).state.cols).toBe(10);
  });
});

describe('sqlite migration and history', () => {
  it('migrates a v0.1.1 database without replaying instructions', () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'relay-migrate-'));
    const file = path.join(dir, 'relay.sqlite');
    const db = new DatabaseSync(file);
    db.exec(`
      CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      CREATE TABLE instructions (
        id TEXT PRIMARY KEY,
        session_id TEXT,
        update_id INTEGER,
        body TEXT NOT NULL,
        state TEXT NOT NULL,
        reason TEXT,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
    `);
    db.prepare('INSERT INTO instructions(id, session_id, update_id, body, state, reason, created_at, updated_at) VALUES(?, ?, ?, ?, ?, ?, ?, ?)')
      .run('i1', 's000000000001', 1, 'pendiente', 'queued', null, 10, 10);
    db.prepare('INSERT INTO instructions(id, session_id, update_id, body, state, reason, created_at, updated_at) VALUES(?, ?, ?, ?, ?, ?, ?, ?)')
      .run('i2', 's000000000001', 2, 'hecha', 'completed', 'cancelled', 11, 11);
    db.close();
    const store = Store.open(file);
    expect(store.getInstruction('i1')).toMatchObject({ state: 'queued', deliveryState: 'pending', executionState: 'none', origin: 'telegram' });
    expect(store.getInstruction('i2')?.executionState).toBe('cancelled');
    store.recover(50);
    expect(store.getInstruction('i1')).toMatchObject({ state: 'rejected', deliveryState: 'rejected' });
    const kept = store.getInstruction('i2');
    if (kept) {
      store.saveInstruction({ ...kept, executionState: 'cancel_requested' });
    }
    store.close();
    const reopened = Store.open(file);
    expect(reopened.getInstruction('i2')?.executionState).toBe('cancel_requested');
    reopened.saveInstruction({
      id: 'i3', sessionId: 's000000000001', updateId: null, body: 'token: abcdefghijklmnop', state: 'queued', reason: null, createdAt: 12, updatedAt: 12, origin: 'local', receivedAt: 12,
    });
    expect(reopened.getInstruction('i3')?.body).toBe('[redactado]');
    const first = reopened.appendEvent(userEvent({ id: 'e1', sessionId: 's000000000001', instructionId: 'i3', origin: 'local', body: 'hola', createdAt: 13, sequence: reopened.nextSequence('s000000000001') }));
    const replaced = reopened.appendEvent({
      id: 'e2', sessionId: 's000000000001', instructionId: 'i3', turnId: 'i3', kind: 'agent', visibility: 'user', origin: 'agent', body: 're', createdAt: 14, sequence: reopened.nextSequence('s000000000001'), toolKey: null,
    }, false);
    const full = reopened.appendEvent({ ...replaced, id: 'e3', body: 'spuesta', sequence: 3 }, false);
    expect(full.body).toBe('respuesta');
    expect(reopened.listEvents('s000000000001').filter((event) => event.kind === 'agent')).toHaveLength(1);
    reopened.appendEvent({
      id: 'tool', sessionId: 's000000000001', instructionId: 'i3', turnId: 'i3', kind: 'tool', visibility: 'user', origin: 'agent', body: 'edit · a.txt', createdAt: 15, sequence: reopened.nextSequence('s000000000001'), toolKey: 't1',
    });
    reopened.appendEvent({
      id: 'tool2', sessionId: 's000000000001', instructionId: 'i3', turnId: 'i3', kind: 'tool', visibility: 'user', origin: 'agent', body: 'edit · a.txt · completed', createdAt: 16, sequence: 6, toolKey: 't1',
    });
    expect(reopened.listEvents('s000000000001').filter((event) => event.kind === 'tool')).toHaveLength(1);
    for (let index = 0; index < 520; index += 1) {
      reopened.appendEvent({
        id: `x${index}`,
        sessionId: 's000000000001',
        instructionId: null,
        turnId: null,
        kind: 'system',
        visibility: 'diagnostic',
        origin: 'system',
        body: `n${index}`,
        createdAt: 100 + index,
        sequence: reopened.nextSequence('s000000000001'),
        toolKey: null,
      });
    }
    expect(reopened.listEvents('s000000000001').length).toBeLessThanOrEqual(500);
    expect(reopened.listEvents('s000000000001').some((event) => event.id === first.id)).toBe(true);
    reopened.close();
    rmSync(dir, { recursive: true, force: true });
  });
});

describe('one session, two interfaces', () => {
  it('runs a local instruction and then a telegram instruction on the same session', async () => {
    const { store, remove } = tempStore();
    const prompts: { sessionId: string; text: string; origin?: string }[] = [];
    const ctx = createRelayContext({
      store,
      now: () => 1_700_000_000_000,
      ids: (() => {
        let n = 0;
        return (prefix: string) => `${prefix}${(n++).toString(16).padStart(12, '0')}`;
      })(),
      delivery: {
        async submit(sessionId, _instructionId, text, origin) {
          prompts.push({ sessionId, text, origin });
          return { disposition: 'accepted' };
        },
        async cancel() {
          return { disposition: 'accepted' };
        },
      },
    });
    store.saveSession(session({ mode: 'shared', state: 'IDLE' }));
    store.setBinding({ botId: '1', botUsername: 'relay_bot', userId: '42', chatId: '42' }, 1);
    store.setSelection('s000000000002');
    const local = await enqueueInstruction(ctx, {
      origin: 'local', text: 'desde windows', updateId: null, sessionId: 's000000000001', chatId: 'local', kind: 'prompt',
    });
    expect(local.delivery?.disposition).toBe('accepted');
    expect(prompts[0]).toMatchObject({ sessionId: 's000000000001', origin: 'local' });
    expect(store.listEvents('s000000000001')[0]?.origin).toBe('local');
    store.saveSession(session({ mode: 'shared', state: 'IDLE' }));
    ctx.releaseAll('s000000000001');
    store.setSelection('s000000000001');
    const remote = await handleTelegramUpdate(ctx, messageUpdate(1, 'desde telegram'));
    expect(outgoingText(remote)).toContain('aceptada');
    expect(prompts[1]).toMatchObject({ sessionId: 's000000000001', origin: 'telegram', text: 'desde telegram' });
    expect(store.listEvents('s000000000001').map((event) => event.origin)).toEqual(['local', 'telegram']);
    store.close();
    remove();
  });

  it('runs a telegram instruction and then a local one, and keeps projects concurrent', async () => {
    const { store, remove } = tempStore();
    const calls: string[] = [];
    const ctx = createRelayContext({
      store,
      now: () => 1_700_000_000_000,
      ids: (() => {
        let n = 10;
        return (prefix: string) => `${prefix}${(n++).toString(16).padStart(12, '0')}`;
      })(),
      delivery: {
        async submit(sessionId, _id, text) {
          calls.push(`${sessionId}:${text}`);
          return { disposition: 'accepted' };
        },
        async cancel() {
          return { disposition: 'accepted' };
        },
      },
    });
    store.saveSession(session({ mode: 'shared', state: 'IDLE' }));
    store.saveSession(session({ id: 's000000000002', mode: 'shared', state: 'IDLE', project: 'otro', cwd: 'C:\\other' }));
    store.setBinding({ botId: '1', botUsername: 'relay_bot', userId: '42', chatId: '42' }, 1);
    store.setSelection('s000000000001');
    await handleTelegramUpdate(ctx, messageUpdate(2, 'primero telegram'));
    store.saveSession(session({ mode: 'shared', state: 'IDLE' }));
    ctx.releaseAll('s000000000001');
    await enqueueInstruction(ctx, { origin: 'local', text: 'despues windows', updateId: null, sessionId: 's000000000001', chatId: 'local', kind: 'prompt' });
    expect(calls).toEqual(['s000000000001:primero telegram', 's000000000001:despues windows']);
    store.saveSession(session({ mode: 'shared', state: 'IDLE' }));
    store.saveSession(session({ id: 's000000000002', mode: 'shared', state: 'IDLE', project: 'otro', cwd: 'C:\\other' }));
    ctx.releaseAll('s000000000001');
    ctx.releaseAll('s000000000002');
    const both = await Promise.all([
      enqueueInstruction(ctx, { origin: 'local', text: 'a', updateId: null, sessionId: 's000000000001', chatId: 'local', kind: 'prompt' }),
      enqueueInstruction(ctx, { origin: 'local', text: 'b', updateId: null, sessionId: 's000000000002', chatId: 'local', kind: 'prompt' }),
    ]);
    expect(both.map((item) => item.delivery?.disposition)).toEqual(['accepted', 'accepted']);
    store.setPaused(true);
    store.saveSession(session({ mode: 'shared', state: 'IDLE' }));
    ctx.releaseAll('s000000000001');
    const pausedRemote = await handleTelegramUpdate(ctx, messageUpdate(3, 'pausado'));
    const pausedLocal = await enqueueInstruction(ctx, { origin: 'local', text: 'local sigue', updateId: null, sessionId: 's000000000001', chatId: 'local', kind: 'prompt' });
    expect(outgoingText(pausedRemote)).toContain('pausa');
    expect(pausedLocal.delivery?.disposition).toBe('accepted');
    store.close();
    remove();
  });

  it('rejects a second interface while the turn is active and does not resend an uncertain delivery', async () => {
    const { store, remove } = tempStore();
    let uncertain = false;
    const ctx = createRelayContext({
      store,
      now: () => 1_700_000_000_000,
      ids: (() => {
        let n = 40;
        return (prefix: string) => `${prefix}${(n++).toString(16).padStart(12, '0')}`;
      })(),
      delivery: {
        async submit() {
          return uncertain ? { disposition: 'uncertain', reason: 'disconnected' } : { disposition: 'accepted' };
        },
        async cancel() {
          return { disposition: 'accepted' };
        },
      },
    });
    store.saveSession(session({ mode: 'shared', state: 'IDLE' }));
    store.setSelection('s000000000001');
    const first = await enqueueInstruction(ctx, { origin: 'local', text: 'ocupada', updateId: null, sessionId: 's000000000001', chatId: 'local', kind: 'prompt' });
    const second = await enqueueInstruction(ctx, { origin: 'telegram', text: 'otra', updateId: 9, sessionId: null, chatId: '42', kind: 'prompt' });
    expect(first.delivery?.disposition).toBe('accepted');
    expect(second.delivery?.reason).toBe('unsafe_state');
    const stop = await enqueueInstruction(ctx, { origin: 'local', text: '', updateId: null, sessionId: 's000000000001', chatId: 'local', kind: 'cancel' });
    expect(stop.delivery?.disposition).toBe('accepted');
    expect(store.getInstruction(stop.instructionId ?? '')?.executionState).toBe('cancel_requested');
    expect(store.getSession('s000000000001')?.state).toBe('RUNNING');
    uncertain = true;
    store.saveSession(session({ mode: 'shared', state: 'IDLE' }));
    ctx.releaseAll('s000000000001');
    const lost = await enqueueInstruction(ctx, { origin: 'local', text: 'incierta', updateId: null, sessionId: 's000000000001', chatId: 'local', kind: 'prompt' });
    expect(lost.delivery?.disposition).toBe('uncertain');
    const again = await enqueueInstruction(ctx, { origin: 'local', text: 'incierta', updateId: null, sessionId: 's000000000001', chatId: 'local', kind: 'prompt' });
    expect(again.delivery?.disposition).toBe('rejected');
    expect(store.listInstructions().filter((item) => item.body === 'incierta' && item.state === 'sending')).toHaveLength(0);
    expect(store.listInstructions().filter((item) => item.state === 'uncertain')).toHaveLength(1);
    store.close();
    remove();
  });
});

describe('coordinator ownership', () => {
  it('prevents a second owner, records a denied permission and feeds both interfaces', async () => {
    const { store, remove } = tempStore();
    const gate = new SessionGate();
    const notices: string[] = [];
    const service = new CoordinatorService(store, 'secret', (text) => {
      notices.push(text);
    }, () => undefined, (id) => gate.releaseAll(id), { info() { return undefined; }, error() { return undefined; } }, new ConnectionHub(40));
    const ctx = createRelayContext({
      store,
      gate,
      now: () => 1_700_000_000_000,
      ids: (() => {
        let n = 70;
        return (prefix: string) => `${prefix}${(n++).toString(16).padStart(12, '0')}`;
      })(),
      delivery: {
        submit: (sessionId, instructionId, text, origin) => service.hub.request(sessionId, instructionId, { type: 'prompt', instructionId, text, origin }),
        cancel: (sessionId, instructionId) => service.hub.request(sessionId, instructionId, { type: 'cancel', instructionId }),
        configure: (sessionId, instructionId, value) => service.hub.request(sessionId, instructionId, { type: 'model_set', instructionId, value }),
      },
    });
    service.setSharedRuntime({
      gateHeld: (sessionId) => gate.isHeld(sessionId),
      enqueue: (input) => enqueueInstruction(ctx, { origin: 'local', text: input.text, updateId: null, sessionId: input.sessionId, chatId: 'local', kind: input.kind }),
    });
    const ownerSent: unknown[] = [];
    let ack = true;
    const owner: Peer = {
      send(message) {
        ownerSent.push(message);
        const record = message as { type?: string; instructionId?: string };
        if (ack && (record.type === 'prompt' || record.type === 'cancel' || record.type === 'model_set') && record.instructionId) {
          service.onMessage(owner, { type: 'ack', sessionId: 's000000000001', instructionId: record.instructionId, disposition: 'accepted' });
        }
      },
      close() {
        return undefined;
      },
    };
    service.addPeer(owner);
    service.onMessage(owner, { type: 'auth', secret: 'secret' });
    service.onMessage(owner, { type: 'register', session: { id: 's000000000001', mode: 'shared', project: 'relay', cwd: 'C:\\work', pid: 4, remoteEnabled: true } });
    service.onMessage(owner, { type: 'register', session: { id: 's000000000001', mode: 'shared', project: 'relay', cwd: 'C:\\work', pid: 5, remoteEnabled: true } });
    expect(ownerSent).toContainEqual(expect.objectContaining({ reason: 'owner_exists' }));
    service.onMessage(owner, { type: 'event', sessionId: 's000000000001', event: { type: 'ready' } });
    const watcherSent: unknown[] = [];
    const watcher: Peer = {
      send(message) {
        watcherSent.push(message);
      },
      close() {
        return undefined;
      },
    };
    service.addPeer(watcher);
    service.onMessage(watcher, { type: 'auth', secret: 'secret' });
    service.onMessage(watcher, { type: 'attach', sessionId: 's000000000001' });
    expect(watcherSent.at(-1)).toMatchObject({ type: 'snapshot', sessionId: 's000000000001' });
    service.onMessage(watcher, { type: 'submit', sessionId: 's000000000001', text: 'desde la consola' });
    await until(() => store.listEvents('s000000000001').some((event) => event.body === 'desde la consola'));
    expect(store.getSession('s000000000001')?.state).toBe('RUNNING');
    service.onMessage(owner, {
      type: 'transcript',
      sessionId: 's000000000001',
      instructionId: store.listInstructions()[0]?.id ?? null,
      kind: 'agent',
      visibility: 'user',
      origin: 'agent',
      body: 'hecho',
      replace: true,
      toolKey: null,
    });
    expect(watcherSent.some((item) => JSON.stringify(item).includes('hecho'))).toBe(true);
    service.onMessage(owner, {
      type: 'permission_request',
      sessionId: 's000000000001',
      view: {
        sessionId: 's000000000001',
        toolCallId: 'call',
        title: 'escribir',
        kind: 'edit',
        path: 'a.txt',
        options: [{ optionId: 'once', name: 'Una vez', kind: 'allow_once' }],
      },
    });
    expect(store.listPermissions()[0]?.state).toBe('denied');
    expect(notices.join('\n')).toContain('bloqueada');
    expect(notices.join('\n')).not.toContain('allow_once');
    service.onMessage(owner, { type: 'execution', sessionId: 's000000000001', instructionId: store.listInstructions()[0]?.id ?? 'i1', execution: 'cancel_requested' });
    expect(store.getSession('s000000000001')?.state).toBe('RUNNING');
    expect(store.listInstructions()[0]?.executionState).toBe('cancel_requested');
    service.onMessage(owner, {
      type: 'turn',
      sessionId: 's000000000001',
      instructionId: store.listInstructions()[0]?.id ?? 'i1',
      outcome: 'cancelled',
      resultAvailable: true,
      resultText: 'hecho',
      model: 'grok-2',
    });
    expect(store.getSession('s000000000001')?.state).toBe('IDLE');
    expect(store.listInstructions()[0]?.executionState).toBe('cancelled');
    ack = false;
    service.onMessage(watcher, { type: 'submit', sessionId: 's000000000001', text: 'se pierde' });
    await until(() => store.listInstructions().some((item) => item.state === 'uncertain'));
    const before = store.listInstructions().length;
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(store.listInstructions()).toHaveLength(before);
    service.onClose(owner);
    const replacement: Peer = {
      send(message) {
        ownerSent.push(message);
      },
      close() {
        return undefined;
      },
    };
    service.addPeer(replacement);
    service.onMessage(replacement, { type: 'auth', secret: 'secret' });
    service.onMessage(replacement, { type: 'register', session: { id: 's000000000001', mode: 'shared', project: 'relay', cwd: 'C:\\work', pid: 8, remoteEnabled: true } });
    expect(ownerSent.at(-1)).toMatchObject({ type: 'registered' });
    store.close();
    remove();
  });

  it('rejects an authorization from another session or an unbound user', async () => {
    const { store, remove } = tempStore();
    const ctx = createRelayContext({
      store,
      now: () => 5_000,
      delivery: { async submit() { return { disposition: 'rejected' }; }, async cancel() { return { disposition: 'rejected' }; } },
    });
    const id = permissionIdentity('s000000000001', 'call', 5_000);
    store.savePermission({
      id,
      sessionId: 's000000000001',
      toolCallId: 'call',
      title: 'escribir',
      kind: 'edit',
      path: null,
      options: [{ optionId: 'once', name: 'Una vez', kind: 'allow_once' }],
      state: 'pending',
      decisionOptionId: null,
      reason: null,
      createdAt: 5_000,
      expiresAt: 5_000 + 120_000,
      resolvedAt: null,
    });
    const unbound = await handleTelegramUpdate(ctx, callbackUpdate(1, permissionCallbackData(id, 0)));
    expect(JSON.stringify(unbound)).toContain('No autorizado');
    store.setBinding({ botId: '1', botUsername: 'relay_bot', userId: '42', chatId: '42' }, 5_000);
    const denied = await handleTelegramUpdate(ctx, callbackUpdate(2, permissionCallbackData(id, 0)));
    expect(JSON.stringify(denied)).toContain('ya no admite');
    const storedPermission = store.getPermission(id);
    expect(storedPermission?.state).toBe('denied');
    const expired = expirePermissions(
      storedPermission ? [{ ...storedPermission, state: 'pending', reason: null, resolvedAt: null }] : [],
      5_000 + 120_000,
    );
    expect(expired[0]?.state).toBe('expired');
    const other = permissionForCallback({
      request: store.getPermission(id),
      claimedSessionId: 's000000000002',
      optionId: 'once',
      now: 5_000,
      actorAuthorized: true,
      remoteApprovalEnabled: true,
    });
    expect(other).toMatchObject({ reason: 'other_session' });
    store.close();
    remove();
  });
});

describe('simulated owner', () => {
  it('creates one conversation, restores it and refuses a duplicate or a failed recovery', async () => {
    const channel = queueChannel();
    const agent = fakeAgent();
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
      heartbeat: () => () => undefined,
    });
    await until(() => channel.sent.some((item) => JSON.stringify(item).includes('register')));
    channel.push({ type: 'registered' });
    await until(() => ready.includes('s00000000000a'));
    expect(agent.calls).toContain('session/new');
    channel.push({ type: 'prompt', instructionId: 'i000000000001', text: 'hola', origin: 'telegram' });
    await until(() => channel.sent.some((item) => JSON.stringify(item).includes('"accepted"')));
    agent.emit('session/update', { update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'hola' } } });
    agent.emit('session/update', { update: { sessionUpdate: 'tool_call', toolCallId: 't1', title: 'read', kind: 'read', status: 'in_progress', locations: [{ path: 'a.txt' }] } });
    agent.emitPermission({ toolCall: { toolCallId: 'c1', title: 'escribir', kind: 'edit' }, options: [] });
    agent.resolvePrompt({ stopReason: 'end_turn' });
    await until(() => channel.sent.some((item) => JSON.stringify(item).includes('"finished"')));
    channel.push({ type: 'shutdown_session' });
    await task;
    expect(errors).toEqual([]);

    const restore = queueChannel();
    const restoring = fakeAgent({ resume: true, load: true, list: true, close: true, listed: ['grok-1'] });
    const stored = session({ id: 's00000000000b', mode: 'shared', cwd: 'C:\\work', grokSessionId: 'grok-1', connected: false, awaitingReconnect: true });
    const restored = runSharedOwner({
      cwd: 'C:\\work',
      project: 'relay',
      resumeId: stored.id,
      sessions: [stored],
      pendingInstructions: [{ id: 'i9', sessionId: stored.id, updateId: null, body: '', state: 'uncertain', reason: null, createdAt: 1, updatedAt: 1 }],
      liveSessionIds: [],
      newRelayId: 's00000000000c',
      priorHistory: true,
      io: { write() { return undefined; }, writeError(text) { errors.push(text); } },
      agent: restoring,
      channel: restore,
      now: () => 11,
      heartbeat: () => () => undefined,
    });
    await until(() => restore.sent.some((item) => JSON.stringify(item).includes('register')));
    restore.push({ type: 'registered' });
    await until(() => restore.sent.some((item) => JSON.stringify(item).includes('ready')));
    expect(restoring.calls).toContain('session/resume');
    expect(restoring.calls).not.toContain('session/new');
    expect(restore.sent.some((item) => JSON.stringify(item).includes('no se restauran'))).toBe(true);
    restore.close();
    await restored;

    const missing = queueChannel();
    const denied = fakeAgent({ load: true, list: true, listed: [] });
    const code = await runSharedOwner({
      cwd: 'C:\\work',
      project: 'relay',
      resumeId: 'grok-missing',
      sessions: [],
      pendingInstructions: [],
      liveSessionIds: [],
      newRelayId: 's00000000000d',
      io: { write() { return undefined; }, writeError(text) { errors.push(text); } },
      agent: denied,
      channel: missing,
      now: () => 12,
      heartbeat: () => () => undefined,
    });
    expect(code).toBe(2);
    expect(errors.join('\n')).toContain('no abre una conversación nueva');
    expect(denied.calls).not.toContain('session/new');
  });

  it('reattaches the local interface without starting an agent', async () => {
    const channel = queueChannel();
    let release = (): void => undefined;
    const hold = new Promise<void>((resolve) => {
      release = resolve;
    });
    const lines = (async function* () {
      yield 'continua';
      yield '/model grok-2';
      yield '/stop';
      await hold;
      yield '/detach';
    })();
    const written: string[] = [];
    const status = { value: 'IDLE' };
    const task = runAttachClient({
      channel,
      sessionId: 's000000000001',
      io: { write(text) { written.push(text); }, writeError(text) { written.push(text); } },
      lines,
      status,
    });
    await until(() => channel.sent.some((item) => JSON.stringify(item).includes('attach')));
    channel.push({
      type: 'snapshot',
      project: 'relay',
      state: 'IDLE',
      model: 'grok-2',
      events: [userEvent({ id: 'e1', sessionId: 's000000000001', instructionId: 'i1', origin: 'telegram', body: 'antes', createdAt: 1, sequence: 1 })],
    });
    await until(() => channel.sent.some((item) => JSON.stringify(item).includes('submit')));
    channel.push({ type: 'feed', event: { origin: 'agent', body: '**listo**' } });
    channel.push({ type: 'status', state: 'RUNNING' });
    await until(() => status.value === 'RUNNING' && written.some((line) => line.includes('listo')));
    release();
    await task;
    expect(written.join('\n')).toContain('Telegram');
    expect(written.join('\n')).toContain('listo');
    expect(status.value).toBe('RUNNING');
    expect(channel.sent.some((item) => JSON.stringify(item).includes('shutdown_session'))).toBe(false);
    const rejectedChannel = queueChannel();
    const rejectedTask = runAttachClient({
      channel: rejectedChannel,
      sessionId: 's000000000009',
      io: { write() { return undefined; }, writeError(text) { written.push(text); } },
      lines: (async function* () { yield '/detach'; })(),
    });
    await until(() => rejectedChannel.sent.some((item) => JSON.stringify(item).includes('attach')));
    rejectedChannel.push({ type: 'rejected', message: 'La sesión no está disponible. Relay no inicia un agente.' });
    await expect(rejectedTask).resolves.toBe(2);
  });

  it('wires ACP notifications to the owner slots', async () => {
    const input = new PassThrough();
    const output = new PassThrough();
    const slots = createAgentSlots();
    const peer = new JsonRpcPeer(input, output, {
      onNotification(method, params) { slots.update(method, params); },
      onPermission(params) { slots.permission(params); },
      onClose() { return undefined; },
    });
    const seen: string[] = [];
    const agent = bindAgent(peer, 3, () => undefined, () => false, slots);
    agent.onUpdate((method) => { seen.push(method); });
    agent.onPermission(() => { seen.push('permission'); });
    input.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'session/update', params: {} })}\n`);
    input.write(`${JSON.stringify({ jsonrpc: '2.0', id: 4, method: 'session/request_permission', params: { options: [] } })}\n`);
    await until(() => seen.includes('session/update') && seen.includes('permission'));
    input.end();
  });
});

describe('long simulated stability', () => {
  it('keeps the receiver, the session and uncertain work intact past 72 hours', async () => {
    let now = 1_700_000_000_000;
    const current = session({ mode: 'shared', state: 'UNKNOWN', connected: true });
    for (let hour = 0; hour < 73; hour += 1) {
      now += HOUR;
      expect(heartbeatRecovery({ ...current, lastActivityAt: now }, {
        state: 'IDLE', promptOpen: false, processAlive: true, ipcConnected: true, receiverAlive: true, agentTransportOpen: true, localState: 'IDLE', uncertainDelivery: false,
      }, false)).toMatchObject({ type: 'evidence', state: 'IDLE' });
    }
    const request = createBlockedPermission({
      id: 'p000000000001',
      sessionId: 's000000000001',
      view: { sessionId: 's000000000001', toolCallId: null, title: null, kind: null, path: null, options: [] },
      now: 1_700_000_000_000,
    });
    const aged = { ...request, state: 'pending' as const, reason: null, resolvedAt: null, expiresAt: 1_700_000_000_000 + 120_000 };
    expect(expirePermissions([aged], now)[0]?.state).toBe('expired');
    const listeners: ((chunk: string) => void)[] = [];
    const socket = {
      setEncoding() { return undefined; },
      on(event: string, listener: (chunk: string) => void) {
        if (event === 'data') {
          listeners.push(listener);
        }
      },
      write() { return true; },
      destroy() { return undefined; },
    };
    const channel = new ControlChannel(socket as unknown as ControlSocket);
    const controller = new AbortController();
    let settled = false;
    const pending = channel.receive(controller.signal).then((result) => {
      settled = true;
      return result;
    });
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(settled).toBe(false);
    controller.abort();
    await expect(pending).resolves.toMatchObject({ status: 'cancelled' });
    expect(blocksLiveUpgrade({}, true)).toBe(true);
    expect(blocksLiveUpgrade({ AEROPINK_RELAY_HOME: 'D:\\relay-v020' }, true)).toBe(false);
    expect(pipeName('aeropink', 'C:\\one')).not.toBe(pipeName('aeropink', 'C:\\two'));
    expect(pipeName('aeropink', 'C:\\one')).not.toBe(legacyPipeName('aeropink'));
    expect(parseClientEvent({ type: 'register', session: { id: 's000000000001', mode: 'shared', project: 'relay', cwd: 'C:\\work', pid: 1, remoteEnabled: true } })).toMatchObject({ type: 'register' });
    expect(parseClientEvent({ type: 'submit', sessionId: 's000000000001', text: 'hola' })).toMatchObject({ type: 'submit' });
    expect(parseClientEvent({ type: 'lookup' })).toBeNull();
    expect(readReadyPayload('{"ok":true,"sessionId":"s000000000001"}').ok).toBe(false);
    expect(readReadyPayload('{"ok":true,"sessionId":"s000000000001","attempt":"0123456789abcdef","state":"IDLE"}')).toEqual({
      ok: true,
      sessionId: 's000000000001',
      attempt: '0123456789abcdef',
      state: 'IDLE',
    });
    expect(readReadyPayload('no').ok).toBe(false);
    expect(readLookupPayload({ type: 'lookup_result', sessions: [session({ mode: 'shared' })], instructions: [{ id: 'i1', sessionId: 's000000000001', state: 'uncertain' }], liveSessionIds: [], historySessionIds: ['s000000000001'] })?.instructions[0]?.state).toBe('uncertain');
    const dir = mkdtempSync(path.join(tmpdir(), 'relay-project-'));
    writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: 'demo' }));
    expect(projectNameOf(dir)).toBe('demo');
    expect(projectNameOf(path.join(dir, 'missing'))).toBe('missing');
    rmSync(dir, { recursive: true, force: true });
  });
});
