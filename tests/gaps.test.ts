import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { describe, expect, it } from 'vitest';
import { JsonRpcPeer } from '../src/acp/jsonrpc.js';
import { createTurnText, stopReasonOf } from '../src/acp/result.js';
import { parseClientEvent } from '../src/coordinator/protocol.js';
import { processAlive, releaseLock, tryAcquireLock } from '../src/coordinator/lock.js';
import { normalizeHook, readStoredHook } from '../src/hooks/events.js';
import { installProjectHooks } from '../src/hooks/install.js';
import { powershellDpapiRunner } from '../src/security/dpapi.js';
import { restrictToCurrentUser } from '../src/security/acl.js';
import { matchSession } from '../src/sessions/hooks.js';
import { projectLabel, rememberResult } from '../src/sessions/lifecycle.js';
import { Store } from '../src/storage/store.js';
import { createTelegramClient } from '../src/telegram/api.js';
import { awaitDelivery, handleTelegramUpdate } from '../src/telegram/dispatch.js';
import { parseIncoming } from '../src/telegram/parse.js';
import { advanceOffset, pollTelegram } from '../src/telegram/poll.js';
import { aggregateUsage } from '../src/usage/aggregate.js';
import { parseUsagePayload } from '../src/usage/parse.js';
import { messageUpdate, openTestContext, session } from './helpers.js';
import type { UsageSample } from '../src/usage/types.js';

describe('remaining branches', () => {
  it('covers protocol variants and local lock failures', () => {
    const id = 's000000000001';
    expect(parseClientEvent({ type: 'register', session: { id, mode: 'acp', project: 'relay', cwd: 'C:\\work', pid: null, remoteEnabled: false } })).toMatchObject({ type: 'register' });
    expect(parseClientEvent({ type: 'register', session: { id: 'bad', mode: 'acp', project: 'relay', cwd: 'C:\\work', pid: 1, remoteEnabled: true } })).toBeNull();
    expect(parseClientEvent({ type: 'register', session: { id, mode: 'acp', project: 'relay', cwd: 'C:\\work', pid: 0, remoteEnabled: true } })).toBeNull();
    expect(parseClientEvent({
      type: 'heartbeat',
      sessionId: id,
      state: 'RUNNING',
      promptOpen: true,
      processAlive: true,
      ipcConnected: true,
      receiverAlive: true,
      agentTransportOpen: true,
      localState: 'RUNNING',
      uncertainDelivery: false,
    })).toMatchObject({ state: 'RUNNING', receiverAlive: true });
    expect(parseClientEvent({ type: 'heartbeat', sessionId: id, state: 'RUNNING', promptOpen: true })).toBeNull();
    expect(parseClientEvent({ type: 'event', sessionId: id, event: { type: 'evidence', state: 'FAILED' } })).toMatchObject({ type: 'event' });
    expect(parseClientEvent({ type: 'event', sessionId: id, event: { type: 'ready' } })).toMatchObject({ type: 'event' });
    expect(parseClientEvent({ type: 'event', sessionId: id, event: { type: 'nope' } })).toBeNull();
    expect(parseClientEvent({ type: 'turn', sessionId: id, instructionId: 'i1', outcome: 'failed', resultAvailable: false, resultText: null, model: null })).toMatchObject({ outcome: 'failed' });
    expect(parseClientEvent({ type: 'turn', sessionId: id, instructionId: 'i1', outcome: 'finished', resultAvailable: true, resultText: 'ok', model: 'grok' })).toMatchObject({ resultText: 'ok' });
    expect(parseClientEvent({ type: 'turn', sessionId: id, instructionId: 'i1', outcome: 'other', resultAvailable: true, resultText: 'ok' })).toBeNull();
    expect(parseClientEvent({ type: 'turn', sessionId: id, instructionId: 'i1', outcome: 'finished', resultAvailable: true, resultText: '   ' })).toMatchObject({ resultText: '   ' });
    expect(parseClientEvent({ type: 'annotate', sessionId: id, grokSessionId: 'g', model: 'grok' })).toMatchObject({ grokSessionId: 'g' });
    expect(parseClientEvent({ type: 'annotate', sessionId: id, grokSessionId: null })).toMatchObject({ grokSessionId: null });
    expect(parseClientEvent({ type: 'usage', sessionId: id, invocationId: 'turn', payload: { input_tokens: 1 } })).toMatchObject({ invocationId: 'turn' });
    expect(parseClientEvent({ type: 'usage', sessionId: 'bad', invocationId: 'turn' })).toBeNull();
    expect(parseClientEvent({ type: 'ack', sessionId: id, instructionId: 'i1', disposition: 'rejected' })).toMatchObject({ disposition: 'rejected', sessionId: id });
    expect(parseClientEvent({ type: 'ack', sessionId: id, instructionId: 'i1', disposition: 'maybe' })).toBeNull();
    expect(parseClientEvent({ type: 'ack', instructionId: 1, disposition: 'accepted' })).toBeNull();
    expect(parseClientEvent({ type: 'auth', secret: 1 })).toBeNull();
    expect(parseClientEvent({ type: 'event', sessionId: id, event: null })).toBeNull();
    expect(parseClientEvent({ type: 'event', sessionId: id, event: { type: 'evidence', state: 'UNKNOWN' } })).toBeNull();
    expect(parseClientEvent({ type: 'register', session: { id, mode: 'acp', project: 'relay', cwd: 'C:\\work', pid: 1, remoteEnabled: 'yes' } })).toBeNull();
    expect(parseClientEvent({ type: 'turn', sessionId: id, instructionId: 1, outcome: 'finished', resultAvailable: true })).toBeNull();
    expect(parseClientEvent({ type: 'turn', sessionId: id, instructionId: 'i1', outcome: 'finished', resultAvailable: 'yes' })).toBeNull();
    expect(parseClientEvent({ type: 'turn', sessionId: id, instructionId: 'i1', outcome: 'finished', resultAvailable: true, resultText: 'ok', model: ' ' })).toBeNull();
    expect(parseClientEvent({ type: 'annotate', sessionId: 'bad', grokSessionId: 'g' })).toBeNull();
    expect(parseClientEvent({ type: 'annotate', sessionId: id, grokSessionId: ' ' })).toBeNull();
    expect(parseClientEvent({ type: 'annotate', sessionId: id, grokSessionId: 'g', model: 1 })).toBeNull();
    expect(parseClientEvent({ type: 'unknown' })).toBeNull();
    expect(processAlive(process.pid)).toBe(true);
    expect(processAlive(4) || processAlive(99999999) === false).toBe(true);
    const missing = path.join(mkdtempSync(path.join(tmpdir(), 'relay-missing-')), 'no', 'lock');
    expect(() => tryAcquireLock(missing, 1, { alive: () => false })).toThrow();
    releaseLock(missing, 1);
    const dir = mkdtempSync(path.join(tmpdir(), 'relay-dirlock-'));
    const asDir = path.join(dir, 'coordinator.lock');
    mkdirSync(asDir);
    expect(tryAcquireLock(asDir, 3, { alive: () => false })).toBe(false);
    rmSync(dir, { recursive: true, force: true });
  });

  it('covers json-rpc close, notifications and a failed reply', async () => {
    const input = new PassThrough();
    const output = new PassThrough();
    const notes: string[] = [];
    let closed = 0;
    const client = new JsonRpcPeer(input, output, {
      onNotification(method) {
        notes.push(method);
      },
      onPermission() {
        return undefined;
      },
      onClose() {
        closed += 1;
      },
    });
    input.write(' \nnull\n{bad\n{"jsonrpc":"2.0","method":"session/update"}\r\n');
    input.write(`${JSON.stringify({ jsonrpc: '2.0', id: 99, result: {} })}\n`);
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(notes).toContain('session/update');
    const started = client.beginPrompt('sess', 'hola');
    input.destroy();
    if (started.ok) {
      await expect(started.done).rejects.toThrow(/closed/);
    }
    expect(client.notify('session/cancel', {})).toBe(false);
    await expect(client.request('initialize', {})).rejects.toThrow(/closed/);
    const input2 = new PassThrough();
    const output2 = new PassThrough();
    let replies = 0;
    const client2 = new JsonRpcPeer(input2, output2, {
      onNotification() {
        return undefined;
      },
      onPermission() {
        return undefined;
      },
      onClose() {
        replies += 1;
      },
    });
    output2.write = (() => {
      throw new Error('full');
    }) as typeof output2.write;
    input2.write(`${JSON.stringify({ jsonrpc: '2.0', id: 'z', method: 'terminal/create', params: {} })}\n`);
    input2.write(`${'x'.repeat(2_000_001)}`);
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(replies).toBeGreaterThan(0);
    expect(closed).toBe(1);
    void client2;
  });

  it('covers dispatch edges, delivery failure and rate limits', async () => {
    await expect(awaitDelivery(Promise.reject(new Error('boom')), 20)).resolves.toMatchObject({ reason: 'delivery_error' });
    await expect(awaitDelivery(new Promise(() => undefined), 10)).resolves.toMatchObject({ reason: 'timeout' });
    const rejected = openTestContext({
      submit: async () => ({ disposition: 'rejected', reason: 'policy' }),
      cancel: async () => ({ disposition: 'rejected', reason: 'idle' }),
    });
    rejected.store.setBinding({ botId: '1', botUsername: 'bot', userId: '42', chatId: '42' }, rejected.clock.value);
    rejected.store.saveSession(session());
    rejected.store.setSelection(session().id);
    expect(JSON.stringify(await handleTelegramUpdate(rejected.ctx, messageUpdate(1, 'adelante')))).toContain('policy');
    expect(JSON.stringify(await handleTelegramUpdate(rejected.ctx, messageUpdate(2, '/stop')))).toContain('en curso');
    rejected.store.saveSession(session({ state: 'IDLE' }));
    const unbound = openTestContext({ submit: async () => ({ disposition: 'accepted' }), cancel: async () => ({ disposition: 'accepted' }) });
    expect(JSON.stringify(await handleTelegramUpdate(unbound.ctx, messageUpdate(1, 'hola')))).toContain('no está vinculado');
    unbound.store.setPairing({ codeHash: 'abc', expiresAt: unbound.clock.value - 1, failures: 0 });
    expect(JSON.stringify(await handleTelegramUpdate(unbound.ctx, messageUpdate(2, '/start ABCD-2345')))).toContain('inválido');
    unbound.store.setPairing({ codeHash: 'abc', expiresAt: unbound.clock.value + 1000, failures: 0 });
    expect(JSON.stringify(await handleTelegramUpdate(unbound.ctx, messageUpdate(3, '/start ABCD-2345', '42', '99')))).toContain('inválido');
    unbound.store.setBinding({ botId: '1', botUsername: 'bot', userId: '42', chatId: '42' }, unbound.clock.value);
    expect(JSON.stringify(await handleTelegramUpdate(unbound.ctx, messageUpdate(4, '/start')))).toContain('vinculado');
    unbound.store.saveSession(session({ state: 'STARTING' }));
    unbound.store.setPaused(true);
    expect(JSON.stringify(await handleTelegramUpdate(unbound.ctx, messageUpdate(5, '/status')))).toContain('STARTING');
    expect(JSON.stringify(await handleTelegramUpdate(unbound.ctx, messageUpdate(6, '/select s000000000001')))).toContain('seleccionada');
    expect(JSON.stringify(await handleTelegramUpdate(unbound.ctx, messageUpdate(7, '/select no')))).toContain('lista');
    expect(await handleTelegramUpdate(unbound.ctx, { update_id: 8, message: { from: { id: 42 }, chat: { id: 42, type: 'private' } } })).toEqual([]);
    for (let index = 0; index < 25; index += 1) {
      await handleTelegramUpdate(unbound.ctx, messageUpdate(100 + index, '/help'));
    }
    const limited = await handleTelegramUpdate(unbound.ctx, messageUpdate(200, '/help'));
    expect(JSON.stringify(limited)).toContain('Demasiadas');
    rejected.remove();
    unbound.remove();
  });

  it('covers storage, hooks, usage and telegram edges', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'relay-gap-'));
    const store = Store.open(path.join(dir, 'relay.sqlite'));
    expect(store.getBinding()).toBeNull();
    expect(store.recordPairingFailure()).toBe(0);
    expect(store.getPendingBot()).toBeNull();
    store.setPendingBot('1', 'bot');
    store.setMeta('pending_bot_username', '');
    expect(store.getPendingBot()).toBeNull();
    store.setSelection(null);
    expect(store.getSelection()).toBeNull();
    store.clearBinding();
    store.clearPairing();
    store.setMeta('telegram_offset', 'no');
    expect(store.getOffset()).toBe(0);
    store.close();
    writeFileSync(path.join(dir, '.grok-placeholder'), '{');
    const project = path.join(dir, 'project');
    mkdirSync(path.join(project, '.grok', 'hooks'), { recursive: true });
    writeFileSync(path.join(project, '.grok', 'hooks', 'aeropink-relay.json'), '{');
    expect(installProjectHooks(project, 'C:\\relay\\hook.js', 'C:\\inbox').changed).toBe(true);
    expect(normalizeHook({})).toMatchObject({ reason: 'missing_event' });
    expect(normalizeHook({ hookEventName: 'Stop', sessionId: '  ' }).ok).toBe(true);
    expect(readStoredHook(null).ok).toBe(false);
    expect(matchSession([
      session({ grokSessionId: 'g' }),
      session({ id: 's000000000002', grokSessionId: 'g' }),
    ], { event: 'stop', sessionId: 'g', cwd: null }).ambiguous).toBe(true);
    expect(matchSession([], { event: 'stop', sessionId: null, cwd: null })).toEqual({ id: null, ambiguous: false });
    expect(projectLabel('', 'nombre inválido')).toBe('');
    expect(rememberResult(session({ model: 'previo' }), true, null, null, 1).model).toBe('previo');
    const base = {
      id: 'u',
      sessionId: null,
      invocationId: 'only-output',
      model: null,
      inputTokens: null,
      outputTokens: 2,
      cacheTokens: null,
      reasoningTokens: null,
      reportedTotal: null,
      durationMs: null,
      equivalentCost: null,
      costCurrency: 'USD',
      available: true,
      createdAt: 1,
    } satisfies UsageSample;
    expect(aggregateUsage([base, { ...base, invocationId: 'same-currency', costCurrency: 'USD' }]).costCurrency).toBe('USD');
    expect(parseUsagePayload({ input_tokens: 'x', model: 'x'.repeat(120), duration_ms: -1, cost: { amount: 1, currency: 'usd' } }).inputTokens).toBeNull();
    expect(parseIncoming({ update_id: 1 })).toBeNull();
    expect(parseIncoming({ update_id: 2, message: { text: 1, chat: { id: 1, type: 'private' } } })).toMatchObject({ text: null });
    const client = createTelegramClient('1:AAAAAAAAAAAAAAAAAAAAAAAA', async () => new Response(JSON.stringify({ ok: true, result: { ignored: true } })));
    await expect(client.getUpdates({ offset: 0, timeout: 0 })).resolves.toEqual([]);
    await expect(client.getMe()).rejects.toThrow(/bot/);
    const plain = createTelegramClient('1:AAAAAAAAAAAAAAAAAAAAAAAA', async () => new Response(JSON.stringify({ ok: false })));
    await expect(plain.answerCallbackQuery('cb', 'a'.repeat(300))).rejects.toThrow(/Error de Telegram/);
    const controller = new AbortController();
    await pollTelegram({
      signal: controller.signal,
      readOffset: () => 0,
      writeOffset() {
        return undefined;
      },
      sleep: async () => undefined,
      getUpdates: async ({ timeout }) => timeout === 0 ? [null, { update_id: 1 }, { nope: true }] : [{ update_id: 2 }, { update_id: 3 }],
      handle: async () => {
        controller.abort();
      },
    });
    expect(advanceOffset(0, [])).toBe(0);
    const turn = createTurnText();
    turn.observe(null);
    turn.observe({});
    turn.observe({ update: { sessionUpdate: 'agent_message', content: { type: 'image' } } });
    expect(turn.text().available).toBe(false);
    expect(stopReasonOf({ stopReason: '' })).toBeNull();
    expect(stopReasonOf(null)).toBeNull();
    rmSync(dir, { recursive: true, force: true });
    const aclDir = mkdtempSync(path.join(tmpdir(), 'relay-acl-'));
    await restrictToCurrentUser(aclDir);
    rmSync(aclDir, { recursive: true, force: true });
    await expect(powershellDpapiRunner().run('protect', '%%%')).rejects.toThrow(/DPAPI/);
  });
});
