import { mkdtempSync, rmSync } from 'node:fs';
import net from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ConnectionHub } from '../src/coordinator/hub.js';
import { parseClientEvent } from '../src/coordinator/protocol.js';
import { CoordinatorService, type Peer } from '../src/coordinator/service.js';
import { SESSION_STATES } from '../src/core/states.js';
import { encodeMessage } from '../src/coordinator/frame.js';
import { formatLogEvent } from '../src/security/logger.js';
import { agentLossAction, buildHeartbeat, classifyAvailability, type HeartbeatReport, type RuntimeAvailability } from '../src/sessions/availability.js';
import { heartbeatRecovery } from '../src/sessions/recover.js';
import { SessionGate } from '../src/sessions/gate.js';
import { Store } from '../src/storage/store.js';
import { handleTelegramUpdate } from '../src/telegram/dispatch.js';
import { asControlSocket, ControlChannel, ControlWaitError, readControls, type ControlSocket } from '../src/runtime/control.js';
import { messageUpdate, openTestContext, session } from './helpers.js';

const HOUR = 60 * 60 * 1000;
const SESSION_A = 's000000000001';
const SESSION_B = 's000000000002';

afterEach(() => {
  vi.useRealTimers();
});

class FakeSocket implements ControlSocket {
  destroyed = false;
  readonly written: string[] = [];
  private dataListener: ((chunk: string) => void) | null = null;
  private closeListener: (() => void) | null = null;
  private errorListener: ((error: Error) => void) | null = null;

  setEncoding(): void {
    return undefined;
  }

  on(event: 'data', listener: (chunk: string) => void): void;
  on(event: 'close', listener: () => void): void;
  on(event: 'error', listener: (error: Error) => void): void;
  on(event: 'data' | 'close' | 'error', listener: (...args: never[]) => void): void {
    if (event === 'data') {
      this.dataListener = listener as (chunk: string) => void;
    } else if (event === 'close') {
      this.closeListener = listener as () => void;
    } else {
      this.errorListener = listener as (error: Error) => void;
    }
  }

  write(data: string): boolean {
    if (this.destroyed) {
      throw new Error('write_failed');
    }
    this.written.push(data);
    return true;
  }

  destroy(): void {
    if (this.destroyed) {
      return;
    }
    this.destroyed = true;
    this.closeListener?.();
  }

  push(chunk: string): void {
    this.dataListener?.(chunk);
  }

  fail(error: Error): void {
    this.errorListener?.(error);
  }
}

function abortDuringListen(): AbortSignal {
  let aborted = false;
  return {
    get aborted() {
      return aborted;
    },
    addEventListener(_type: string, listener: () => void) {
      aborted = true;
      listener();
    },
    removeEventListener() {
      return undefined;
    },
  } as unknown as AbortSignal;
}

async function flush(): Promise<void> {
  for (let step = 0; step < 8; step += 1) {
    await Promise.resolve();
  }
}

function healthy(overrides: Partial<RuntimeAvailability> = {}): RuntimeAvailability {
  return {
    processAlive: true,
    ipcConnected: true,
    receiverAlive: true,
    agentTransportOpen: true,
    promptOpen: false,
    localState: 'IDLE',
    uncertainDelivery: false,
    ...overrides,
  };
}

function beat(overrides: Partial<HeartbeatReport> = {}): HeartbeatReport {
  return {
    state: 'IDLE',
    promptOpen: false,
    processAlive: true,
    ipcConnected: true,
    receiverAlive: true,
    agentTransportOpen: true,
    localState: 'IDLE',
    uncertainDelivery: false,
    ...overrides,
  };
}

function wireHeartbeat(sessionId: string, overrides: Record<string, unknown> = {}): unknown {
  return {
    type: 'heartbeat',
    sessionId,
    state: 'IDLE',
    promptOpen: false,
    processAlive: true,
    ipcConnected: true,
    receiverAlive: true,
    agentTransportOpen: true,
    localState: 'IDLE',
    uncertainDelivery: false,
    ...overrides,
  };
}

describe('ipc receiver', () => {
  it('accepts an instruction after more than one hour without messages', async () => {
    await expectInstructionAfter(HOUR + 1000);
  });

  it('accepts an instruction after 24 simulated hours', async () => {
    await expectInstructionAfter(24 * HOUR);
  });

  it('accepts an instruction after 72 simulated hours', async () => {
    await expectInstructionAfter(72 * HOUR);
  });

  it('keeps heartbeats from advertising IDLE after the receiver stops', async () => {
    vi.useFakeTimers();
    const socket = new FakeSocket();
    const channel = new ControlChannel(socket);
    const seen: unknown[] = [];
    let receiverAlive = true;
    const beats: string[] = [];
    const stop = new AbortController();
    const reading = readControls(channel, (message) => {
      seen.push(message);
    }, stop.signal).then((result) => {
      receiverAlive = false;
      return result;
    });
    const timer = setInterval(() => {
      beats.push(buildHeartbeat(SESSION_A, healthy({ receiverAlive })).state);
    }, 5000);
    await vi.advanceTimersByTimeAsync(HOUR + 5000);
    expect(beats.length).toBeGreaterThan(0);
    expect(beats.every((state) => state === 'IDLE')).toBe(true);
    socket.push(encodeMessage({ type: 'prompt', instructionId: 'i1' }));
    await flush();
    expect(seen).toEqual([{ type: 'prompt', instructionId: 'i1' }]);
    stop.abort();
    await reading;
    await vi.advanceTimersByTimeAsync(5000);
    expect(beats.at(-1)).toBe('UNAVAILABLE');
    clearInterval(timer);
  });

  it('settles a wait when the ipc channel closes and does not leave a timer', async () => {
    vi.useFakeTimers();
    const socket = new FakeSocket();
    const channel = new ControlChannel(socket);
    const before = vi.getTimerCount();
    const stop = new AbortController();
    const done = readControls(channel, () => undefined, stop.signal);
    const handshake = channel.next(60_000);
    const handshakeSettled = expect(handshake).rejects.toMatchObject({ kind: 'closed', name: 'ControlWaitError' });
    expect(vi.getTimerCount()).toBe(before + 1);
    socket.destroy();
    await expect(done).resolves.toEqual({ status: 'closed' });
    await handshakeSettled;
    expect(channel.isOpen()).toBe(false);
    channel.send({ type: 'prompt' });
    expect(socket.written).toEqual([]);
    channel.close();
    expect(vi.getTimerCount()).toBe(before);
  });

  it('distinguishes a handshake timeout from a channel error', async () => {
    vi.useFakeTimers();
    const socket = new FakeSocket();
    const channel = new ControlChannel(socket);
    const timed = channel.next(1000);
    const timedSettled = expect(timed).rejects.toMatchObject({ name: 'ControlWaitError', kind: 'timeout' });
    await vi.advanceTimersByTimeAsync(1000);
    await timedSettled;
    expect(channel.isOpen()).toBe(true);
    socket.push(encodeMessage({ type: 'ready' }));
    const stop = new AbortController();
    await expect(channel.receive(stop.signal)).resolves.toEqual({ status: 'message', message: { type: 'ready' } });
    const failing = new FakeSocket();
    const failed = new ControlChannel(failing);
    const waiting = failed.receive(new AbortController().signal);
    failing.fail(new Error('reset'));
    await expect(waiting).resolves.toEqual({ status: 'error', message: 'reset' });
    await expect(failed.next(1000)).rejects.toMatchObject({ kind: 'error' });
  });

  it('ends a clean stop without a pending wait', async () => {
    vi.useFakeTimers();
    const socket = new FakeSocket();
    const channel = new ControlChannel(socket);
    const before = vi.getTimerCount();
    const stop = new AbortController();
    const done = readControls(channel, () => undefined, stop.signal);
    const handshake = channel.next(60_000);
    const handshakeSettled = expect(handshake).rejects.toBeInstanceOf(ControlWaitError);
    stop.abort();
    channel.close();
    const result = await done;
    await handshakeSettled;
    expect(result.status === 'cancelled' || result.status === 'closed').toBe(true);
    expect(vi.getTimerCount()).toBe(before);
    await expect(channel.receive(AbortSignal.abort())).resolves.toEqual({ status: 'cancelled' });
  });

  it('continues after a handler failure and keeps two sessions independent', async () => {
    const first = new FakeSocket();
    const second = new FakeSocket();
    const left = new ControlChannel(first);
    const right = new ControlChannel(second);
    let calls = 0;
    const leftSeen: unknown[] = [];
    const rightSeen: unknown[] = [];
    const stopLeft = new AbortController();
    const stopRight = new AbortController();
    const doneLeft = readControls(left, (message) => {
      calls += 1;
      if (calls === 1) {
        throw new Error('bad handler');
      }
      leftSeen.push(message);
    }, stopLeft.signal);
    const doneRight = readControls(right, (message) => {
      rightSeen.push(message);
    }, stopRight.signal);
    first.push(encodeMessage({ type: 'prompt', instructionId: 'bad' }));
    first.push(encodeMessage({ type: 'prompt', instructionId: 'left' }));
    second.push(encodeMessage({ type: 'prompt', instructionId: 'right' }));
    await flush();
    expect(calls).toBe(2);
    expect(leftSeen).toEqual([{ type: 'prompt', instructionId: 'left' }]);
    expect(rightSeen).toEqual([{ type: 'prompt', instructionId: 'right' }]);
    first.push('not-json\n');
    await expect(doneLeft).resolves.toMatchObject({ status: 'error', message: 'invalid_frame' });
    stopRight.abort();
    await expect(doneRight).resolves.toEqual({ status: 'cancelled' });
  });

  it('sends while the channel is open and settles a queued or closed handshake', async () => {
    const raw = new net.Socket();
    expect(asControlSocket(raw)).toBe(raw);
    raw.destroy();

    const socket = new FakeSocket();
    const channel = new ControlChannel(socket);
    channel.send({ type: 'prompt', instructionId: 'out' });
    expect(socket.written.join('')).toContain('out');
    socket.push(encodeMessage({ type: 'ready' }));
    await expect(channel.next(1000)).resolves.toEqual({ type: 'ready' });
    const waiting = channel.next(5000);
    socket.push(encodeMessage({ type: 'registered' }));
    await expect(waiting).resolves.toEqual({ type: 'registered' });
    channel.close();
    await expect(channel.receive(new AbortController().signal)).resolves.toEqual({ status: 'closed' });
    await expect(readControls(channel, () => {
      throw new Error('must not run');
    }, AbortSignal.abort())).resolves.toEqual({ status: 'cancelled' });

    const failing = new FakeSocket();
    const failed = new ControlChannel(failing);
    const blank = failed.receive(new AbortController().signal);
    failing.fail(new Error(''));
    await expect(blank).resolves.toEqual({ status: 'error', message: 'error' });
    const racing = new ControlChannel(new FakeSocket());
    await expect(racing.receive(abortDuringListen())).resolves.toEqual({ status: 'cancelled' });
  });
});

describe('availability', () => {
  it('does not announce IDLE without receiver, ipc, transport, or a safe state', () => {
    expect(classifyAvailability(healthy())).toBe('IDLE');
    expect(classifyAvailability(healthy({ promptOpen: true }))).toBe('RUNNING');
    expect(classifyAvailability(healthy({ localState: 'RUNNING' }))).toBe('RUNNING');
    for (const flag of ['processAlive', 'ipcConnected', 'receiverAlive', 'agentTransportOpen'] as const) {
      expect(classifyAvailability(healthy({ [flag]: false }))).toBe('UNAVAILABLE');
    }
    expect(classifyAvailability(healthy({ uncertainDelivery: true }))).toBe('UNAVAILABLE');
    for (const localState of SESSION_STATES) {
      if (localState === 'IDLE' || localState === 'RUNNING') {
        continue;
      }
      expect(classifyAvailability(healthy({ localState }))).toBe('UNAVAILABLE');
    }
    const hidden = buildHeartbeat(SESSION_A, healthy({ receiverAlive: false, localState: 'IDLE' }));
    expect(hidden.state).toBe('UNAVAILABLE');
    expect(parseClientEvent(hidden)).toMatchObject({ state: 'UNAVAILABLE', receiverAlive: false });
    const open = buildHeartbeat(SESSION_A, healthy());
    expect(parseClientEvent(open)).toMatchObject({ state: 'IDLE', receiverAlive: true });
    expect(agentLossAction({ transportClosed: true, childExited: false, alreadyNotified: false })).toBe('disconnect');
    expect(agentLossAction({ transportClosed: true, childExited: true, alreadyNotified: false })).toBe('ignore');
    expect(agentLossAction({ transportClosed: true, childExited: false, alreadyNotified: true })).toBe('ignore');
    expect(agentLossAction({ transportClosed: false, childExited: false, alreadyNotified: false })).toBe('ignore');
  });

  it('refuses an ordinary heartbeat and recovers UNKNOWN only with evidence', () => {
    const current = session({ state: 'UNKNOWN', connected: true });
    expect(heartbeatRecovery(current, beat({ receiverAlive: false, state: 'IDLE' }))).toBeNull();
    expect(heartbeatRecovery(current, beat({ state: 'UNAVAILABLE', localState: 'UNKNOWN' }))).toBeNull();
    expect(heartbeatRecovery(current, beat(), true)).toBeNull();
    expect(heartbeatRecovery(current, beat())).toMatchObject({ type: 'evidence', state: 'IDLE' });
    expect(heartbeatRecovery(current, beat({ state: 'RUNNING', promptOpen: true, localState: 'RUNNING' }))).toMatchObject({ state: 'RUNNING' });
    expect(heartbeatRecovery(current, beat({ state: 'RUNNING', promptOpen: false, localState: 'RUNNING' }))).toBeNull();
    expect(heartbeatRecovery(session({ state: 'IDLE' }), beat({ receiverAlive: false }))).toMatchObject({ type: 'signal_lost' });
    expect(heartbeatRecovery(session({ state: 'IDLE' }), beat({ agentTransportOpen: false, processAlive: true }))).toMatchObject({ type: 'disconnected' });
    expect(heartbeatRecovery(session({ state: 'IDLE' }), beat({ localState: 'DISCONNECTED', agentTransportOpen: true }))).toMatchObject({ type: 'disconnected' });
    expect(heartbeatRecovery(session({ state: 'IDLE' }), beat({ ipcConnected: false }))).toMatchObject({ type: 'disconnected' });
    expect(heartbeatRecovery(session({ state: 'RUNNING' }), beat({ localState: 'FAILED', state: 'UNAVAILABLE' }))).toMatchObject({ type: 'turn_failed' });
    expect(heartbeatRecovery(session({ state: 'IDLE' }), beat({ uncertainDelivery: true, state: 'UNAVAILABLE' }))).toMatchObject({ type: 'signal_lost' });
    expect(heartbeatRecovery(session({ state: 'RUNNING' }), beat({ uncertainDelivery: true, state: 'UNAVAILABLE', localState: 'RUNNING' }))).toBeNull();
    expect(heartbeatRecovery(session({ state: 'STARTING' }), beat({ state: 'UNAVAILABLE', localState: 'STARTING' }))).toBeNull();
    expect(heartbeatRecovery(session({ state: 'WAITING_PERMISSION' }), beat({ state: 'UNAVAILABLE', localState: 'WAITING_PERMISSION' }))).toBeNull();
    expect(heartbeatRecovery(session({ state: 'RUNNING' }), beat({ state: 'UNAVAILABLE', localState: 'RUNNING', promptOpen: true }))).toBeNull();
    expect(heartbeatRecovery(session({ state: 'IDLE' }), beat({ state: 'UNAVAILABLE' }))).toMatchObject({ type: 'signal_lost' });
    expect(heartbeatRecovery(session({ state: 'DISCONNECTED', connected: false }), beat({ state: 'IDLE' }))).toBeNull();
    expect(heartbeatRecovery(session({ state: 'IDLE' }), beat())).toBeNull();
  });
});

describe('delivery confirmation', () => {
  it('keeps a lost, late, or foreign ack from accepting or resending', async () => {
    vi.useFakeTimers();
    const notices: string[] = [];
    const hub = new ConnectionHub(10_000, (notice) => {
      notices.push(formatLogEvent(notice.event, {
        session: notice.sessionId,
        instruction: notice.instructionId,
        reason: notice.reason ?? null,
        prompt: 'NO_LOG_PROMPT',
      }));
    });
    const sentA: unknown[] = [];
    const sentB: unknown[] = [];
    hub.attach(SESSION_A, (message) => sentA.push(message));
    hub.attach(SESSION_B, (message) => sentB.push(message));
    const lost = hub.request(SESSION_A, 'i00000000000a', { type: 'prompt', text: 'NO_LOG_PROMPT' });
    const duplicate = hub.request(SESSION_A, 'i00000000000a', { type: 'prompt', text: 'again' });
    await expect(duplicate).resolves.toMatchObject({ disposition: 'uncertain', reason: 'in_flight' });
    expect(hub.ack(SESSION_B, 'i00000000000a', { disposition: 'accepted' })).toBe(false);
    expect(sentA).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(10_000);
    await expect(lost).resolves.toMatchObject({ disposition: 'uncertain', reason: 'timeout' });
    expect(hub.ack(SESSION_A, 'i00000000000a', { disposition: 'accepted' })).toBe(false);
    expect(sentA).toHaveLength(1);
    expect(notices.join('\n')).toContain('event=delivery_timeout');
    expect(notices.join('\n')).toContain('instruction=i00000000000a');
    expect(notices.join('\n')).not.toContain('NO_LOG_PROMPT');
  });

  it('does not treat a confirmed long task as an uncertain delivery and still serves the other session', async () => {
    vi.useFakeTimers();
    const hub = new ConnectionHub(10_000, () => {
      throw new Error('observer failed');
    });
    const sentA: unknown[] = [];
    const sentB: unknown[] = [];
    hub.attach(SESSION_A, (message) => sentA.push(message));
    hub.attach(SESSION_B, (message) => sentB.push(message));
    const running = hub.request(SESSION_A, 'i00000000000a', { type: 'prompt', text: 'largo' });
    expect(hub.ack(SESSION_A, 'i00000000000a', { disposition: 'accepted' })).toBe(true);
    await expect(running).resolves.toEqual({ disposition: 'accepted' });
    const other = hub.request(SESSION_B, 'i00000000000b', { type: 'prompt', text: 'otra' });
    expect(hub.ack(SESSION_B, 'i00000000000b', { disposition: 'accepted' })).toBe(true);
    await expect(other).resolves.toEqual({ disposition: 'accepted' });
    await vi.advanceTimersByTimeAsync(10 * 60 * 1000);
    expect(sentA).toHaveLength(1);
    expect(sentB).toHaveLength(1);
    await expect(hub.request('missing', 'i00000000000c', {})).resolves.toMatchObject({ disposition: 'rejected', reason: 'disconnected' });
  });

  it('keeps the first confirmation when the write throws afterwards', async () => {
    const notices: string[] = [];
    const hub = new ConnectionHub(10_000, (notice) => {
      notices.push(formatLogEvent(notice.event, {
        session: notice.sessionId,
        instruction: notice.instructionId,
        reason: notice.reason ?? null,
      }));
    });
    hub.attach(SESSION_A, () => {
      expect(hub.ack(SESSION_A, 'i00000000000a', { disposition: 'accepted' })).toBe(true);
      throw new Error('after ack');
    });
    await expect(hub.request(SESSION_A, 'i00000000000a', { type: 'prompt' })).resolves.toEqual({ disposition: 'accepted' });
    hub.attach(SESSION_B, () => undefined);
    const rejected = hub.request(SESSION_B, 'i00000000000b', { type: 'prompt' });
    expect(hub.ack(SESSION_B, 'i00000000000b', { disposition: 'rejected' })).toBe(true);
    await expect(rejected).resolves.toEqual({ disposition: 'rejected' });
    expect(notices.join('\n')).toContain('event=delivery_rejected');
    expect(notices.join('\n')).not.toContain('reason=');
  });
});

describe('coordinator recovery', () => {
  it('does not let a heartbeat hide DISCONNECTED or an uncertain instruction', () => {
    const harness = openCoordinator();
    const sent: unknown[] = [];
    const peer = recordingPeer(sent);
    authorize(harness.service, peer);
    register(harness.service, peer, SESSION_A);
    harness.service.onMessage(peer, { type: 'event', sessionId: SESSION_A, event: { type: 'ready' } });
    harness.store.saveSession({ ...harness.store.getSession(SESSION_A)!, state: 'DISCONNECTED', connected: false });
    harness.service.onMessage(peer, wireHeartbeat(SESSION_A, { state: 'IDLE', localState: 'IDLE' }));
    expect(harness.store.getSession(SESSION_A)).toMatchObject({ state: 'DISCONNECTED', connected: false });
    expect(harness.store.listSessions()).toHaveLength(1);

    harness.store.saveSession({ ...harness.store.getSession(SESSION_A)!, state: 'IDLE', connected: true });
    harness.service.onMessage(peer, wireHeartbeat(SESSION_A));
    harness.service.onMessage(peer, wireHeartbeat(SESSION_A));
    expect(harness.logs.filter((line) => line.includes('event=recovery'))).toHaveLength(0);
    expect(harness.logs.join('\n')).not.toContain('event=heartbeat');

    harness.service.onMessage(peer, wireHeartbeat(SESSION_A, { receiverAlive: false, state: 'UNAVAILABLE' }));
    expect(harness.store.getSession(SESSION_A)?.state).toBe('UNKNOWN');
    harness.service.onMessage(peer, wireHeartbeat(SESSION_A, { state: 'IDLE', receiverAlive: false }));
    expect(harness.store.getSession(SESSION_A)?.state).toBe('UNKNOWN');
    expect(harness.notices.filter((notice) => notice.includes('receptor'))).toHaveLength(1);

    harness.store.saveInstruction({
      id: 'i00000000000a',
      sessionId: SESSION_A,
      updateId: 1,
      body: 'NO_LOG_PROMPT_BODY',
      state: 'uncertain',
      reason: 'timeout',
      createdAt: 1,
      updatedAt: 1,
    });
    harness.store.saveInstruction({
      id: 'i00000000000b',
      sessionId: SESSION_A,
      updateId: 2,
      body: 'hecho',
      state: 'completed',
      reason: 'finished',
      createdAt: 1,
      updatedAt: 1,
    });
    harness.service.onMessage(peer, wireHeartbeat(SESSION_A));
    expect(harness.store.getSession(SESSION_A)?.state).toBe('UNKNOWN');
    expect(harness.store.getInstruction('i00000000000a')?.state).toBe('uncertain');
    expect(harness.store.getInstruction('i00000000000b')?.state).toBe('completed');
    expect(harness.logs.join('\n')).not.toContain('NO_LOG_PROMPT_BODY');
    expect(harness.logs.join('\n')).not.toContain('ipc-secret-value');
    expect(harness.store.listSessions()).toHaveLength(1);
    harness.close();
  });

  it('recovers a reachable UNKNOWN session without rewriting instructions or opening another session', () => {
    const harness = openCoordinator();
    const peer = recordingPeer([]);
    authorize(harness.service, peer);
    register(harness.service, peer, SESSION_A);
    harness.service.onMessage(peer, { type: 'event', sessionId: SESSION_A, event: { type: 'ready' } });
    harness.gate.tryAcquire(SESSION_A, 'i00000000000c');
    harness.store.saveInstruction({
      id: 'i00000000000c',
      sessionId: SESSION_A,
      updateId: 3,
      body: 'ya terminada',
      state: 'completed',
      reason: 'finished',
      createdAt: 1,
      updatedAt: 1,
    });
    harness.store.saveSession({ ...harness.store.getSession(SESSION_A)!, state: 'UNKNOWN', connected: true });
    harness.service.onMessage(peer, wireHeartbeat(SESSION_A));
    expect(harness.store.getSession(SESSION_A)?.state).toBe('IDLE');
    expect(harness.store.getInstruction('i00000000000c')?.state).toBe('completed');
    expect(harness.store.listSessions()).toHaveLength(1);
    expect(harness.gate.isHeld(SESSION_A)).toBe(false);
    const recovery = harness.logs.filter((line) => line.includes('event=recovery'));
    expect(recovery).toHaveLength(1);
    harness.service.onMessage(peer, wireHeartbeat(SESSION_A));
    expect(harness.logs.filter((line) => line.includes('event=recovery'))).toHaveLength(1);
    harness.close();
  });

  it('reports an ACP transport loss while the process is still alive', () => {
    const harness = openCoordinator();
    const peer = recordingPeer([]);
    authorize(harness.service, peer);
    register(harness.service, peer, SESSION_A);
    harness.service.onMessage(peer, { type: 'event', sessionId: SESSION_A, event: { type: 'ready' } });
    harness.service.onMessage(peer, wireHeartbeat(SESSION_A, {
      state: 'UNAVAILABLE',
      processAlive: true,
      agentTransportOpen: false,
      localState: 'IDLE',
    }));
    expect(harness.store.getSession(SESSION_A)).toMatchObject({ state: 'DISCONNECTED', connected: false });
    expect(harness.store.listSessions()).toHaveLength(1);
    expect(harness.notices.join('\n')).toContain('intervención explícita');
    expect(harness.logs.join('\n')).toContain('event=availability');
    expect(harness.logs.join('\n')).toContain('to=DISCONNECTED');
    harness.service.onMessage(peer, wireHeartbeat(SESSION_A, { state: 'IDLE', agentTransportOpen: false }));
    expect(harness.notices.filter((notice) => notice.includes('intervención explícita'))).toHaveLength(1);
    harness.close();
  });

  it('matches acks to the original session and lets one long delivery leave the other free', async () => {
    const harness = openCoordinator(40);
    const sentA: unknown[] = [];
    const sentB: unknown[] = [];
    const peerA = recordingPeer(sentA);
    const peerB = recordingPeer(sentB);
    authorize(harness.service, peerA);
    authorize(harness.service, peerB);
    register(harness.service, peerA, SESSION_A);
    register(harness.service, peerB, SESSION_B);
    harness.service.onMessage(peerA, { type: 'event', sessionId: SESSION_A, event: { type: 'ready' } });
    harness.service.onMessage(peerB, { type: 'event', sessionId: SESSION_B, event: { type: 'ready' } });
    const running = harness.service.hub.request(SESSION_A, 'i00000000000a', { type: 'prompt', text: 'PROMPT_A_NO_LOG' });
    const other = harness.service.hub.request(SESSION_B, 'i00000000000b', { type: 'prompt', text: 'PROMPT_B_NO_LOG' });
    harness.service.onMessage(peerB, { type: 'ack', sessionId: SESSION_B, instructionId: 'i00000000000a', disposition: 'accepted' });
    harness.service.onMessage(peerA, { type: 'ack', sessionId: SESSION_A, instructionId: 'i00000000000b', disposition: 'accepted' });
    let runningSettled = false;
    void running.then(() => {
      runningSettled = true;
    });
    await flush();
    expect(runningSettled).toBe(false);
    harness.service.onMessage(peerA, { type: 'ack', sessionId: SESSION_A, instructionId: 'i00000000000a', disposition: 'accepted' });
    harness.service.onMessage(peerB, { type: 'ack', sessionId: SESSION_B, instructionId: 'i00000000000b', disposition: 'accepted' });
    await expect(running).resolves.toMatchObject({ disposition: 'accepted' });
    await expect(other).resolves.toMatchObject({ disposition: 'accepted' });
    await new Promise((resolve) => setTimeout(resolve, 80));
    expect(sentA.filter((message) => (message as { type?: string }).type === 'prompt')).toHaveLength(1);
    expect(sentB.filter((message) => (message as { type?: string }).type === 'prompt')).toHaveLength(1);
    const lost = harness.service.hub.request(SESSION_A, 'i00000000000d', { type: 'prompt', text: 'PROMPT_LOST_NO_LOG' });
    await expect(lost).resolves.toMatchObject({ disposition: 'uncertain', reason: 'timeout' });
    harness.service.onMessage(peerA, { type: 'ack', sessionId: SESSION_A, instructionId: 'i00000000000d', disposition: 'accepted' });
    expect(sentA.filter((message) => (message as { type?: string }).type === 'prompt')).toHaveLength(2);
    expect(harness.logs.join('\n')).toContain('event=ack_ignored');
    expect(harness.logs.join('\n')).toContain('event=delivery_timeout');
    expect(harness.logs.join('\n')).not.toContain('PROMPT_A_NO_LOG');
    expect(harness.logs.join('\n')).not.toContain('PROMPT_LOST_NO_LOG');
    harness.close();
  });
});

describe('remote dispatch', () => {
  it('does not resend an uncertain instruction', async () => {
    let calls = 0;
    const harness = openTestContext({
      submit: async () => {
        calls += 1;
        return { disposition: 'uncertain', reason: 'timeout' };
      },
      cancel: async () => ({ disposition: 'uncertain', reason: 'timeout' }),
    });
    harness.store.setBinding({ botId: '1', botUsername: 'relay_bot', userId: '42', chatId: '42' }, harness.clock.value);
    harness.store.saveSession(session());
    harness.store.setSelection(session().id);
    const result = await handleTelegramUpdate(harness.ctx, messageUpdate(1, 'haz la prueba'));
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(JSON.stringify(result)).toContain('no reenviará');
    expect(calls).toBe(1);
    expect(harness.store.listInstructions()[0]?.state).toBe('uncertain');
    expect(harness.store.getSession(session().id)?.state).toBe('UNKNOWN');
    harness.remove();
  });

  it('lets a long delivery in one session leave the other controllable', async () => {
    let release: (value: { disposition: 'accepted' }) => void = () => undefined;
    const calls: string[] = [];
    const harness = openTestContext({
      submit: (sessionId) => {
        calls.push(sessionId);
        if (sessionId === SESSION_A) {
          return new Promise((resolve) => {
            release = resolve;
          });
        }
        return Promise.resolve({ disposition: 'accepted' });
      },
      cancel: async () => ({ disposition: 'accepted' }),
    });
    harness.store.setBinding({ botId: '1', botUsername: 'relay_bot', userId: '42', chatId: '42' }, harness.clock.value);
    harness.store.saveSession(session({ id: SESSION_A }));
    harness.store.saveSession(session({ id: SESSION_B, project: 'other' }));
    harness.store.setSelection(SESSION_A);
    const first = handleTelegramUpdate(harness.ctx, messageUpdate(1, 'tarea larga'));
    await flush();
    harness.store.setSelection(SESSION_B);
    const second = await handleTelegramUpdate(harness.ctx, messageUpdate(2, 'controla la otra'));
    expect(JSON.stringify(second)).toContain('Instrucción aceptada');
    expect(calls).toEqual([SESSION_A, SESSION_B]);
    release({ disposition: 'accepted' });
    await first;
    harness.remove();
  });
});

async function expectInstructionAfter(ms: number): Promise<void> {
  vi.useFakeTimers();
  const socket = new FakeSocket();
  const channel = new ControlChannel(socket);
  const seen: unknown[] = [];
  const stop = new AbortController();
  const before = vi.getTimerCount();
  const done = readControls(channel, (message) => {
    seen.push(message);
  }, stop.signal);
  expect(vi.getTimerCount()).toBe(before);
  await vi.advanceTimersByTimeAsync(ms);
  expect(seen).toEqual([]);
  expect(vi.getTimerCount()).toBe(before);
  expect(channel.isOpen()).toBe(true);
  socket.push(encodeMessage({ type: 'prompt', instructionId: 'later' }));
  await flush();
  expect(seen).toEqual([{ type: 'prompt', instructionId: 'later' }]);
  stop.abort();
  await expect(done).resolves.toEqual({ status: 'cancelled' });
  vi.useRealTimers();
}

function openCoordinator(timeoutMs?: number): {
  service: CoordinatorService;
  store: Store;
  gate: SessionGate;
  notices: string[];
  logs: string[];
  close: () => void;
} {
  const dir = mkdtempSync(path.join(tmpdir(), 'relay-stable-'));
  const store = Store.open(path.join(dir, 'relay.sqlite'));
  const gate = new SessionGate();
  const notices: string[] = [];
  const logs: string[] = [];
  const logger = {
    info(message: string) {
      logs.push(`info ${message}`);
    },
    error(message: string) {
      logs.push(`error ${message}`);
    },
  };
  const hub = timeoutMs === undefined
    ? undefined
    : new ConnectionHub(timeoutMs, (notice) => {
      logs.push(formatLogEvent(notice.event, {
        session: notice.sessionId,
        instruction: notice.instructionId,
        reason: notice.reason ?? null,
      }));
    });
  const service = new CoordinatorService(
    store,
    'ipc-secret-value',
    (text) => notices.push(text),
    () => undefined,
    (id) => gate.releaseAll(id),
    logger,
    hub,
  );
  return {
    service,
    store,
    gate,
    notices,
    logs,
    close: () => {
      store.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

function recordingPeer(sent: unknown[]): Peer {
  return {
    send(message) {
      sent.push(message);
    },
    close() {
      return undefined;
    },
  };
}

function authorize(service: CoordinatorService, peer: Peer): void {
  service.addPeer(peer);
  service.onMessage(peer, { type: 'auth', secret: 'ipc-secret-value' });
}

function register(service: CoordinatorService, peer: Peer, id: string): void {
  service.onMessage(peer, {
    type: 'register',
    session: { id, mode: 'acp', project: 'relay', cwd: 'C:\\work\\relay', pid: 4, remoteEnabled: true },
  });
}
