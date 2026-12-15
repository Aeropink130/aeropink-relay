import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { authorizeActor, isPrivateUserChat } from '../src/security/authorize.js';
import { MAX_INSTRUCTION_LENGTH, validateInstruction } from '../src/security/instruction.js';
import { checkPairing, generatePairingCode, hashPairingCode, MAX_PAIRING_FAILURES, pairingMatches } from '../src/security/pairing.js';
import { RateLimiter, UPDATE_RATE } from '../src/security/rate-limit.js';
import { redact, redactError } from '../src/security/redact.js';
import { secretsEqual } from '../src/security/secret.js';
import { childEnvironment } from '../src/security/env.js';
import { pipeName, relayHome, relayPaths } from '../src/security/paths.js';
import { createLogger, formatLogEvent } from '../src/security/logger.js';
import { icaclsArguments, restrictToCurrentUser, type AclRunner } from '../src/security/acl.js';
import { protectString, unprotectString, type DpapiRunner } from '../src/security/dpapi.js';

const binding = { botId: '1', botUsername: 'relay_bot', userId: '42', chatId: '42' };

describe('authorization', () => {
  it('denies by default', () => {
    expect(authorizeActor(null, { userId: '42', chatId: '42', chatType: 'private' })).toMatchObject({ ok: false });
    expect(authorizeActor(binding, { userId: null, chatId: '42', chatType: 'private' })).toMatchObject({ reason: 'missing_actor' });
    expect(authorizeActor(binding, { userId: '42', chatId: '42', chatType: 'group' })).toMatchObject({ reason: 'not_private' });
    expect(authorizeActor(binding, { userId: '7', chatId: '7', chatType: 'private' })).toMatchObject({ reason: 'user_mismatch' });
    expect(authorizeActor(binding, { userId: '42', chatId: '99', chatType: 'private' })).toMatchObject({ reason: 'chat_mismatch' });
    expect(authorizeActor(binding, { userId: '42', chatId: '42', chatType: 'private' }).ok).toBe(true);
    expect(isPrivateUserChat({ userId: '42', chatId: '42', chatType: 'private' })).toBe(true);
    expect(isPrivateUserChat({ userId: '42', chatId: '7', chatType: 'private' })).toBe(false);
  });
});

describe('instructions', () => {
  it('accepts natural language and rejects control sequences', () => {
    expect(validateInstruction('  Revisa el módulo\nde sesiones.  ')).toEqual({ ok: true, text: 'Revisa el módulo\nde sesiones.' });
    expect(validateInstruction('   ')).toMatchObject({ reason: 'empty' });
    expect(validateInstruction('a'.repeat(MAX_INSTRUCTION_LENGTH + 1))).toMatchObject({ reason: 'too_long' });
    expect(validateInstruction('hola\u0000')).toMatchObject({ ok: false, reason: 'control_chars' });
    expect(validateInstruction('hola\u001b[31m')).toMatchObject({ ok: false, reason: 'ansi' });
  });
});

describe('pairing', () => {
  it('stores only a hash and expires or locks the code', () => {
    const code = generatePairingCode(Buffer.from([1, 2, 3, 4, 5, 6, 7, 8]));
    expect(code).toMatch(/^[A-Z2-9]{4}-[A-Z2-9]{4}$/);
    expect(hashPairingCode(code)).not.toBe(code);
    expect(pairingMatches(` ${code.toLowerCase()} `, hashPairingCode(code))).toBe(true);
    expect(pairingMatches('ZZZZ-ZZZZ', hashPairingCode(code))).toBe(false);
    expect(pairingMatches('no', 'abc')).toBe(false);
    const record = { codeHash: hashPairingCode(code), expiresAt: 100, failures: 0 };
    expect(checkPairing(null, code, 1)).toMatchObject({ reason: 'missing' });
    expect(checkPairing({ ...record, failures: MAX_PAIRING_FAILURES }, code, 1)).toMatchObject({ reason: 'locked' });
    expect(checkPairing(record, code, 101)).toMatchObject({ reason: 'expired' });
    expect(checkPairing(record, 'AAAA-AAAA', 1)).toMatchObject({ reason: 'mismatch' });
    expect(checkPairing(record, code, 1).ok).toBe(true);
    expect(() => generatePairingCode(Buffer.from([1]))).toThrow(/insuficiente/);
  });
});

describe('rate limit', () => {
  it('blocks the extra request inside the window and allows it later', () => {
    const limiter = new RateLimiter();
    for (let index = 0; index < UPDATE_RATE.limit; index += 1) {
      expect(limiter.allow('user', 1_000 + index, UPDATE_RATE)).toBe(true);
    }
    expect(limiter.allow('user', 1_500, UPDATE_RATE)).toBe(false);
    expect(limiter.allow('user', 1_000 + UPDATE_RATE.windowMs, UPDATE_RATE)).toBe(true);
    limiter.reset();
    expect(limiter.allow('user', 5_000, UPDATE_RATE)).toBe(true);
  });
});

describe('redaction and local secrets', () => {
  it('removes token-like values', () => {
    const token = '123456789:AAHexampleTokenValue123456';
    const text = `Bearer abcdefgh token=${token} sk-abcdefghij`;
    expect(redact(text)).not.toContain(token);
    expect(redact(text)).not.toContain('abcdefgh');
    expect(redactError(token, new Error(`failed ${token}`))).not.toContain(token);
    expect(redactError('', new Error('api_key=abc'))).toContain('[redactado]');
  });

  it('compares secrets without accepting a different length', () => {
    expect(secretsEqual('abcd', 'abcd')).toBe(true);
    expect(secretsEqual('abcd', 'abce')).toBe(false);
    expect(secretsEqual('abcd', 'abc')).toBe(false);
  });

  it('removes relay secrets from child environments and keeps the path', () => {
    const env = childEnvironment({
      PATH: 'C:\\Windows',
      RELAY_TOKEN: 'secret',
      TELEGRAM_BOT_TOKEN: 'secret',
      AEROPINK_RELAY_IPC_SECRET: 'secret',
      XAI_API_KEY: 'keep',
    });
    expect(env.PATH).toBe('C:\\Windows');
    expect(env.XAI_API_KEY).toBe('keep');
    expect(env.RELAY_TOKEN).toBeUndefined();
    expect(env.TELEGRAM_BOT_TOKEN).toBeUndefined();
    expect(env.AEROPINK_RELAY_IPC_SECRET).toBeUndefined();
  });
});

describe('paths and logs', () => {
  it('resolves the data directory and a stable pipe name', () => {
    expect(relayHome({ AEROPINK_RELAY_HOME: 'D:\\relay-data' })).toBe(path.resolve('D:\\relay-data'));
    expect(relayHome({ LOCALAPPDATA: 'C:\\Local' })).toBe(path.join('C:\\Local', 'aeropink', 'relay'));
    expect(relayHome({}, 'C:\\Users\\person')).toBe(path.join('C:\\Users\\person', '.aeropink', 'relay'));
    expect(pipeName('aeropink')).toBe(pipeName('aeropink'));
    expect(pipeName('aeropink')).not.toBe(pipeName('other'));
    expect(relayPaths('C:\\data').database).toBe(path.join('C:\\data', 'relay.sqlite'));
  });

  it('writes redacted logs and rotates them', () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'relay-log-'));
    const file = path.join(dir, 'relay.log');
    const logger = createLogger(file, 20);
    logger.info('123456789:AAHexampleTokenValue123456');
    logger.error('segunda entrada larga');
    const combined = `${readFileSync(`${file}.1`, 'utf8')}${readFileSync(file, 'utf8')}`;
    expect(combined).not.toContain('AAHexample');
    expect(combined).toContain('[redactado]');
    rmSync(dir, { recursive: true, force: true });
    const structured = formatLogEvent('delivery_uncertain', {
      session: 's000000000001',
      instruction: 'i000000000001',
      reason: 'timeout',
      prompt: 'no mostrar este prompt',
      secret: 'ipc-secret',
      token: '123456789:AAHexampleTokenValue123456',
      body: 'instruccion completa',
      text: null,
      empty: undefined,
    });
    expect(structured).toContain('event=delivery_uncertain');
    expect(structured).toContain('session=s000000000001');
    expect(structured).toContain('instruction=i000000000001');
    expect(structured).not.toContain('no mostrar');
    expect(structured).not.toContain('ipc-secret');
    expect(structured).not.toContain('AAHexample');
  });
});

describe('credentials', () => {
  it('round-trips a value with an injected protector and rejects an empty secret', async () => {
    const runner: DpapiRunner = {
      async run(op, payload) {
        return op === 'protect' ? payload : payload;
      },
    };
    const blob = await protectString('token-value', runner);
    await expect(unprotectString(blob, runner)).resolves.toBe('token-value');
    await expect(protectString('', runner)).rejects.toThrow(/vacío/);
  });

  it('protects and unprotects with Windows DPAPI', async () => {
    const blob = await protectString('relay-canary');
    expect(blob.toString('utf8')).not.toContain('relay-canary');
    await expect(unprotectString(blob)).resolves.toBe('relay-canary');
  });

  it('builds a user-only ACL command and applies an injected runner', async () => {
    expect(icaclsArguments('C:\\data', 'S-1-5-21-1')).toEqual(['C:\\data', '/inheritance:r', '/grant:r', '*S-1-5-21-1:(OI)(CI)F']);
    const calls: string[] = [];
    const runner: AclRunner = {
      async currentSid() {
        return 'S-1-5-21-9';
      },
      async apply(target, sid) {
        calls.push(`${target}:${sid}`);
      },
    };
    await restrictToCurrentUser('C:\\data', runner);
    expect(calls).toEqual(['C:\\data:S-1-5-21-9']);
  });
});
