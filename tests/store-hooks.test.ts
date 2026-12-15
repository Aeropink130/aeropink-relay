import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { HookDedupe } from '../src/hooks/dedupe.js';
import { normalizeHook, readStoredHook } from '../src/hooks/events.js';
import { ingestHookPayload } from '../src/hooks/ingest.js';
import { installProjectHooks, uninstallProjectHooks } from '../src/hooks/install.js';
import { consumeInbox, discardPending } from '../src/hooks/inbox.js';
import { Store } from '../src/storage/store.js';
import { decideTerminalWrite } from '../src/terminal/policy.js';
import { TerminalController } from '../src/terminal/controller.js';
import { parseGrokArgs } from '../src/runtime/session.js';
import { evaluateDoctor } from '../src/app/doctor.js';
import { main } from '../src/cli/main.js';
import { readHidden, type HiddenStream } from '../src/cli/hidden.js';
import { session } from './helpers.js';

describe('persistence', () => {
  it('stores sessions, usage and seen updates without duplicating an invocation', () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'relay-store-'));
    const store = Store.open(path.join(dir, 'relay.sqlite'));
    store.saveSession(session());
    store.setSelection(session().id);
    store.setPaused(true);
    store.markSeen(4, 10);
    expect(store.markSeen(4, 11)).toBe(false);
    store.saveUsage({
      id: 'u1',
      sessionId: session().id,
      invocationId: 'turn',
      model: null,
      inputTokens: 2,
      outputTokens: null,
      cacheTokens: null,
      reasoningTokens: null,
      reportedTotal: null,
      durationMs: null,
      equivalentCost: null,
      costCurrency: null,
      available: true,
      createdAt: 1,
    });
    store.saveUsage({
      id: 'u2',
      sessionId: session().id,
      invocationId: 'turn',
      model: 'grok',
      inputTokens: 9,
      outputTokens: 3,
      cacheTokens: null,
      reasoningTokens: null,
      reportedTotal: null,
      durationMs: 5,
      equivalentCost: 0.1,
      costCurrency: 'USD',
      available: true,
      createdAt: 2,
    });
    expect(store.listUsage()).toHaveLength(1);
    expect(store.listUsage()[0]).toMatchObject({ inputTokens: 2, outputTokens: 3, model: 'grok' });
    store.saveInstruction({ id: 'i1', sessionId: session().id, updateId: 1, body: 'a', state: 'queued', reason: null, createdAt: 1, updatedAt: 1 });
    store.recover(50);
    expect(store.getInstruction('i1')?.state).toBe('rejected');
    expect(store.getSession(session().id)?.awaitingReconnect).toBe(true);
    store.saveSession(session({ state: 'BROKEN' as 'IDLE' }));
    expect(store.getSession(session().id)?.state).toBe('UNKNOWN');
    expect(store.isPaused()).toBe(true);
    expect(store.getSelection()).toBe(session().id);
    store.setOffset(8);
    expect(store.getOffset()).toBe(8);
    store.close();
    const reopened = Store.open(path.join(dir, 'relay.sqlite'));
    expect(reopened.getSession(session().id)?.project).toBe('relay');
    reopened.close();
    rmSync(dir, { recursive: true, force: true });
  });
});

describe('hooks', () => {
  it('normalizes validated names and ignores unknown events', () => {
    expect(normalizeHook({ hook_event_name: 'UserPromptSubmit', session_id: 'abc', cwd: 'C:\\work' })).toMatchObject({
      ok: true,
      hook: { event: 'user_prompt_submit', sessionId: 'abc', cwd: 'C:\\work' },
    });
    expect(normalizeHook({ hookEventName: 'Other' })).toMatchObject({ reason: 'unknown_event' });
    expect(normalizeHook([]).ok).toBe(false);
    expect(readStoredHook({ hook: { event: 'stop', sessionId: null, cwd: 'C:\\work' } }).ok).toBe(true);
  });

  it('installs only its own file and can remove it', () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'relay-hooks-'));
    const other = path.join(dir, '.grok', 'hooks', 'other.json');
    const first = installProjectHooks(dir, 'C:\\relay\\dist\\hook-entry.js', 'C:\\relay-data\\inbox');
    writeFileSync(other, '{"hooks":{}}\n');
    const second = installProjectHooks(dir, 'C:\\relay\\dist\\hook-entry.js', 'C:\\relay-data\\inbox');
    expect(first.changed).toBe(true);
    expect(second.changed).toBe(false);
    expect(readFileSync(other, 'utf8')).toContain('hooks');
    expect(readFileSync(first.path, 'utf8')).toContain('hook-entry.js');
    expect(uninstallProjectHooks(dir).changed).toBe(true);
    expect(uninstallProjectHooks(dir).changed).toBe(false);
    expect(readFileSync(other, 'utf8')).toContain('hooks');
    rmSync(dir, { recursive: true, force: true });
  });

  it('writes a normalized inbox record and discards files that existed before startup', () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'relay-inbox-'));
    const inbox = path.join(dir, 'inbox');
    const discarded = path.join(inbox, 'discarded');
    expect(ingestHookPayload('not-json', inbox).ok).toBe(false);
    expect(ingestHookPayload(JSON.stringify({ hookEventName: 'Stop', cwd: 'C:\\work' }), inbox).ok).toBe(true);
    expect(discardPending(inbox, discarded)).toBe(1);
    expect(consumeInbox(inbox, discarded, () => undefined)).toBe(0);
    const dedupe = new HookDedupe(1000);
    expect(dedupe.duplicate('same', 1)).toBe(false);
    expect(dedupe.duplicate('same', 10)).toBe(true);
    expect(dedupe.duplicate('same', 5000)).toBe(false);
    rmSync(dir, { recursive: true, force: true });
  });

  it('refuses to replace a symlink', () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'relay-link-'));
    const hooks = path.join(dir, '.grok', 'hooks');
    mkdirSync(hooks, { recursive: true });
    const target = path.join(dir, 'target.json');
    writeFileSync(target, '{}\n');
    try {
      symlinkSync(target, path.join(hooks, 'aeropink-relay.json'));
    } catch {
      rmSync(dir, { recursive: true, force: true });
      return;
    }
    expect(() => installProjectHooks(dir, 'C:\\relay\\hook.js', 'C:\\inbox')).toThrow(/enlace simbólico/);
    rmSync(dir, { recursive: true, force: true });
  });
});

describe('terminal policy', () => {
  it('never writes a remote instruction into the interactive terminal', () => {
    const writes: string[] = [];
    const controller = new TerminalController({
      write(data) {
        writes.push(data);
      },
      resize() {
        return undefined;
      },
      kill() {
        return undefined;
      },
    }, () => ({ mode: 'interactive', exclusiveRemote: false, remoteEnabled: true, paused: false, state: 'IDLE', gateHeld: false }));
    expect(controller.writeRemote('instrucción')).toMatchObject({ forwarded: false, reason: 'interactive_unverified' });
    expect(controller.writeLocal('local')).toMatchObject({ forwarded: true });
    expect(writes).toEqual(['local']);
    expect(decideTerminalWrite({ origin: 'remote', mode: 'acp', exclusiveRemote: true, remoteEnabled: true, paused: false, state: 'IDLE', gateHeld: false })).toMatchObject({ allow: true });
    expect(decideTerminalWrite({ origin: 'local', mode: 'acp', exclusiveRemote: true, remoteEnabled: true, paused: false, state: 'IDLE', gateHeld: false }).reason).toBe('exclusive_remote');
    expect(decideTerminalWrite({ origin: 'remote', mode: 'acp', exclusiveRemote: false, remoteEnabled: true, paused: false, state: 'IDLE', gateHeld: false }).reason).toBe('not_exclusive');
    expect(decideTerminalWrite({ origin: 'remote', mode: 'acp', exclusiveRemote: true, remoteEnabled: false, paused: false, state: 'IDLE', gateHeld: false }).reason).toBe('remote_disabled');
    expect(decideTerminalWrite({ origin: 'remote', mode: 'acp', exclusiveRemote: true, remoteEnabled: true, paused: true, state: 'IDLE', gateHeld: false }).reason).toBe('paused');
    expect(decideTerminalWrite({ origin: 'remote', mode: 'acp', exclusiveRemote: true, remoteEnabled: true, paused: false, state: 'RUNNING', gateHeld: false }).reason).toBe('unsafe_state');
    expect(decideTerminalWrite({ origin: 'remote', mode: 'acp', exclusiveRemote: true, remoteEnabled: true, paused: false, state: 'IDLE', gateHeld: true }).reason).toBe('busy');
    expect(decideTerminalWrite({ origin: 'local', mode: 'interactive', exclusiveRemote: true, remoteEnabled: false, paused: false, state: 'IDLE', gateHeld: false }).reason).toBe('exclusive_remote');
  });
});

describe('cli guards', () => {
  it('refuses remote control of the interactive terminal and hides help', async () => {
    expect(parseGrokArgs(['--remote'])).toMatchObject({ ok: false });
    expect(parseGrokArgs(['--acp', '--remote'])).toEqual({
      ok: true,
      acp: true,
      remote: true,
      shared: false,
      resume: null,
      owner: false,
      ready: null,
      attempt: null,
    });
    expect(parseGrokArgs(['--nope'])).toMatchObject({ ok: false });
    const output: string[] = [];
    const io = {
      stdout: { write: (text: string) => { output.push(text); return true; } },
      stderr: { write: (text: string) => { output.push(text); return true; } },
      stdin: process.stdin,
      color: false,
    };
    expect(await main(['--help'], io as never)).toBe(0);
    expect(await main(['grok', '--remote'], io as never)).toBe(2);
    expect(await main(['123456789:AAHexampleTokenValue123456'], io as never)).toBe(2);
    expect(output.join('')).not.toContain('AAHexample');
    expect(output.join('')).toContain('no es verificable');
    const checks = evaluateDoctor({
      platform: 'win32',
      nodeMajor: 24,
      sqliteOk: true,
      dpapiOk: true,
      grokPath: 'C:\\grok.exe',
      grokVersion: null,
      dataDirOk: true,
      aclOk: false,
      coordinatorRunning: false,
      linked: false,
      tokenStored: true,
      hookReceiverExists: true,
    });
    expect(checks.find((check) => check.name === 'grok')?.detail).toBe('versión no disponible');
    expect(checks.some((check) => check.status === 'fail')).toBe(false);
  });

  it('reads a hidden token without echoing it', async () => {
    let raw = false;
    const handlers = new Set<(chunk: string) => void>();
    const stream: HiddenStream = {
      isTTY: true,
      setRawMode(mode) {
        raw = mode;
      },
      resume() {
        return undefined;
      },
      pause() {
        return undefined;
      },
      setEncoding() {
        return undefined;
      },
      on(_event, handler) {
        handlers.add(handler);
      },
      off(_event, handler) {
        handlers.delete(handler);
      },
    };
    const shown: string[] = [];
    const pending = readHidden(stream, (text) => shown.push(text), 'Token: ');
    const emit = (chunk: string): void => {
      for (const handler of handlers) {
        handler(chunk);
      }
    };
    emit('ab');
    emit('\u001b[A');
    emit('\u007f');
    emit('\r');
    await expect(pending).resolves.toBe('a');
    expect(shown.join('')).not.toContain('a');
    expect(raw).toBe(false);
    await expect(readHidden({ ...stream, isTTY: false }, () => undefined, 'Token: ')).rejects.toThrow(/terminal/);
  });
});
