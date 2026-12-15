import { randomBytes } from 'node:crypto';
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { BRAND } from '../core/brand.js';
import { createId } from '../core/ids.js';
import type { SessionState } from '../core/states.js';
import { acpLaunch } from '../agents/grok.js';
import { JsonRpcPeer, type PromptStart } from '../acp/jsonrpc.js';
import {
  chooseRestoreMethod,
  initializeParams,
  listSessionsParams,
  newSessionParams,
  readAgentCapabilities,
  readSessionList,
  sessionIdOf,
  sessionSetupParams,
  type AgentCapabilities,
} from '../acp/capabilities.js';
import {
  currentModel,
  emptyFold,
  foldVisibleUpdate,
  foldedText,
  isHiddenUpdate,
  readConfigOptions,
  readPermissionRequest,
  readToolActivity,
  type ConfigOption,
  type FoldedText,
} from '../acp/updates.js';
import { asControlSocket, ControlChannel, type ControlResult } from './control.js';
import { buildHeartbeat, type RuntimeAvailability } from '../sessions/availability.js';
import { projectLabel } from '../sessions/lifecycle.js';
import { childEnvironment } from '../security/env.js';
import { createLogger, formatLogEvent, type Logger } from '../security/logger.js';
import { blocksLiveUpgrade, legacyPipeName, pipeName, relayHome, relayPaths } from '../security/paths.js';
import type { InstructionRecord, SessionRecord } from '../sessions/types.js';
import { planAfterCapabilities, planBeforeSpawn, recoveryLabel, RESTORE_DOES_NOT_REPLAY, type RecoveryPlan } from '../shared/recovery.js';
import { cancelRequested, idleTurn, outcomeOf, promptAccepted, settleTurn, type TurnPhase } from '../shared/drive.js';
import {
  canSendDraft,
  classifyKey,
  createConsoleSurface,
  feedIdentity,
  flushFeed,
  promptOf,
  reduceEditor,
  renderFeedUpdate,
  renderPrompt,
  repaintLive,
  restoreDraft,
  submissionNotice,
  type ConsoleSurface,
} from '../shared/console.js';
import { classifyConsoleCommand } from '../shared/shutdown.js';
import { planModelChange, setConfigParams } from '../shared/models.js';
import { formatHistory, type ConversationEvent } from '../shared/events.js';
import { REMOTE_APPROVAL_ENABLED } from '../shared/audit.js';
import { chunkUtf8, MAX_IPC_BODY_UTF8, utf8Bytes } from '../shared/limits.js';

export interface SharedIo {
  write(text: string): void;
  writeError(text: string): void;
}

export interface SharedChannel {
  send(message: unknown): void;
  receive(signal: AbortSignal): Promise<ControlResult>;
  isOpen(): boolean;
  close(): void;
}

export interface SharedAgent {
  pid: number;
  request(method: string, params: unknown): Promise<unknown>;
  beginPrompt(sessionId: string, text: string): PromptStart | { ok: false; reason: 'busy' | 'closed' | 'write_failed' };
  notify(method: string, params: unknown): boolean;
  onUpdate(listener: (method: string, params: unknown) => void): void;
  onPermission(listener: (params: unknown) => void): void;
  kill(): void;
  exited(): boolean;
}

export interface SharedOwnerOptions {
  cwd: string;
  project: string;
  resumeId: string | null;
  sessions: readonly SessionRecord[];
  pendingInstructions: readonly InstructionRecord[];
  liveSessionIds: readonly string[];
  newRelayId: string;
  io: SharedIo;
  agent: SharedAgent;
  channel: SharedChannel;
  now(): number;
  priorHistory?: boolean;
  onReady?: (sessionId: string) => void;
  createId?: (prefix: string) => string;
  heartbeat?: (send: () => void) => () => void;
  signal?: AbortSignal;
  log?: Logger;
}

interface ActiveTurn {
  instructionId: string;
  origin: 'local' | 'telegram';
  phase: TurnPhase;
  fold: FoldedText;
  done: Promise<unknown>;
}

function record(value: unknown): Record<string, unknown> | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return null;
  }
  return value as Record<string, unknown>;
}

async function readMessage(channel: SharedChannel, timeoutMs: number, signal: AbortSignal): Promise<unknown | null> {
  const inner = new AbortController();
  const onAbort = (): void => inner.abort();
  signal.addEventListener('abort', onAbort);
  const timer = setTimeout(() => inner.abort(), timeoutMs);
  try {
    const result = await channel.receive(inner.signal);
    return result.status === 'message' ? result.message : null;
  } finally {
    clearTimeout(timer);
    signal.removeEventListener('abort', onAbort);
  }
}

async function collectListedIds(agent: SharedAgent, cwd: string): Promise<string[] | null> {
  const ids: string[] = [];
  let cursor: string | null = null;
  for (let page = 0; page < 5; page += 1) {
    let result: unknown;
    try {
      result = await agent.request('session/list', listSessionsParams(cwd, cursor));
    } catch {
      return null;
    }
    const pageResult = readSessionList(result);
    for (const session of pageResult.sessions) {
      ids.push(session.sessionId);
    }
    if (!pageResult.nextCursor) {
      return ids;
    }
    cursor = pageResult.nextCursor;
  }
  return ids;
}

function abandon(options: SharedOwnerOptions, message: string, code: number, sessionId: string | null, failure: 'recovery' | 'startup'): number {
  if (failure === 'recovery') {
    options.log?.error(formatLogEvent('recovery_error', { session: sessionId, outcome: 'failed', code }));
  }
  options.log?.info(formatLogEvent('resources_released', { session: sessionId, expected: false }));
  options.io.writeError(message);
  options.agent.kill();
  if (options.channel.isOpen()) {
    options.channel.close();
  }
  return code;
}

function registrationIntent(session: SessionRecord | undefined): 'create' | 'reconnect' | 'recover' {
  if (!session) {
    return 'create';
  }
  if (session.state === 'STOPPED' || session.state === 'FAILED' || session.state === 'COMPLETED' || session.state === 'DISCONNECTED') {
    return 'recover';
  }
  return 'reconnect';
}

function toolLine(activity: { title: string; kind: string | null; status: string | null; path: string | null }): string {
  return [activity.kind ?? 'herramienta', activity.title, activity.status ?? 'en curso', activity.path ?? ''].filter((part) => part.length > 0).join(' · ');
}

export async function runSharedOwner(options: SharedOwnerOptions): Promise<number> {
  const intent = planBeforeSpawn({
    requestedId: options.resumeId,
    cwd: options.cwd,
    sessions: options.sessions,
    liveSessionIds: options.liveSessionIds,
    newRelayId: options.newRelayId,
  });
  if (intent.action === 'refuse' || intent.action === 'attach') {
    return abandon(options, intent.message, 2, null, 'startup');
  }
  let initialized: unknown;
  try {
    initialized = await options.agent.request('initialize', initializeParams(BRAND.version));
  } catch {
    return abandon(options, 'No se pudo inicializar ACP.', 1, null, 'startup');
  }
  const capabilities = readAgentCapabilities(initialized);
  if (capabilities.protocolVersion !== 1) {
    return abandon(options, 'El agente no negoció ACP v1.', 1, null, 'startup');
  }
  const planned = planAfterCapabilities(intent, capabilities);
  if (planned.action === 'refuse') {
    return abandon(options, planned.message, 2, null, 'startup');
  }
  if (planned.action === 'restore' && capabilities.session.list) {
    const listed = await collectListedIds(options.agent, options.cwd);
    if (!listed) {
      return abandon(options, 'session/list falló. Relay no abre una conversación nueva.', 2, planned.relaySessionId, 'recovery');
    }
    if (!listed.includes(planned.grokSessionId)) {
      return abandon(options, 'session/list no contiene esa sesión. Relay no abre una conversación nueva.', 2, planned.relaySessionId, 'recovery');
    }
  }
  const relaySessionId = planned.action === 'restore' ? planned.relaySessionId : options.newRelayId;
  const stored = options.sessions.find((session) => session.id === relaySessionId);
  const intentKind = registrationIntent(stored);
  if (planned.action === 'restore') {
    options.log?.info(formatLogEvent('recovery_requested', {
      session: relaySessionId,
      from: stored?.state ?? 'missing',
      method: planned.method,
    }));
    options.log?.info(formatLogEvent('acp_method', { session: relaySessionId, method: planned.method }));
  }
  options.channel.send({
    type: 'register',
    session: {
      id: relaySessionId,
      mode: 'shared',
      project: options.project,
      cwd: options.cwd,
      pid: options.agent.pid,
      remoteEnabled: true,
      intent: intentKind,
      grokSessionId: stored?.grokSessionId ?? null,
    },
  });
  const stop = new AbortController();
  const registered = await readMessage(options.channel, 5_000, stop.signal);
  const registeredRecord = record(registered);
  if (!registeredRecord || registeredRecord.type !== 'registered') {
    const reason = typeof registeredRecord?.message === 'string'
      ? registeredRecord.message
      : registeredRecord?.reason === 'owner_exists'
        ? 'Ya hay un propietario para esta conversación.'
        : 'No se pudo registrar el propietario de la sesión.';
    return abandon(options, `${reason} Relay no abre otra conversación.`, 2, relaySessionId, planned.action === 'restore' ? 'recovery' : 'startup');
  }
  if (planned.action === 'restore' && typeof registeredRecord.state === 'string' && registeredRecord.state !== 'STARTING') {
    return abandon(options, 'El coordinador no inició la recuperación. Relay no abre una conversación nueva.', 2, relaySessionId, 'recovery');
  }
  options.log?.info(formatLogEvent('owner_registered', {
    session: relaySessionId,
    kind: typeof registeredRecord.kind === 'string' ? registeredRecord.kind : intentKind,
    state: typeof registeredRecord.state === 'string' ? registeredRecord.state : 'STARTING',
  }));
  let grokSessionId = '';
  let config: ConfigOption[] = [];
  let phase = idleTurn();
  let active: ActiveTurn | null = null;
  let uncertainDelivery = false;
  let localState: SessionState = 'STARTING';
  let agentOpen = true;
  let stopped = false;
  let captureReplay = false;
  let suppressReplay = false;
  let replayFold = emptyFold();
  let sentText = '';
  let partSequence = 0;
  let stagedBody = '';
  let stagedId: string | null = null;
  const emitVisible = (instructionId: string | null, body: string, final: boolean): void => {
    if (!instructionId) {
      options.channel.send({
        type: 'transcript',
        sessionId: relaySessionId,
        instructionId,
        kind: 'agent',
        visibility: 'user',
        origin: 'agent',
        body,
        replace: true,
        partial: !final,
        toolKey: null,
      });
      sentText = body;
      return;
    }
    const mode = body.startsWith(sentText) ? 'delta' : 'replace';
    const payload = mode === 'delta' ? body.slice(sentText.length) : body;
    sentText = body;
    const pieces = payload.length === 0 ? [''] : chunkUtf8(payload, MAX_IPC_BODY_UTF8);
    pieces.forEach((piece, index) => {
      options.channel.send({
        type: 'transcript_part',
        sessionId: relaySessionId,
        instructionId,
        turnId: instructionId,
        sequence: partSequence,
        mode: index === 0 ? mode : 'delta',
        body: piece,
        final: final && index === pieces.length - 1,
      });
      partSequence += 1;
    });
  };
  const flushVisible = (final: boolean): void => {
    if (stagedId === null && stagedBody.length === 0) {
      return;
    }
    emitVisible(stagedId, stagedBody, final);
    stagedBody = '';
    stagedId = null;
  };
  const publishText = (instructionId: string | null, body: string, replace: boolean): void => {
    const next = replace ? body : `${sentText}${body}`;
    const growth = next.startsWith(sentText) ? next.length - sentText.length : next.length;
    stagedBody = next;
    stagedId = instructionId;
    if (instructionId === null || growth >= 256 || utf8Bytes(next) > MAX_IPC_BODY_UTF8) {
      flushVisible(false);
    }
  };
  options.agent.onUpdate((method, params) => {
    if (method !== 'session/update' || isHiddenUpdate(params)) {
      return;
    }
    if (captureReplay) {
      if (!suppressReplay && !readToolActivity(params)) {
        replayFold = foldVisibleUpdate(replayFold, params);
      }
      return;
    }
    if (!active) {
      return;
    }
    const tool = readToolActivity(params);
    if (tool) {
      options.channel.send({
        type: 'transcript',
        sessionId: relaySessionId,
        instructionId: active.instructionId,
        kind: 'tool',
        visibility: 'user',
        origin: 'agent',
        body: toolLine(tool),
        replace: true,
        partial: true,
        toolKey: tool.id,
      });
      return;
    }
    const before = foldedText(active.fold).text;
    active.fold = foldVisibleUpdate(active.fold, params);
    const after = foldedText(active.fold);
    if (after.available && after.text && after.text !== before) {
      publishText(active.instructionId, after.text, true);
    }
  });
  options.agent.onPermission((params) => {
    const view = readPermissionRequest(params);
    if (!view) {
      return;
    }
    options.channel.send({
      type: 'permission_request',
      sessionId: relaySessionId,
      view,
      remoteApproval: REMOTE_APPROVAL_ENABLED,
    });
  });
  try {
    if (planned.action === 'new') {
      const created = await options.agent.request('session/new', newSessionParams(options.cwd));
      const createdId = sessionIdOf(created);
      if (!createdId) {
        throw new Error('missing_session');
      }
      grokSessionId = createdId;
      config = readConfigOptions(created);
    } else {
      captureReplay = planned.method === 'session/load';
      suppressReplay = options.priorHistory === true;
      const restored = await options.agent.request(planned.method, sessionSetupParams(planned.grokSessionId, options.cwd));
      captureReplay = false;
      grokSessionId = planned.grokSessionId;
      config = readConfigOptions(restored);
      options.io.write(`${recoveryLabel(planned.kind)} ${RESTORE_DOES_NOT_REPLAY}`);
      if (planned.method === 'session/load' && !suppressReplay) {
        const replayed = foldedText(replayFold);
        if (replayed.available && replayed.text) {
          publishText(null, replayed.text, true);
        }
      }
    }
  } catch {
    options.log?.error(formatLogEvent('restore_result', {
      session: relaySessionId,
      method: planned.action === 'restore' ? planned.method : 'session/new',
      outcome: 'failed',
    }));
    options.channel.send({ type: 'event', sessionId: relaySessionId, event: { type: 'spawn_failed' } });
    return abandon(options, 'La sesión ACP no se pudo crear o recuperar. Relay no abre una conversación nueva.', 2, relaySessionId, 'recovery');
  }
  options.log?.info(formatLogEvent('restore_result', {
    session: relaySessionId,
    method: planned.action === 'restore' ? planned.method : 'session/new',
    outcome: 'ok',
  }));
  const model = currentModel(config);
  options.channel.send({ type: 'event', sessionId: relaySessionId, event: { type: 'ready' } });
  const applied = record(await readMessage(options.channel, 5_000, stop.signal));
  if (!applied || applied.type !== 'applied' || applied.state !== 'IDLE' || applied.accepted !== true) {
    options.channel.send({ type: 'event', sessionId: relaySessionId, event: { type: 'spawn_failed' } });
    return abandon(options, 'El coordinador no confirmó la sesión como disponible. Relay no abre una conversación nueva.', 2, relaySessionId, 'recovery');
  }
  localState = 'IDLE';
  options.log?.info(formatLogEvent('coordinator_confirmed', { session: relaySessionId, state: 'IDLE', accepted: true }));
  options.log?.info(formatLogEvent('final_availability', { session: relaySessionId, state: 'IDLE' }));
  options.channel.send({ type: 'annotate', sessionId: relaySessionId, grokSessionId, model });
  options.channel.send({ type: 'config', sessionId: relaySessionId, options: config });
  const ignored = options.pendingInstructions.filter((item) => item.sessionId === relaySessionId
    && (item.state === 'queued' || item.state === 'sending' || item.state === 'uncertain' || item.state === 'accepted'));
  if (ignored.length > 0) {
    options.channel.send({
      type: 'transcript',
      sessionId: relaySessionId,
      instructionId: null,
      kind: 'system',
      visibility: 'diagnostic',
      origin: 'system',
      body: `${ignored.length} instrucciones pendientes o inciertas no se restauran ni se ejecutan.`,
      replace: true,
      toolKey: null,
    });
  }
  options.onReady?.(relaySessionId);
  const finishTurn = (result: unknown, failed: boolean): void => {
    if (!active) {
      return;
    }
    phase = settleTurn(phase, result, failed);
    const outcome = outcomeOf(phase);
    const text = foldedText(active.fold);
    if (text.text) {
      stagedBody = text.text;
      stagedId = active.instructionId;
      flushVisible(true);
    }
    localState = phase.phase === 'failed' ? 'FAILED' : 'IDLE';
    const large = Boolean(text.text && utf8Bytes(text.text) > MAX_IPC_BODY_UTF8);
    if (outcome) {
      options.channel.send({
        type: 'turn',
        sessionId: relaySessionId,
        instructionId: active.instructionId,
        outcome,
        resultAvailable: text.available,
        resultText: large ? null : text.text,
        resultAssembled: large,
        model,
      });
    }
    active = null;
    phase = phase.phase === 'failed' ? phase : idleTurn();
  };
  const availability = (): RuntimeAvailability => ({
    processAlive: !options.agent.exited() && !stopped,
    ipcConnected: options.channel.isOpen(),
    receiverAlive: !stopped,
    agentTransportOpen: agentOpen && !options.agent.exited(),
    promptOpen: active !== null,
    localState,
    uncertainDelivery,
  });
  const stopHeartbeat = (options.heartbeat ?? ((send) => {
    const timer = setInterval(send, 5_000);
    return () => clearInterval(timer);
  }))(() => {
    if (options.channel.isOpen()) {
      options.channel.send(buildHeartbeat(relaySessionId, availability()));
    }
  });
  let exitCode = 0;
  let expectedShutdown = false;
  try {
    while (!stop.signal.aborted && options.channel.isOpen() && !options.agent.exited()) {
      const incoming = await options.channel.receive(options.signal ?? stop.signal);
      if (incoming.status !== 'message') {
        agentOpen = options.agent.exited() ? agentOpen : agentOpen;
        break;
      }
      const message = record(incoming.message);
      if (!message) {
        continue;
      }
      if (message.type === 'prompt' && typeof message.instructionId === 'string' && typeof message.text === 'string') {
        if (active || phase.phase === 'running') {
          options.channel.send({
            type: 'ack',
            sessionId: relaySessionId,
            instructionId: message.instructionId,
            disposition: 'rejected',
            reason: 'busy',
          });
          continue;
        }
        const started = options.agent.beginPrompt(grokSessionId, message.text);
        if (!started.ok) {
          uncertainDelivery = true;
          localState = 'UNKNOWN';
          options.channel.send({
            type: 'ack',
            sessionId: relaySessionId,
            instructionId: message.instructionId,
            disposition: 'uncertain',
            reason: started.reason,
          });
          continue;
        }
        phase = promptAccepted(phase);
        localState = 'RUNNING';
        const origin = message.origin === 'telegram' ? 'telegram' : 'local';
        active = { instructionId: message.instructionId, origin, phase, fold: emptyFold(), done: started.done };
        options.channel.send({
          type: 'ack',
          sessionId: relaySessionId,
          instructionId: message.instructionId,
          disposition: 'accepted',
        });
        options.channel.send({ type: 'event', sessionId: relaySessionId, event: { type: 'prompt_accepted' } });
        const turn = active;
        void started.done.then((result) => {
          if (active === turn) {
            finishTurn(result, false);
          }
        }).catch(() => {
          if (active === turn) {
            finishTurn(null, true);
          }
        });
        continue;
      }
      if (message.type === 'cancel' && typeof message.instructionId === 'string') {
        const sent = active ? options.agent.notify('session/cancel', { sessionId: grokSessionId }) : false;
        if (!sent) {
          uncertainDelivery = !active ? uncertainDelivery : true;
        } else {
          phase = cancelRequested(phase);
          options.channel.send({
            type: 'execution',
            sessionId: relaySessionId,
            instructionId: message.instructionId,
            execution: 'cancel_requested',
          });
        }
        options.channel.send({
          type: 'ack',
          sessionId: relaySessionId,
          instructionId: message.instructionId,
          disposition: sent ? 'accepted' : 'uncertain',
          ...(sent ? {} : { reason: active ? 'cancel_failed' : 'not_running' }),
        });
        continue;
      }
      if (message.type === 'model_set' && typeof message.instructionId === 'string') {
        const command = planModelChange(typeof message.value === 'string' ? message.value : '', config);
        if (active || command.action !== 'set') {
          options.channel.send({
            type: 'ack',
            sessionId: relaySessionId,
            instructionId: message.instructionId,
            disposition: 'rejected',
            reason: active ? 'busy' : 'model_unavailable',
          });
          continue;
        }
        try {
          const updated = await options.agent.request('session/set_config_option', setConfigParams(grokSessionId, command.configId, command.value));
          const nextConfig = readConfigOptions(updated);
          if (nextConfig.length > 0) {
            config = nextConfig;
          } else {
            config = config.map((option) => option.id === command.configId ? { ...option, currentValue: command.value } : option);
          }
          options.channel.send({ type: 'config', sessionId: relaySessionId, options: config });
          options.channel.send({ type: 'annotate', sessionId: relaySessionId, grokSessionId, model: currentModel(config) });
          options.channel.send({
            type: 'ack',
            sessionId: relaySessionId,
            instructionId: message.instructionId,
            disposition: 'accepted',
          });
        } catch {
          options.channel.send({
            type: 'ack',
            sessionId: relaySessionId,
            instructionId: message.instructionId,
            disposition: 'rejected',
            reason: 'model_failed',
          });
        }
        continue;
      }
      if (message.type === 'shutdown_session') {
        stopped = true;
        expectedShutdown = true;
        if (active) {
          options.agent.notify('session/cancel', { sessionId: grokSessionId });
        }
        if (capabilities.session.close) {
          try {
            await options.agent.request('session/close', { sessionId: grokSessionId });
          } catch {
            // Closing is best-effort when the capability was advertised.
          }
        }
        options.channel.send({
          type: 'event',
          sessionId: relaySessionId,
          event: { type: 'process_exit', code: 0, requestedStop: true },
        });
        exitCode = 0;
        break;
      }
    }
  } finally {
    stopped = true;
    stopHeartbeat();
    stop.abort();
    const closed = formatLogEvent('ipc_channel_closed', {
      session: relaySessionId,
      reason: expectedShutdown ? 'expected' : 'unexpected',
    });
    if (expectedShutdown) {
      options.log?.info(closed);
    } else {
      options.log?.error(closed);
    }
    options.log?.info(formatLogEvent('resources_released', { session: relaySessionId, expected: expectedShutdown }));
    if (!options.agent.exited()) {
      options.agent.kill();
    }
    if (options.channel.isOpen()) {
      options.channel.close();
    }
  }
  return exitCode;
}

export interface AgentSlots {
  update(method: string, params: unknown): void;
  permission(params: unknown): void;
}

export function createAgentSlots(): AgentSlots {
  return {
    update() {
      return undefined;
    },
    permission() {
      return undefined;
    },
  };
}

export function bindAgent(
  peer: JsonRpcPeer,
  pid: number,
  kill: () => void,
  exited: () => boolean,
  slots: AgentSlots = createAgentSlots(),
): SharedAgent {
  return {
    pid,
    request: (method, params) => peer.request(method, params),
    beginPrompt: (sessionId, text) => peer.beginPrompt(sessionId, text),
    notify: (method, params) => peer.notify(method, params),
    onUpdate(listener) {
      slots.update = listener;
    },
    onPermission(listener) {
      slots.permission = listener;
    },
    kill,
    exited,
  };
}

export async function runAttachClient(options: {
  channel: SharedChannel;
  sessionId: string;
  io: SharedIo;
  lines: AsyncIterable<string>;
  signal?: AbortSignal;
  status?: { value: string };
  surface?: ConsoleSurface;
  log?: Logger;
}): Promise<number> {
  const stop = new AbortController();
  const surface = options.surface ?? createConsoleSurface(80, 24, false);
  let pendingDraft: string | null = null;
  options.channel.send({ type: 'attach', sessionId: options.sessionId });
  const first = await options.channel.receive(options.signal ?? stop.signal);
  if (first.status !== 'message') {
    options.io.writeError('No se pudo recuperar el historial. Relay no inicia un agente.');
    return 2;
  }
  const opened = record(first.message);
  if (!opened || opened.type === 'rejected') {
    options.io.writeError(typeof opened?.message === 'string' ? opened.message : 'La sesión no está disponible. Relay no inicia un agente.');
    return 2;
  }
  if (opened.type !== 'snapshot') {
    options.io.writeError('El coordinador no entregó el historial. Relay no inicia un agente.');
    return 2;
  }
  const events = Array.isArray(opened.events) ? opened.events as ConversationEvent[] : [];
  const openedState = typeof opened.state === 'string' ? opened.state : 'UNKNOWN';
  options.io.write(formatHistory({
    sessionId: options.sessionId,
    project: typeof opened.project === 'string' ? opened.project : null,
    state: typeof opened.state === 'string' ? opened.state : null,
    model: typeof opened.model === 'string' ? opened.model : null,
    events,
  }));
  surface.editor = reduceEditor(surface.editor, { type: 'status', text: openedState }).state;
  if (options.status) {
    options.status.value = openedState;
  }
  const opening = renderPrompt(surface.cursor, surface.editor);
  surface.cursor = opening.cursor;
  options.io.write(opening.write);
  const paint = (write: string): void => {
    if (write.length > 0) {
      options.io.write(write);
    }
  };
  const renderFeed = (message: Record<string, unknown>): void => {
    if (message.type === 'submit_result' && typeof message.disposition === 'string') {
      const disposition = message.disposition;
      if (disposition !== 'accepted' && pendingDraft) {
        surface.editor = restoreDraft(surface.editor, pendingDraft);
      }
      if (disposition === 'accepted') {
        pendingDraft = null;
      }
      const notice = submissionNotice(disposition, surface.editor.status);
      options.io.write(`\nRelay\n${notice}`);
      if (disposition !== 'accepted') {
        options.io.write(promptOf(surface.editor));
        options.log?.info(formatLogEvent('local_instruction_rejected', {
          session: options.sessionId,
          state: surface.editor.status,
          disposition,
        }));
      }
      return;
    }
    if (message.type === 'feed') {
      const event = record(message.event);
      if (!event || typeof event.body !== 'string') {
        return;
      }
      const origin = event.origin === 'telegram' || event.origin === 'local' || event.origin === 'agent' || event.origin === 'system'
        ? event.origin
        : 'system';
      const identity = feedIdentity({
        origin,
        kind: typeof event.kind === 'string' ? event.kind : null,
        instructionId: typeof event.instructionId === 'string' ? event.instructionId : null,
        toolKey: typeof event.toolKey === 'string' ? event.toolKey : null,
        id: typeof event.id === 'string' ? event.id : null,
      });
      const painted = renderFeedUpdate(surface.cursor, surface.editor, {
        ...identity,
        body: event.body,
        partial: message.partial === true,
      });
      surface.cursor = painted.cursor;
      paint(painted.write);
      return;
    }
    if (message.type === 'status' && typeof message.state === 'string') {
      if (options.status) {
        options.status.value = message.state;
      }
      if (surface.editor.status === message.state) {
        return;
      }
      surface.editor = reduceEditor(surface.editor, { type: 'status', text: message.state }).state;
      const terminal = message.state === 'IDLE' || message.state === 'FAILED' || message.state === 'STOPPED' || message.state === 'DISCONNECTED';
      if (terminal) {
        const flushed = flushFeed(surface.cursor, surface.editor);
        surface.cursor = flushed.cursor;
        if (flushed.write.length > 0) {
          options.io.write(flushed.write);
          return;
        }
      }
      const prompt = renderPrompt(surface.cursor, surface.editor);
      surface.cursor = prompt.cursor;
      options.io.write(prompt.write);
    }
  };
  const reading = (async () => {
    while (!stop.signal.aborted) {
      const incoming = await options.channel.receive(stop.signal);
      if (incoming.status !== 'message') {
        return incoming.status;
      }
      const message = record(incoming.message);
      if (message) {
        renderFeed(message);
      }
    }
    return 'cancelled';
  })();
  for await (const line of options.lines) {
    if (line === '/detach' || line === '/stop' || line === '/shutdown') {
      const kind = classifyConsoleCommand(line);
      options.log?.info(formatLogEvent('console_close', { session: options.sessionId, kind, expected: true }));
      if (line === '/detach') {
        break;
      }
      if (line === '/shutdown') {
        options.channel.send({ type: 'shutdown_session', sessionId: options.sessionId });
        break;
      }
      options.channel.send({ type: 'submit_cancel', sessionId: options.sessionId });
      continue;
    }
    if (line === '/model' || line.startsWith('/model ')) {
      options.channel.send({ type: 'model_query', sessionId: options.sessionId, value: line.slice('/model'.length).trim() });
      continue;
    }
    const effect = reduceEditor(surface.editor, { type: 'text', text: line });
    const submitted = reduceEditor(effect.state, { type: 'submit' });
    if (submitted.submit && !canSendDraft(surface.editor.status)) {
      surface.editor = effect.state;
      options.io.write(`\nRelay\n${submissionNotice('rejected', surface.editor.status)}`);
      options.io.write(promptOf(surface.editor));
      options.log?.info(formatLogEvent('local_instruction_rejected', {
        session: options.sessionId,
        state: surface.editor.status,
        disposition: 'rejected',
      }));
      continue;
    }
    surface.editor = submitted.state;
    if (submitted.submit) {
      pendingDraft = submitted.submit;
      options.channel.send({ type: 'submit', sessionId: options.sessionId, text: submitted.submit, origin: 'local' });
    }
  }
  stop.abort();
  options.channel.close();
  await reading.catch(() => undefined);
  return 0;
}

const READY_ATTEMPT = /^[0-9a-f]{16}$/;

export function readReadyPayload(text: string): { ok: true; sessionId: string; attempt: string; state: 'IDLE' | 'ATTACHED' } | { ok: false; message: string; attempt: string | null } {
  try {
    const parsed = JSON.parse(text) as { ok?: unknown; sessionId?: unknown; message?: unknown; attempt?: unknown; state?: unknown };
    const attempt = typeof parsed.attempt === 'string' && READY_ATTEMPT.test(parsed.attempt) ? parsed.attempt : null;
    if (
      parsed.ok === true
      && typeof parsed.sessionId === 'string'
      && /^s[0-9a-f]{12}$/.test(parsed.sessionId)
      && attempt
      && (parsed.state === 'IDLE' || parsed.state === 'ATTACHED')
    ) {
      return { ok: true, sessionId: parsed.sessionId, attempt, state: parsed.state };
    }
    if (typeof parsed.message === 'string' && parsed.message.length > 0) {
      return { ok: false, message: parsed.message.slice(0, 500), attempt };
    }
  } catch {
    return { ok: false, message: 'El propietario no anunció una sesión válida.', attempt: null };
  }
  return { ok: false, message: 'El propietario no anunció una sesión válida.', attempt: null };
}

function connectPipe(name: string): Promise<net.Socket> {
  return new Promise((resolve, reject) => {
    const socket = net.connect(name);
    const fail = (error: Error): void => {
      socket.destroy();
      reject(error);
    };
    socket.once('error', fail);
    socket.once('connect', () => {
      socket.off('error', fail);
      resolve(socket);
    });
  });
}

async function openChannel(): Promise<ControlChannel> {
  const paths = relayPaths(relayHome());
  const channel = new ControlChannel(asControlSocket(await connectPipe(pipeName(process.env.USERNAME || 'user'))));
  const secret = readFileSync(paths.ipcSecret, 'utf8').trim();
  channel.send({ type: 'auth', secret });
  const ready = await channel.next(5_000);
  if (!ready || typeof ready !== 'object' || (ready as { type?: string }).type !== 'ready') {
    channel.close();
    throw new Error('El coordinador rechazó la conexión local.');
  }
  return channel;
}

export function projectNameOf(cwd: string): string {
  try {
    const parsed = JSON.parse(readFileSync(path.join(cwd, 'package.json'), 'utf8')) as { name?: unknown };
    return projectLabel(cwd, typeof parsed.name === 'string' ? parsed.name : null);
  } catch {
    return projectLabel(cwd, null);
  }
}

export interface LookupSnapshot {
  sessions: SessionRecord[];
  instructions: { id: string; sessionId: string | null; state: InstructionRecord['state'] }[];
  liveSessionIds: string[];
  historySessionIds: string[];
}

export function readLookupPayload(value: unknown): LookupSnapshot | null {
  const body = record(value);
  if (!body || body.type !== 'lookup_result' || !Array.isArray(body.sessions)) {
    return null;
  }
  const sessions: SessionRecord[] = [];
  for (const row of body.sessions) {
    const item = record(row);
    if (!item || typeof item.id !== 'string' || typeof item.cwd !== 'string') {
      continue;
    }
    const mode = item.mode === 'acp' || item.mode === 'shared' || item.mode === 'interactive' ? item.mode : 'interactive';
    const state = typeof item.state === 'string' ? item.state : 'UNKNOWN';
    sessions.push({
      id: item.id,
      agent: 'grok',
      mode,
      grokSessionId: typeof item.grokSessionId === 'string' ? item.grokSessionId : null,
      project: typeof item.project === 'string' ? item.project : 'relay',
      cwd: item.cwd,
      pid: typeof item.pid === 'number' ? item.pid : null,
      model: typeof item.model === 'string' ? item.model : null,
      state: state as SessionRecord['state'],
      remoteEnabled: item.remoteEnabled !== false,
      createdAt: typeof item.createdAt === 'number' ? item.createdAt : 0,
      lastActivityAt: typeof item.lastActivityAt === 'number' ? item.lastActivityAt : 0,
      turnStartedAt: typeof item.turnStartedAt === 'number' ? item.turnStartedAt : null,
      turnDurationMs: typeof item.turnDurationMs === 'number' ? item.turnDurationMs : null,
      lastResult: typeof item.lastResult === 'string' ? item.lastResult : null,
      lastResultAvailable: item.lastResultAvailable === true,
      lastResultComplete: item.lastResultComplete !== false,
      lastResultNote: typeof item.lastResultNote === 'string' ? item.lastResultNote : null,
      connected: item.connected === true,
      awaitingReconnect: item.awaitingReconnect === true,
    });
  }
  const instructions: LookupSnapshot['instructions'] = [];
  if (Array.isArray(body.instructions)) {
    for (const row of body.instructions) {
      const item = record(row);
      const state = item?.state;
      if (!item || typeof item.id !== 'string') {
        continue;
      }
      if (state !== 'queued' && state !== 'sending' && state !== 'accepted' && state !== 'rejected' && state !== 'uncertain' && state !== 'completed') {
        continue;
      }
      instructions.push({
        id: item.id,
        sessionId: typeof item.sessionId === 'string' ? item.sessionId : null,
        state,
      });
    }
  }
  const strings = (value: unknown): string[] => Array.isArray(value)
    ? value.filter((item): item is string => typeof item === 'string')
    : [];
  return {
    sessions,
    instructions,
    liveSessionIds: strings(body.liveSessionIds),
    historySessionIds: strings(body.historySessionIds),
  };
}

function writeReady(file: string | null, payload: { ok: true; sessionId: string; attempt: string; state: 'IDLE' | 'ATTACHED' } | { ok: false; message: string; attempt: string | null }): void {
  if (!file) {
    return;
  }
  const temporary = `${file}.${process.pid}.tmp`;
  writeFileSync(temporary, JSON.stringify(payload));
  renameSync(temporary, file);
}

function legacyPipeOpen(): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = net.connect(legacyPipeName(process.env.USERNAME || 'user'));
    let settled = false;
    const finish = (value: boolean): void => {
      if (settled) {
        return;
      }
      settled = true;
      socket.destroy();
      resolve(value);
    };
    socket.setTimeout(300);
    socket.once('connect', () => finish(true));
    socket.once('timeout', () => finish(false));
    socket.once('error', () => finish(false));
  });
}

async function ensureLocalCoordinator(pipe: string): Promise<void> {
  try {
    const existing = await connectPipe(pipe);
    existing.destroy();
    return;
  } catch {
    // The coordinator is not listening yet.
  }
  const cli = fileURLToPath(new URL('../cli.js', import.meta.url));
  const child = spawn(process.execPath, [cli, 'coordinator'], {
    detached: true,
    stdio: 'ignore',
    windowsHide: true,
    env: childEnvironment(process.env),
  });
  child.unref();
  for (let attempt = 0; attempt < 50; attempt += 1) {
    try {
      const socket = await connectPipe(pipe);
      socket.destroy();
      return;
    } catch {
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  }
  throw new Error('No se pudo iniciar el coordinador.');
}

function ownerLogger(): Logger {
  try {
    return createLogger(relayPaths(relayHome()).log);
  } catch {
    return {
      info() {
        return undefined;
      },
      error() {
        return undefined;
      },
    };
  }
}

function rememberedInstructions(snapshot: LookupSnapshot): InstructionRecord[] {
  return snapshot.instructions.map((item) => ({
    id: item.id,
    sessionId: item.sessionId,
    updateId: null,
    body: '',
    state: item.state,
    reason: null,
    createdAt: 0,
    updatedAt: 0,
  }));
}

export async function launchSharedCli(options: {
  cwd: string;
  resume: string | null;
  owner: boolean;
  readyFile: string | null;
  attempt: string | null;
}): Promise<number> {
  if (await legacyPipeOpen() && blocksLiveUpgrade(process.env, true)) {
    const message = `v0.1.1 sigue usando el directorio de datos por defecto. Detén ese coordinador antes de abrir ${BRAND.version} sobre los mismos datos.`;
    writeReady(options.readyFile, { ok: false, message, attempt: options.attempt });
    process.stderr.write(`${message}\n`);
    return 2;
  }
  if (options.owner) {
    return runDetachedOwner(options);
  }
  await ensureLocalCoordinator(pipeName(process.env.USERNAME || 'user'));
  return runForegroundShared(options);
}

async function runDetachedOwner(options: {
  cwd: string;
  resume: string | null;
  readyFile: string | null;
  attempt: string | null;
}): Promise<number> {
  let channel: ControlChannel | null = null;
  try {
    channel = await openChannel();
    channel.send({ type: 'lookup', cwd: options.cwd });
    const snapshot = readLookupPayload(await channel.next(5_000));
    if (!snapshot) {
      writeReady(options.readyFile, { ok: false, message: 'El coordinador no entregó el estado de las sesiones.', attempt: options.attempt });
      channel.close();
      return 2;
    }
    const newRelayId = createId('s');
    const plan = planBeforeSpawn({
      requestedId: options.resume,
      cwd: options.cwd,
      sessions: snapshot.sessions,
      liveSessionIds: snapshot.liveSessionIds,
      newRelayId,
    });
    if (plan.action === 'refuse') {
      writeReady(options.readyFile, { ok: false, message: plan.message, attempt: options.attempt });
      channel.close();
      return 2;
    }
    if (plan.action === 'attach') {
      writeReady(options.readyFile, { ok: true, sessionId: plan.sessionId, attempt: options.attempt ?? randomBytes(8).toString('hex'), state: 'ATTACHED' });
      channel.close();
      return 0;
    }
    const spec = acpLaunch(options.cwd);
    const child = spawn(spec.file, spec.args, {
      cwd: spec.cwd,
      env: childEnvironment(process.env),
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    }) as ChildProcessWithoutNullStreams;
    let exited = false;
    child.on('exit', () => {
      exited = true;
    });
    const slots = createAgentSlots();
    const peer = new JsonRpcPeer(child.stdout, child.stdin, {
      onNotification(method, params) {
        slots.update(method, params);
      },
      onPermission(params) {
        slots.permission(params);
      },
      onClose() {
        exited = true;
      },
    });
    const agent = bindAgent(peer, child.pid ?? 0, () => child.kill(), () => exited, slots);
    const code = await runSharedOwner({
      cwd: options.cwd,
      project: projectNameOf(options.cwd),
      resumeId: options.resume,
      sessions: snapshot.sessions,
      pendingInstructions: rememberedInstructions(snapshot),
      liveSessionIds: snapshot.liveSessionIds,
      newRelayId,
      priorHistory: snapshot.historySessionIds.includes(plan.relaySessionId),
      onReady: (sessionId) => writeReady(options.readyFile, {
        ok: true,
        sessionId,
        attempt: options.attempt ?? randomBytes(8).toString('hex'),
        state: 'IDLE',
      }),
      io: {
        write() {
          return undefined;
        },
        writeError(text) {
          writeReady(options.readyFile, { ok: false, message: text, attempt: options.attempt });
        },
      },
      log: ownerLogger(),
      agent,
      channel,
      now: () => Date.now(),
    });
    return code;
  } catch (error) {
    writeReady(options.readyFile, { ok: false, message: error instanceof Error ? error.message : 'No se pudo iniciar el propietario.', attempt: options.attempt });
    channel?.close();
    return 1;
  }
}

async function openAttachedSession(channel: ControlChannel, sessionId: string): Promise<number> {
  const status = { value: 'UNKNOWN' };
  const interactive = process.stdout.isTTY === true;
  const io: SharedIo = {
    write: (text) => {
      if (text.length === 0) {
        return;
      }
      if (!interactive && !text.endsWith('\n')) {
        process.stdout.write(`${text}\n`);
        return;
      }
      process.stdout.write(text);
    },
    writeError: (text) => process.stderr.write(text.endsWith('\n') ? text : `${text}\n`),
  };
  const surface = createConsoleSurface(process.stdout.columns || 80, process.stdout.rows || 24, process.stdout.isTTY === true);
  return runAttachClient({ channel, sessionId, io, lines: readConsoleLines(surface), status, surface, log: ownerLogger() });
}

async function runForegroundShared(options: { cwd: string; resume: string | null }): Promise<number> {
  const channel = await openChannel();
  channel.send({ type: 'lookup', cwd: options.cwd });
  const snapshot = readLookupPayload(await channel.next(5_000));
  if (!snapshot) {
    channel.close();
    process.stderr.write('El coordinador no entregó el estado de las sesiones.\n');
    return 2;
  }
  const plan: RecoveryPlan = planBeforeSpawn({
    requestedId: options.resume,
    cwd: options.cwd,
    sessions: snapshot.sessions,
    liveSessionIds: snapshot.liveSessionIds,
    newRelayId: createId('s'),
  });
  if (plan.action === 'refuse') {
    channel.close();
    process.stderr.write(`${plan.message}\n`);
    return 2;
  }
  let sessionId = plan.action === 'attach' ? plan.sessionId : plan.relaySessionId;
  if (plan.action !== 'attach') {
    const attempt = randomBytes(8).toString('hex');
    const ready = path.join(relayPaths(relayHome()).home, `ready-${process.pid}-${attempt}.json`);
    rmSync(ready, { force: true });
    const cli = fileURLToPath(new URL('../cli.js', import.meta.url));
    const args = [cli, 'grok', '--shared', '--owner', '--ready', ready, '--attempt', attempt];
    if (options.resume) {
      args.push('--resume', options.resume);
    }
    const child = spawn(process.execPath, args, {
      detached: true,
      stdio: 'ignore',
      windowsHide: true,
      cwd: options.cwd,
      env: childEnvironment(process.env),
    });
    child.unref();
    const started = Date.now();
    let payload: ReturnType<typeof readReadyPayload> | null = null;
    while (Date.now() - started < 30_000) {
      try {
        const parsed = readReadyPayload(readFileSync(ready, 'utf8'));
        if (parsed.attempt !== attempt) {
          await new Promise((resolve) => setTimeout(resolve, 100));
          continue;
        }
        payload = parsed;
        break;
      } catch {
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
    }
    rmSync(ready, { force: true });
    rmSync(`${ready}.${child.pid ?? 0}.tmp`, { force: true });
    if (!payload || !payload.ok) {
      channel.close();
      process.stderr.write(`${payload && !payload.ok ? payload.message : 'El propietario no arrancó. Relay no abre otra conversación.'}\n`);
      return 2;
    }
    sessionId = payload.sessionId;
  }
  return openAttachedSession(channel, sessionId);
}

export async function runAttachCommand(sessionId: string | null): Promise<number> {
  if (await legacyPipeOpen() && blocksLiveUpgrade(process.env, true)) {
    process.stderr.write('v0.1.1 sigue usando el directorio de datos por defecto. Relay no se conecta a esa instancia.\n');
    return 2;
  }
  let channel: ControlChannel;
  try {
    channel = await openChannel();
  } catch {
    process.stderr.write('El coordinador no está en ejecución. Relay no inicia un agente.\n');
    return 2;
  }
  let target = sessionId;
  if (!target) {
    channel.send({ type: 'lookup', cwd: process.cwd() });
    const snapshot = readLookupPayload(await channel.next(5_000).catch(() => null));
    const live = snapshot?.sessions.filter((session) => session.mode === 'shared' && snapshot.liveSessionIds.includes(session.id) && session.cwd === process.cwd()) ?? [];
    if (live.length !== 1) {
      channel.close();
      process.stderr.write('Indica la sesión: relay attach <sessionId>. Relay no inicia un agente.\n');
      return 2;
    }
    const only = live[0];
    if (!only) {
      channel.close();
      return 2;
    }
    target = only.id;
  }
  return openAttachedSession(channel, target);
}

async function* readConsoleLines(surface: ConsoleSurface): AsyncGenerator<string> {
  if (!process.stdin.isTTY) {
    process.stdin.setEncoding('utf8');
    let buffer = '';
    for await (const chunk of process.stdin) {
      buffer += chunk;
      let newline = buffer.indexOf('\n');
      while (newline >= 0) {
        yield buffer.slice(0, newline).replace(/\r$/, '');
        buffer = buffer.slice(newline + 1);
        newline = buffer.indexOf('\n');
      }
    }
    return;
  }
  process.stdin.setRawMode(true);
  process.stdin.setEncoding('utf8');
  process.stdin.resume();
  const queue: string[] = [];
  let notify: (() => void) | null = null;
  const onResize = (): void => {
    surface.editor = reduceEditor(surface.editor, { type: 'resize', cols: process.stdout.columns || 80, rows: process.stdout.rows || 24 }).state;
    const painted = repaintLive(surface.cursor, surface.editor);
    surface.cursor = painted.cursor;
    if (painted.write.length > 0) {
      process.stdout.write(painted.write);
    }
  };
  process.stdout.on('resize', onResize);
  process.stdin.on('data', (data: string) => {
    const effect = classifyKey(data, surface.editor.status);
    if (effect.type === 'command') {
      queue.push(effect.command);
    } else if (effect.action.type === 'submit') {
      const submitted = reduceEditor(surface.editor, effect.action);
      if (submitted.submit && !canSendDraft(surface.editor.status)) {
        process.stdout.write(`\nRelay\n${submissionNotice('rejected', surface.editor.status)}\n${promptOf(surface.editor)}`);
      } else {
        surface.editor = submitted.state;
        if (submitted.submit) {
          queue.push(submitted.submit);
        }
      }
    } else {
      surface.editor = reduceEditor(surface.editor, effect.action).state;
    }
    const painted = renderPrompt(surface.cursor, surface.editor);
    surface.cursor = painted.cursor;
    if (process.stdout.isTTY === true) {
      process.stdout.write(painted.write);
    }
    notify?.();
  });
  try {
    while (true) {
      if (queue.length === 0) {
        await new Promise<void>((resolve) => {
          notify = resolve;
        });
        notify = null;
      }
      const next = queue.shift();
      if (next !== undefined) {
        yield next;
      }
    }
  } finally {
    process.stdin.setRawMode(false);
    process.stdout.off('resize', onResize);
  }
}

export function describeStartup(capabilities: AgentCapabilities, resume: boolean): string {
  if (!resume) {
    return 'Nueva sesión compartida.';
  }
  const method = chooseRestoreMethod(capabilities);
  return method ? `Recuperación mediante ${method}.` : 'Sin capacidad de recuperación anunciada.';
}
