import { secretsEqual } from '../security/secret.js';
import { formatLogEvent, type Logger } from '../security/logger.js';
import { applySessionEvent, rememberResult } from '../sessions/lifecycle.js';
import { applyHook } from '../sessions/hooks.js';
import { authorizeRegistration, heartbeatRecovery } from '../sessions/recover.js';
import { isTerminal } from '../core/states.js';
import type { SessionRecord } from '../sessions/types.js';
import type { Store } from '../storage/store.js';
import { readStoredHook } from '../hooks/events.js';
import { HookDedupe } from '../hooks/dedupe.js';
import { parseUsagePayload } from '../usage/parse.js';
import { createId } from '../core/ids.js';
import { formatNotice } from '../telegram/format.js';
import { redact } from '../security/redact.js';
import { REMOTE_APPROVAL_ENABLED } from '../shared/audit.js';
import { annotateInstruction, executionFromOutcome } from '../shared/instructions.js';
import { boundUnits, TELEGRAM_FILE_UTF8, utf8Bytes } from '../shared/limits.js';
import { presentResult } from '../telegram/format.js';
import { acceptPart, type Assembly } from '../shared/transfer.js';
import type { TurnOutcome } from '../shared/drive.js';
import { planModelChange } from '../shared/models.js';
import { createBlockedPermission, formatPermission, permissionButtons, permissionIdentity } from '../shared/permissions.js';
import type { EnqueueResult } from '../shared/submit.js';
import { ConnectionHub } from './hub.js';
import { parseClientEvent, type ClientEvent } from './protocol.js';

export interface SharedRuntime {
  enqueue(input: { text: string; sessionId: string; kind: 'prompt' | 'cancel' }): Promise<EnqueueResult>;
  gateHeld(sessionId: string): boolean;
}

const silentLogger: Logger = {
  info() {
    return undefined;
  },
  error() {
    return undefined;
  },
};

const DISCONNECT_DETAIL = 'La conexión no se puede recuperar sin perder el contexto. Relay no abrirá otra sesión. Hace falta intervención explícita.';
const RECEIVER_DETAIL = 'El receptor de instrucciones no está disponible. Relay no reenviará instrucciones pendientes. Hace falta intervención explícita.';

export interface Peer {
  send(message: unknown): void;
  close(): void;
}

interface PeerState {
  authorized: boolean;
  sessionId: string | null;
  epoch: number;
  invalid: number;
  watching: { sessionId: string; send: (message: unknown) => void } | null;
}

interface OwnerBinding {
  peer: Peer;
  epoch: number;
}

export class CoordinatorService {
  readonly hub: ConnectionHub;
  private readonly peers = new Map<Peer, PeerState>();
  private readonly owners = new Map<string, OwnerBinding>();
  private readonly expectedClose = new Set<string>();
  private readonly dedupe = new HookDedupe();
  private readonly recoveryNotes = new Map<string, string>();
  private readonly assemblies = new Map<string, Assembly>();

  private shared: SharedRuntime | null = null;

  constructor(
    private readonly store: Store,
    private readonly secret: string,
    private readonly notify: (text: string, buttons?: { text: string; data: string }[][], file?: { filename: string; body: string }) => void,
    private readonly onShutdown: () => void,
    private readonly releaseSession: (sessionId: string) => void,
    private readonly logger: Logger = silentLogger,
    hub?: ConnectionHub,
  ) {
    this.hub = hub ?? new ConnectionHub(10_000, (notice) => {
      this.logger.error(formatLogEvent(notice.event, {
        session: notice.sessionId,
        instruction: notice.instructionId,
        reason: notice.reason ?? null,
      }));
    });
  }

  setSharedRuntime(runtime: SharedRuntime): void {
    this.shared = runtime;
  }

  addPeer(peer: Peer): void {
    this.peers.set(peer, { authorized: false, sessionId: null, epoch: 0, invalid: 0, watching: null });
  }

  onMessage(peer: Peer, raw: unknown): void {
    const state = this.peers.get(peer);
    if (!state) {
      peer.close();
      return;
    }
    const message = parseClientEvent(raw);
    if (!message) {
      state.invalid += 1;
      if (!state.authorized || state.invalid > 8) {
        peer.close();
      }
      return;
    }
    if (!state.authorized) {
      if (message.type !== 'auth' || !secretsEqual(message.secret, this.secret)) {
        peer.send({ type: 'unauthorized' });
        peer.close();
        return;
      }
      state.authorized = true;
      peer.send({ type: 'ready' });
      return;
    }
    this.dispatch(peer, state, message);
  }

  onClose(peer: Peer): void {
    const state = this.peers.get(peer);
    this.peers.delete(peer);
    if (state?.watching) {
      this.hub.unwatch(state.watching.sessionId, state.watching.send);
    }
    if (!state?.sessionId) {
      return;
    }
    const current = this.owners.get(state.sessionId);
    if (!current || current.peer !== peer || current.epoch !== state.epoch) {
      this.logger.info(formatLogEvent('stale_owner_closed', { session: state.sessionId, expected: true }));
      return;
    }
    this.owners.delete(state.sessionId);
    this.hub.detach(state.sessionId);
    const session = this.store.getSession(state.sessionId);
    const voluntary = this.expectedClose.has(state.sessionId) || session?.state === 'STOPPED';
    const terminal = session != null && isTerminal(session.state);
    const closed = formatLogEvent('ipc_channel_closed', {
      session: state.sessionId,
      reason: voluntary ? 'expected' : terminal ? 'terminal' : 'unexpected',
    });
    if (voluntary || terminal) {
      this.logger.info(closed);
      this.logger.info(formatLogEvent('resources_released', { session: state.sessionId, expected: voluntary }));
    } else {
      this.logger.error(closed);
    }
    if (!session || isTerminal(session.state)) {
      return;
    }
    const next = applySessionEvent(session, { type: 'disconnected' }, Date.now()).session;
    this.store.saveSession(next);
    this.observeAvailability(session, next);
    this.notify(this.notice('Sesión desconectada', next, DISCONNECT_DETAIL));
  }

  applyInbox(raw: string, now = Date.now()): void {
    if (this.dedupe.duplicate(raw, now)) {
      return;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      return;
    }
    const hook = readStoredHook(parsed);
    if (!hook.ok) {
      return;
    }
    const applied = applyHook(this.store.listSessions(), hook.hook, now);
    for (const session of applied.sessions) {
      this.store.saveSession(session);
    }
    if (!applied.notice || !applied.matchedSessionId) {
      return;
    }
    const session = applied.sessions.find((item) => item.id === applied.matchedSessionId);
    if (!session) {
      return;
    }
    const titles = {
      session_started: 'Sesión iniciada',
      turn_finished: 'Turno finalizado',
      error: 'Error de sesión',
      grok_session_ended: 'La sesión de Grok terminó',
    } as const;
    const detail = applied.notice === 'turn_finished'
      ? session.lastResultAvailable && session.lastResult
        ? previewResult(session.lastResult)
        : 'Resultado: no disponible'
      : applied.notice === 'grok_session_ended'
        ? 'El proceso de la terminal puede seguir abierto. Esto no marca un objetivo como completado.'
        : null;
    this.notify(this.notice(titles[applied.notice], session, detail));
  }

  private dispatch(peer: Peer, state: PeerState, message: ClientEvent): void {
    if (message.type === 'auth') {
      return;
    }
    if (message.type === 'shutdown') {
      this.onShutdown();
      return;
    }
    if (
      message.type === 'lookup'
      || message.type === 'attach'
      || message.type === 'submit'
      || message.type === 'submit_cancel'
      || message.type === 'model_query'
      || message.type === 'shutdown_session'
    ) {
      this.acceptShared(this.handleWatcher(peer, state, message));
      return;
    }
    if (message.type === 'register') {
      const now = Date.now();
      const existing = this.store.getSession(message.session.id);
      const liveOwner = message.session.mode === 'shared' && existing?.connected === true && this.hub.has(existing.id);
      const decision = authorizeRegistration({
        existing: existing ?? null,
        request: message.session,
        liveOwner,
        now,
      });
      if (!decision.ok) {
        this.logger.info(formatLogEvent('registration_rejected', {
          session: message.session.id,
          reason: decision.reason,
          intent: message.session.intent ?? 'inferred',
        }));
        peer.send({ type: 'rejected', reason: decision.reason, message: decision.message });
        return;
      }
      const previous = this.owners.get(decision.session.id);
      if (previous && previous.peer !== peer) {
        const old = this.peers.get(previous.peer);
        if (old) {
          old.epoch = 0;
        }
        this.logger.info(formatLogEvent('owner_replaced', { session: decision.session.id }));
      }
      const epoch = (previous?.epoch ?? 0) + 1;
      this.owners.set(decision.session.id, { peer, epoch });
      state.sessionId = decision.session.id;
      state.epoch = epoch;
      this.recoveryNotes.delete(decision.session.id);
      this.expectedClose.delete(decision.session.id);
      this.store.saveSession(decision.session);
      this.hub.attach(decision.session.id, (value) => peer.send(value));
      if (decision.kind === 'recover') {
        this.logger.info(formatLogEvent('recovery_requested', {
          session: decision.session.id,
          from: existing?.state ?? 'none',
          to: 'STARTING',
        }));
      }
      this.logger.info(formatLogEvent('owner_registered', {
        session: decision.session.id,
        kind: decision.kind,
        state: decision.session.state,
      }));
      if (!existing || existing.state !== decision.session.state) {
        this.logger.info(formatLogEvent('availability', {
          session: decision.session.id,
          from: existing?.state ?? 'none',
          to: decision.session.state,
        }));
      }
      peer.send({ type: 'registered', sessionId: decision.session.id, state: decision.session.state, kind: decision.kind });
      return;
    }
    const sessionId = state.sessionId;
    if (!sessionId || !this.ownsSession(peer, state) || ('sessionId' in message && message.sessionId !== sessionId)) {
      if (sessionId && !this.ownsSession(peer, state)) {
        this.logger.info(formatLogEvent('stale_owner', { session: sessionId }));
      }
      if (message.type === 'ack' && sessionId && typeof message.instructionId === 'string') {
        this.logger.error(formatLogEvent('ack_ignored', {
          session: sessionId,
          instruction: message.instructionId,
          reason: 'session_mismatch',
        }));
      }
      return;
    }
    if (message.type === 'heartbeat') {
      this.applyHeartbeat(sessionId, message);
      return;
    }
    if (message.type === 'event') {
      const session = this.store.getSession(sessionId);
      if (!session) {
        return;
      }
      if (message.event.type === 'process_exit' && message.event.requestedStop) {
        this.expectedClose.add(sessionId);
      }
      const effect = applySessionEvent(session, message.event, Date.now());
      this.store.saveSession(effect.session);
      this.observeAvailability(session, effect.session);
      if (message.event.type === 'ready' || message.event.type === 'spawn_failed') {
        peer.send({
          type: 'applied',
          sessionId: sessionId,
          event: message.event.type,
          state: effect.session.state,
          accepted: effect.accepted,
        });
        const line = formatLogEvent(message.event.type === 'ready' ? 'coordinator_confirmed' : 'session_failed', {
          session: sessionId,
          state: effect.session.state,
          accepted: effect.accepted,
        });
        if (message.event.type === 'ready' && effect.accepted) {
          this.logger.info(line);
        } else {
          this.logger.error(line);
        }
      }
      if (message.event.type === 'disconnected' && effect.changed) {
        this.notify(this.notice('Sesión desconectada', effect.session, DISCONNECT_DETAIL));
      }
      if (effect.turnCompleted || effect.sessionEnded) {
        this.releaseGate(session.id);
      }
      return;
    }
    if (message.type === 'ack') {
      const matched = this.hub.ack(sessionId, message.instructionId, {
        disposition: message.disposition,
        ...(message.reason ? { reason: message.reason } : {}),
      });
      if (!matched) {
        this.logger.error(formatLogEvent('ack_ignored', {
          session: sessionId,
          instruction: message.instructionId,
          reason: 'unmatched',
        }));
      }
      return;
    }
    if (message.type === 'annotate') {
      const session = this.store.getSession(sessionId);
      if (!session) {
        return;
      }
      if (message.grokSessionId) {
        const clash = this.store.listSessions().find((item) => item.id !== session.id
          && item.grokSessionId === message.grokSessionId
          && item.connected
          && this.hub.has(item.id));
        if (clash) {
          peer.send({ type: 'rejected', reason: 'owner_exists', message: 'Esa conversación de Grok ya tiene un propietario.' });
          const failed = applySessionEvent(session, { type: 'spawn_failed' }, Date.now()).session;
          this.store.saveSession({ ...failed, connected: false });
          this.hub.detach(session.id);
          state.sessionId = null;
          return;
        }
      }
      this.store.saveSession({
        ...session,
        grokSessionId: message.grokSessionId ?? session.grokSessionId,
        model: message.model ?? session.model,
        lastActivityAt: Date.now(),
      });
      return;
    }
    if (message.type === 'config') {
      this.store.saveConfigOptions(sessionId, message.options);
      return;
    }
    if (message.type === 'execution') {
      const instruction = this.store.getInstruction(message.instructionId);
      if (instruction && instruction.sessionId === sessionId) {
        this.store.saveInstruction({
          ...annotateInstruction(instruction),
          executionState: message.execution,
          updatedAt: Date.now(),
        });
      }
      const current = this.store.getSession(sessionId);
      this.hub.feed(sessionId, { type: 'status', state: current?.state ?? 'UNKNOWN', execution: message.execution });
      return;
    }
    if (message.type === 'transcript') {
      if (message.partial) {
        if (message.visibility === 'user') {
          this.hub.feed(sessionId, {
            type: 'feed',
            partial: true,
            event: {
              id: message.instructionId ?? message.toolKey ?? 'partial',
              sessionId,
              instructionId: message.instructionId,
              kind: message.kind,
              visibility: message.visibility,
              origin: message.origin,
              body: message.body,
              toolKey: message.toolKey,
            },
          });
        }
        return;
      }
      const stored = this.store.appendEvent({
        id: createId('e'),
        sessionId: sessionId,
        instructionId: message.instructionId,
        turnId: message.instructionId,
        kind: message.kind,
        visibility: message.visibility,
        origin: message.origin,
        body: message.body,
        createdAt: Date.now(),
        sequence: this.store.nextSequence(sessionId),
        toolKey: message.toolKey,
      }, message.replace);
      if (stored.visibility === 'user' && !message.partial) {
        this.hub.feed(sessionId, { type: 'feed', event: stored, partial: false });
      } else if (message.partial && message.visibility === 'user') {
        this.hub.feed(sessionId, {
          type: 'feed',
          partial: true,
          event: {
            id: message.instructionId ?? message.toolKey ?? 'partial',
            sessionId,
            instructionId: message.instructionId,
            kind: message.kind,
            visibility: message.visibility,
            origin: message.origin,
            body: message.body,
            toolKey: message.toolKey,
          },
        });
      }
      return;
    }
    if (message.type === 'transcript_part') {
      const decision = acceptPart(this.assemblies.get(sessionId) ?? null, {
        sessionId,
        instructionId: message.instructionId,
        turnId: message.turnId,
        sequence: message.sequence,
        mode: message.mode,
        body: message.body,
        final: message.final,
      });
      this.assemblies.set(sessionId, decision.assembly);
      if (decision.status === 'applied' || decision.status === 'over_budget') {
        this.hub.feed(sessionId, {
          type: 'feed',
          partial: !message.final,
          event: {
            id: message.instructionId,
            sessionId,
            instructionId: message.instructionId,
            turnId: message.turnId,
            kind: 'agent',
            visibility: 'user',
            origin: 'agent',
            body: decision.assembly.text,
          },
        });
        if (message.final) {
          this.store.appendEvent({
            id: createId('e'),
            sessionId,
            instructionId: message.instructionId,
            turnId: message.turnId,
            kind: 'agent',
            visibility: 'user',
            origin: 'agent',
            body: decision.assembly.text,
            createdAt: Date.now(),
            sequence: this.store.nextSequence(sessionId),
            toolKey: null,
            complete: decision.assembly.complete,
            incompleteReason: decision.assembly.reason,
          }, true);
        }
      } else if (decision.status !== 'duplicate') {
        this.logger.error(formatLogEvent('transfer_rejected', {
          session: sessionId,
          instruction: message.instructionId,
          reason: decision.status,
        }));
      }
      return;
    }
    if (message.type === 'permission_request') {
      const now = Date.now();
      const row = createBlockedPermission({
        id: permissionIdentity(sessionId, message.view.toolCallId, now),
        sessionId: sessionId,
        view: message.view,
        now,
      });
      this.store.savePermission(row);
      const current = this.store.getSession(sessionId);
      const text = formatPermission({ project: current?.project ?? 'relay', sessionId: sessionId, request: row });
      this.notify(text, permissionButtons(row, REMOTE_APPROVAL_ENABLED));
      this.hub.feed(sessionId, { type: 'feed', event: { origin: 'system', visibility: 'user', body: text } });
      return;
    }
    if (message.type === 'usage') {
      const parsed = parseUsagePayload(message.payload);
      this.store.saveUsage({
        id: createId('u'),
        sessionId: sessionId,
        invocationId: message.invocationId,
        model: parsed.model,
        inputTokens: parsed.inputTokens,
        outputTokens: parsed.outputTokens,
        cacheTokens: parsed.cacheTokens,
        reasoningTokens: parsed.reasoningTokens,
        reportedTotal: parsed.reportedTotal,
        durationMs: parsed.durationMs,
        equivalentCost: parsed.equivalentCost,
        costCurrency: parsed.costCurrency,
        available: parsed.available,
        createdAt: Date.now(),
      });
      if (parsed.model) {
        const session = this.store.getSession(sessionId);
        if (session && !session.model) {
          this.store.saveSession({ ...session, model: parsed.model });
        }
      }
      return;
    }
    if (message.type === 'turn') {
      const session = this.store.getSession(sessionId);
      if (!session) {
        return;
      }
      const assembled = message.resultAssembled ? this.assemblies.get(sessionId) : null;
      const transferOk = !message.resultAssembled || (assembled?.final === true && assembled.complete && assembled.instructionId === message.instructionId);
      const resultText = message.resultAssembled ? assembled?.text ?? null : message.resultText;
      const event = message.outcome === 'failed'
        ? { type: 'turn_failed' as const }
        : message.outcome === 'cancelled'
          ? { type: 'turn_cancelled' as const }
          : { type: 'turn_finished' as const };
      let next = applySessionEvent(session, event, Date.now()).session;
      next = rememberResult(next, transferOk && (message.resultAvailable || Boolean(resultText)), resultText, message.model, Date.now());
      if (!transferOk) {
        next = {
          ...next,
          lastResult: resultText,
          lastResultAvailable: Boolean(resultText && resultText.trim().length > 0),
          lastResultComplete: false,
          lastResultNote: 'Transferencia incompleta. El resultado no se da por recibido.',
        };
      }
      this.store.saveSession(next);
      this.observeAvailability(session, next);
      const instruction = this.store.getInstruction(message.instructionId);
      if (instruction && (instruction.state === 'accepted' || instruction.state === 'uncertain' || instruction.state === 'sending')) {
        this.store.saveInstruction({
          ...annotateInstruction(instruction),
          state: message.outcome === 'failed' ? 'rejected' : 'completed',
          deliveryState: message.outcome === 'failed' ? 'rejected' : 'accepted',
          executionState: executionFromOutcome(message.outcome),
          reason: message.outcome,
          updatedAt: Date.now(),
        });
      }
      if (message.resultAvailable && message.resultText) {
        const stored = this.store.appendEvent({
          id: createId('e'),
          sessionId: session.id,
          instructionId: message.instructionId,
          turnId: message.instructionId,
          kind: 'agent',
          visibility: 'user',
          origin: 'agent',
          body: message.resultText,
          createdAt: Date.now(),
          sequence: this.store.nextSequence(session.id),
          toolKey: null,
        }, true);
        this.hub.feed(session.id, { type: 'feed', event: stored });
      }
      this.hub.feed(session.id, { type: 'status', state: next.state, model: next.model });
      this.releaseGate(session.id);
      const visible = next.lastResult ? presentResult(redact(next.lastResult), next.lastResultComplete, next.lastResultNote) : null;
      const partialLabel = visible ? partialLabelFor(message.outcome) : null;
      const detail = visible
        ? partialLabel ? `${visible}\n${partialLabel}` : visible
        : message.outcome === 'cancel_requested'
          ? 'El agente no confirmó la cancelación. Resultado: no disponible.'
          : message.outcome === 'cancelled'
            ? 'Cancelación confirmada. Resultado: no disponible.'
            : message.outcome === 'limit'
              ? 'Límite del modelo. Resultado: no disponible.'
              : message.outcome === 'uncertain'
                ? 'El resultado quedó incierto. Resultado: no disponible.'
                : 'Resultado: no disponible.';
      const file = visible && utf8Bytes(visible) > TELEGRAM_FILE_UTF8
        ? { filename: `${next.id}.txt`, body: visible }
        : undefined;
      const shown = file ? [partialLabel, 'Resultado en archivo UTF-8.'].filter((line): line is string => Boolean(line)).join('\n') : detail;
      this.notify(this.notice(turnTitle(message.outcome, transferOk), next, shown), undefined, file);
    }
  }

  private ownsSession(peer: Peer, state: PeerState): boolean {
    if (!state.sessionId) {
      return false;
    }
    const current = this.owners.get(state.sessionId);
    return current?.peer === peer && current.epoch === state.epoch;
  }

  private applyHeartbeat(sessionId: string, message: Extract<ClientEvent, { type: 'heartbeat' }>): void {
    const session = this.store.getSession(sessionId);
    if (!session || isTerminal(session.state)) {
      return;
    }
    const uncertainOutstanding = this.uncertainOutstanding(session.id);
    const effect = heartbeatRecovery(session, message, uncertainOutstanding);
    const result = effect === null ? 'insufficient' : effect.type === 'evidence' ? effect.state.toLowerCase() : effect.type;
    this.noteRecovery(session, result, uncertainOutstanding);
    if (!effect) {
      if (message.ipcConnected && message.receiverAlive && message.processAlive) {
        this.store.saveSession({ ...session, lastActivityAt: Date.now() });
      }
      return;
    }
    const applied = applySessionEvent(session, effect, Date.now());
    this.store.saveSession(applied.session);
    this.observeAvailability(session, applied.session);
    if (effect.type === 'evidence' && effect.state === 'IDLE' && !uncertainOutstanding) {
      this.releaseGate(session.id);
    }
    if (!applied.changed) {
      return;
    }
    if (applied.session.state === 'DISCONNECTED') {
      this.notify(this.notice('Sesión desconectada', applied.session, DISCONNECT_DETAIL));
      return;
    }
    if (effect.type === 'signal_lost') {
      this.notify(this.notice('Control no disponible', applied.session, RECEIVER_DETAIL));
    }
  }

  private uncertainOutstanding(sessionId: string): boolean {
    return this.store.listInstructions().some((item) => item.sessionId === sessionId && item.state === 'uncertain');
  }

  private noteRecovery(session: SessionRecord, result: string, uncertainOutstanding: boolean): void {
    if (result === 'insufficient' && session.state !== 'UNKNOWN') {
      return;
    }
    const signature = `${session.state}:${result}:${uncertainOutstanding}`;
    if (this.recoveryNotes.get(session.id) === signature) {
      return;
    }
    this.recoveryNotes.set(session.id, signature);
    this.logger.info(formatLogEvent('recovery', {
      session: session.id,
      from: session.state,
      result,
      uncertain: uncertainOutstanding,
    }));
  }

  private observeAvailability(before: SessionRecord, after: SessionRecord): void {
    if (before.state === after.state) {
      return;
    }
    this.logger.info(formatLogEvent('availability', {
      session: before.id,
      from: before.state,
      to: after.state,
    }));
    this.hub.feed(after.id, { type: 'status', state: after.state, model: after.model });
    if (isTerminal(after.state)) {
      this.recoveryNotes.delete(before.id);
    }
  }

  private releaseGate(sessionId: string): void {
    this.releaseSession(sessionId);
  }

  private notice(title: string, session: SessionRecord, detail: string | null): string {
    return formatNotice({
      title,
      project: session.project,
      state: session.state,
      durationMs: session.turnDurationMs,
      ...(detail ? { detail } : {}),
    });
  }

  private acceptShared(work: Promise<void>): void {
    void work.catch((error: unknown) => {
      this.logger.error(formatLogEvent('shared_failed', {
        reason: error instanceof Error ? error.message : 'shared_failed',
      }));
    });
  }

  private async handleWatcher(peer: Peer, state: PeerState, message: ClientEvent): Promise<void> {
    if (message.type === 'lookup') {
      const sessions = this.store.listSessions();
      peer.send({
        type: 'lookup_result',
        sessions,
        instructions: this.store.listInstructions().map((item) => ({
          id: item.id,
          sessionId: item.sessionId,
          state: item.state,
        })),
        liveSessionIds: this.hub.liveIds(),
        historySessionIds: sessions.filter((item) => this.store.listEvents(item.id).length > 0).map((item) => item.id),
      });
      return;
    }
    if (message.type === 'attach') {
      const session = this.store.getSession(message.sessionId);
      if (!session) {
        peer.send({ type: 'rejected', message: `No existe la sesión ${message.sessionId}. Relay no inicia un agente.` });
        return;
      }
      if (state.watching) {
        this.hub.unwatch(state.watching.sessionId, state.watching.send);
      }
      const send = (value: unknown): void => {
        peer.send(value);
      };
      this.hub.watch(message.sessionId, send);
      state.watching = { sessionId: message.sessionId, send };
      peer.send({
        type: 'snapshot',
        sessionId: session.id,
        project: session.project,
        state: session.state,
        model: session.model,
        events: this.store.listEvents(session.id).filter((event) => event.visibility === 'user'),
      });
      return;
    }
    if (message.type === 'submit' || message.type === 'submit_cancel') {
      if (!this.shared) {
        peer.send({ type: 'submit_result', disposition: 'rejected', reason: 'unavailable' });
        return;
      }
      const result = await this.shared.enqueue({
        text: message.type === 'submit' ? message.text : '',
        sessionId: message.sessionId,
        kind: message.type === 'submit' ? 'prompt' : 'cancel',
      });
      for (const item of result.outgoing) {
        if (item.kind === 'message') {
          this.notify(item.text, item.buttons);
        }
      }
      if (result.delivery?.disposition === 'accepted' && message.type === 'submit') {
        const events = this.store.listEvents(message.sessionId);
        const latest = events[events.length - 1];
        if (latest && latest.visibility === 'user') {
          this.hub.feed(message.sessionId, { type: 'feed', event: latest });
        }
      }
      const session = this.store.getSession(message.sessionId);
      if (session) {
        this.hub.feed(message.sessionId, { type: 'status', state: session.state, model: session.model });
      }
      peer.send({
        type: 'submit_result',
        disposition: result.delivery?.disposition ?? 'rejected',
        ...(result.delivery?.reason ? { reason: result.delivery.reason } : {}),
      });
      return;
    }
    if (message.type === 'model_query') {
      const options = this.store.configOptions(message.sessionId);
      const plan = planModelChange(message.value, options);
      const tell = (body: string): void => {
        peer.send({ type: 'feed', event: { origin: 'system', visibility: 'user', body } });
      };
      if (plan.action === 'show') {
        tell(plan.lines.join('\n'));
        return;
      }
      if (plan.action === 'unavailable') {
        tell('Modelos: no disponibles. El agente no anunció opciones estructuradas.');
        return;
      }
      if (plan.action === 'reject') {
        tell(plan.message);
        return;
      }
      if (!this.hub.has(message.sessionId) || this.shared?.gateHeld(message.sessionId)) {
        tell('No se cambia el modelo mientras hay una instrucción activa.');
        return;
      }
      const instructionId = createId('i');
      const delivered = await this.hub.request(message.sessionId, instructionId, {
        type: 'model_set',
        instructionId,
        value: plan.value,
      });
      tell(delivered.disposition === 'accepted' ? `Modelo solicitado: ${plan.value}` : 'El agente no confirmó el cambio de modelo.');
      return;
    }
    if (message.type === 'shutdown_session') {
      const sent = this.hub.send(message.sessionId, { type: 'shutdown_session' });
      peer.send({ type: 'status', state: sent ? 'STOPPED' : 'DISCONNECTED' });
    }
  }
}

function partialLabelFor(outcome: TurnOutcome): string | null {
  switch (outcome) {
    case 'cancelled':
      return 'Resultado parcial. La cancelación fue confirmada por el agente.';
    case 'cancel_requested':
      return 'Resultado parcial. La interrupción se solicitó y el agente no confirmó la cancelación.';
    case 'limit':
      return 'Resultado parcial por límite del modelo.';
    case 'uncertain':
      return 'Resultado parcial. La entrega quedó incierta.';
    default:
      return null;
  }
}

function previewResult(text: string): string {
  const bound = boundUnits(redact(text), 3_500);
  return bound.complete ? bound.text : `${bound.text}\nVista previa. El resultado completo está en la sesión.`;
}

function turnTitle(outcome: TurnOutcome, transferOk: boolean): string {
  if (!transferOk) {
    return 'Entrega incompleta';
  }
  switch (outcome) {
    case 'failed':
      return 'Error de turno';
    case 'cancelled':
      return 'Cancelación confirmada';
    case 'cancel_requested':
      return 'Interrupción solicitada';
    case 'limit':
      return 'Límite del modelo';
    case 'uncertain':
      return 'Resultado incierto';
    default:
      return 'Turno finalizado';
  }
}
