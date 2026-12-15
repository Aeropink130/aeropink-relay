import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { ConnectionHub } from '../src/coordinator/hub.js';
import { createFrameParser, encodeMessage } from '../src/coordinator/frame.js';
import { processAlive, releaseLock, tryAcquireLock } from '../src/coordinator/lock.js';
import { parseClientEvent } from '../src/coordinator/protocol.js';
import { CoordinatorService, type Peer } from '../src/coordinator/service.js';
import { Store } from '../src/storage/store.js';
import { SessionGate } from '../src/sessions/gate.js';

describe('single coordinator lock', () => {
  it('does not steal a live lock and replaces a dead one', () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'relay-lock-'));
    const file = path.join(dir, 'coordinator.lock');
    expect(tryAcquireLock(file, 10, { alive: () => true })).toBe(true);
    expect(tryAcquireLock(file, 11, { alive: () => true })).toBe(false);
    releaseLock(file, 11);
    expect(tryAcquireLock(file, 12, { alive: (pid) => pid === 10 })).toBe(false);
    releaseLock(file, 10);
    expect(tryAcquireLock(file, 12, { alive: () => false })).toBe(true);
    expect(processAlive(-1)).toBe(false);
    rmSync(dir, { recursive: true, force: true });
  });
});

describe('delivery hub', () => {
  it('does not settle twice and marks a disconnect as uncertain', async () => {
    const hub = new ConnectionHub(20);
    const sent: unknown[] = [];
    hub.attach('s000000000001', (message) => sent.push(message));
    const first = hub.request('s000000000001', 'i1', { type: 'prompt' });
    const late = hub.ack('s000000000001', 'i1', { disposition: 'accepted' });
    await expect(first).resolves.toMatchObject({ disposition: 'accepted' });
    expect(hub.ack('s000000000001', 'i1', { disposition: 'accepted' })).toBe(false);
    expect(late).toBe(true);
    const pending = hub.request('s000000000001', 'i2', { type: 'prompt' });
    hub.detach('s000000000001');
    await expect(pending).resolves.toMatchObject({ disposition: 'uncertain', reason: 'disconnected' });
    await expect(hub.request('missing', 'i3', {})).resolves.toMatchObject({ disposition: 'rejected' });
    hub.attach('s000000000001', () => {
      throw new Error('write');
    });
    await expect(hub.request('s000000000001', 'i4', {})).resolves.toMatchObject({ disposition: 'uncertain', reason: 'write_failed' });
    hub.attach('s000000000001', () => undefined);
    const timed = hub.request('s000000000001', 'i5', { type: 'prompt' });
    await expect(timed).resolves.toMatchObject({ disposition: 'uncertain', reason: 'timeout' });
    expect(sent).toHaveLength(2);
  });
});

describe('local protocol', () => {
  it('rejects malformed messages and accepts a session registration', () => {
    expect(parseClientEvent(null)).toBeNull();
    expect(parseClientEvent({ type: 'auth', secret: '' })).toBeNull();
    expect(parseClientEvent({ type: 'register', session: { id: 's000000000001', mode: 'shell', project: 'relay', cwd: 'C:\\work', pid: 1, remoteEnabled: true } })).toBeNull();
    expect(parseClientEvent({ type: 'prompt', command: 'powershell' })).toBeNull();
    expect(parseClientEvent({
      type: 'register',
      session: { id: 's000000000001', mode: 'acp', project: 'relay', cwd: 'C:\\work', pid: 15, remoteEnabled: true },
    })).toMatchObject({ type: 'register' });
    expect(parseClientEvent({ type: 'shutdown' })).toEqual({ type: 'shutdown' });
    expect(parseClientEvent({ type: 'ack', sessionId: 's000000000001', instructionId: 'i1', disposition: 'uncertain', reason: 'timeout' })).toMatchObject({ disposition: 'uncertain', sessionId: 's000000000001' });
    expect(parseClientEvent({ type: 'ack', instructionId: 'i1', disposition: 'uncertain' })).toBeNull();
    expect(parseClientEvent({ type: 'event', sessionId: 's000000000001', event: { type: 'process_exit', code: 0, requestedStop: false } })).toMatchObject({ type: 'event' });
    expect(parseClientEvent({ type: 'event', sessionId: 's000000000001', event: { type: 'process_exit', code: 'no', requestedStop: false } })).toBeNull();
    expect(parseClientEvent({ type: 'heartbeat', sessionId: 'nope', state: 'IDLE', promptOpen: false })).toBeNull();
  });

  it('frames split JSON and reports invalid frames', () => {
    const messages: unknown[] = [];
    let invalid = 0;
    const push = createFrameParser((value) => messages.push(value), () => {
      invalid += 1;
    });
    push(encodeMessage({ type: 'auth', secret: 'a' }).slice(0, 4));
    push(encodeMessage({ type: 'auth', secret: 'a' }).slice(4));
    push('not-json\n');
    expect(messages).toEqual([{ type: 'auth', secret: 'a' }]);
    expect(invalid).toBe(1);
  });
});

describe('coordinator service', () => {
  it('rejects a bad secret and records one session', () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'relay-service-'));
    const store = Store.open(path.join(dir, 'relay.sqlite'));
    const gate = new SessionGate();
    const notices: string[] = [];
    let shutdown = false;
    const service = new CoordinatorService(store, 'secret', (text) => notices.push(text), () => {
      shutdown = true;
    }, (id) => gate.releaseAll(id));
    const sent: unknown[] = [];
    const peer: Peer = {
      send(message) {
        sent.push(message);
      },
      close() {
        sent.push('closed');
      },
    };
    service.addPeer(peer);
    service.onMessage(peer, { type: 'auth', secret: 'wrong' });
    expect(sent).toContainEqual({ type: 'unauthorized' });
    const good: Peer = {
      send(message) {
        sent.push(message);
      },
      close() {
        return undefined;
      },
    };
    service.addPeer(good);
    service.onMessage(good, { type: 'auth', secret: 'secret' });
    service.onMessage(good, {
      type: 'register',
      session: { id: 's000000000001', mode: 'acp', project: 'relay', cwd: 'C:\\work\\relay', pid: 4, remoteEnabled: true },
    });
    expect(store.getSession('s000000000001')?.state).toBe('STARTING');
    service.onMessage(good, { type: 'event', sessionId: 's000000000001', event: { type: 'ready' } });
    expect(store.getSession('s000000000001')?.state).toBe('IDLE');
    const inbox = JSON.stringify({ hook: { event: 'session_start', sessionId: 'g1', cwd: 'C:\\work\\relay' } });
    writeFileSync(path.join(dir, 'hook.json'), inbox);
    service.applyInbox(inbox, 10);
    service.applyInbox(inbox, 10);
    expect(notices.filter((notice) => notice.includes('Sesión iniciada'))).toHaveLength(1);
    service.onMessage(good, { type: 'shutdown' });
    expect(shutdown).toBe(true);
    service.onClose(good);
    expect(store.getSession('s000000000001')?.state).toBe('DISCONNECTED');
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });
});
