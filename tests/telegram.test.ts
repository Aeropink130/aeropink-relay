import { describe, expect, it } from 'vitest';
import { createTelegramClient, TelegramRequestError } from '../src/telegram/api.js';
import { advanceOffset, pollTelegram, retryDelay } from '../src/telegram/poll.js';
import { parseCommand, parseIncoming } from '../src/telegram/parse.js';
import { formatNotice, splitTelegramText } from '../src/telegram/format.js';

describe('telegram parsing', () => {
  it('drops unsafe identifiers and parses commands', () => {
    expect(parseIncoming(null)).toBeNull();
    expect(parseIncoming({ update_id: 1.5 })).toBeNull();
    expect(parseIncoming({ update_id: Number.MAX_SAFE_INTEGER + 2, message: { text: 'a' } })).toBeNull();
    const message = parseIncoming({
      update_id: 4,
      message: { text: '/Help@relay_bot ahora', from: { id: '42' }, chat: { id: 42, type: 'private' } },
    });
    expect(message).toMatchObject({ kind: 'message', userId: '42', chatId: '42', text: '/Help@relay_bot ahora' });
    expect(parseCommand('/Help@relay_bot ahora')).toEqual({ name: 'help', args: 'ahora' });
    expect(parseCommand('sin comando')).toBeNull();
    const callback = parseIncoming({
      update_id: 5,
      callback_query: { id: 'cb', data: 'sel:s000000000001', from: { id: 42 }, message: { chat: { id: 42, type: 'private' } } },
    });
    expect(callback).toMatchObject({ kind: 'callback', callbackId: 'cb' });
    expect(parseIncoming({ update_id: 6, callback_query: { id: '', data: 'x' } })).toBeNull();
  });
});

describe('telegram transport', () => {
  it('redacts the token and reports retry_after', async () => {
    const token = '123456789:AAHexampleTokenValue123456';
    const client = createTelegramClient(token, async () => new Response(JSON.stringify({
      ok: false,
      description: `bad ${token}`,
      error_code: 429,
      parameters: { retry_after: 3 },
    }), { status: 429 }));
    await expect(client.getMe()).rejects.toMatchObject({ retryAfterSeconds: 3 });
    await expect(client.getMe()).rejects.toThrow(TelegramRequestError);
    try {
      await client.getMe();
    } catch (error) {
      expect(error instanceof Error ? error.message : '').not.toContain(token);
    }
  });

  it('reads a bot identity and splits long messages', async () => {
    const bodies: unknown[] = [];
    const client = createTelegramClient('123456789:AAHexampleTokenValue123456', async (_url, init) => {
      bodies.push(JSON.parse(String(init?.body)));
      const method = String(_url).endsWith('/getMe') ? 'getMe' : 'sendMessage';
      if (method === 'getMe') {
        return new Response(JSON.stringify({ ok: true, result: { id: 9, is_bot: true, username: 'relay_bot' } }));
      }
      return new Response(JSON.stringify({ ok: true, result: {} }));
    });
    await expect(client.getMe()).resolves.toMatchObject({ username: 'relay_bot', isBot: true });
    await client.sendMessage('42', 'a'.repeat(5000));
    expect(bodies.length).toBeGreaterThan(2);
    const network = createTelegramClient('123456789:AAHexampleTokenValue123456', async () => {
      throw new Error('123456789:AAHexampleTokenValue123456 down');
    });
    await expect(network.getUpdates({ offset: 0, timeout: 0 })).rejects.toThrow(/\[redactado\]|down/);
    const broken = createTelegramClient('123456789:AAHexampleTokenValue123456', async () => new Response('no-json', { status: 502 }));
    await expect(broken.getMe()).rejects.toThrow(/ilegible/);
    const human = createTelegramClient('123456789:AAHexampleTokenValue123456', async () => new Response(JSON.stringify({ ok: true, result: { id: 1, is_bot: false, username: 'person' } })));
    await expect(human.getMe()).rejects.toThrow(/bot/);
  });

  it('serializes inline keyboard buttons with callback_data', async () => {
    const bodies: unknown[] = [];
    const client = createTelegramClient('123456789:AAHexampleTokenValue123456', async (_url, init) => {
      bodies.push(JSON.parse(String(init?.body)));
      return new Response(JSON.stringify({ ok: true, result: {} }));
    });
    await client.sendMessage('42', 'Sesiones', [
      [{ text: 'relay · IDLE', data: 'sel:s000000000001' }],
      [{ text: 'otro · RUNNING', data: 'sel:s000000000002' }],
    ]);
    expect(bodies).toHaveLength(1);
    const body = bodies[0] as { reply_markup: { inline_keyboard: Array<Array<Record<string, unknown>>> } };
    expect(body.reply_markup).toEqual({
      inline_keyboard: [
        [{ text: 'relay · IDLE', callback_data: 'sel:s000000000001' }],
        [{ text: 'otro · RUNNING', callback_data: 'sel:s000000000002' }],
      ],
    });
    const encoded = JSON.stringify(bodies[0]);
    expect(encoded).toContain('"callback_data":"sel:s000000000001"');
    expect(encoded).not.toContain('"data":');
  });

  it('skips the backlog and continues after a handler or network error', async () => {
    const seen: number[] = [];
    let offset = 0;
    let polls = 0;
    const controller = new AbortController();
    const sleeps: number[] = [];
    await pollTelegram({
      signal: controller.signal,
      readOffset: () => offset,
      writeOffset: (value) => {
        offset = value;
      },
      sleep: async (ms) => {
        sleeps.push(ms);
      },
      getUpdates: async ({ timeout }) => {
        if (timeout === 0) {
          return [{ update_id: 4, message: { text: 'viejo' } }];
        }
        polls += 1;
        if (polls === 1) {
          throw new TelegramRequestError('rate', 429, 2);
        }
        if (polls === 2) {
          return [{ update_id: 8, message: { text: 'nuevo' } }];
        }
        controller.abort();
        return [];
      },
      handle: async (update) => {
        seen.push((update as { update_id: number }).update_id);
        if (seen.length === 1) {
          throw new Error('handler failed');
        }
      },
    });
    expect(seen).toEqual([8]);
    expect(offset).toBe(9);
    expect(sleeps).toContain(2000);
    expect(advanceOffset(3, [{ update_id: 2 }, { update_id: 5 }])).toBe(6);
    expect(retryDelay(new Error('x'), 9)).toBe(30_000);
    expect(formatNotice({ title: 'Turno finalizado', project: 'relay', state: 'IDLE', durationMs: 1500 })).toContain('IDLE');
    expect(formatNotice({ title: 'A', project: 'relay', state: 'IDLE', durationMs: null })).not.toContain('Duración');
    expect(splitTelegramText('linea\n'.repeat(2000)).every((part) => part.length <= 4096)).toBe(true);
  });
});
