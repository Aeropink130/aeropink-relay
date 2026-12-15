import { describe, expect, it } from 'vitest';
import { handleTelegramUpdate } from '../src/telegram/dispatch.js';
import { hashPairingCode } from '../src/security/pairing.js';
import { acceptedDelivery, callbackUpdate, messageUpdate, openTestContext, session } from './helpers.js';
import type { DeliveryPort } from '../src/app/context.js';

function bind(ctxStore: ReturnType<typeof openTestContext>): void {
  ctxStore.store.setBinding({ botId: '1', botUsername: 'relay_bot', userId: '42', chatId: '42' }, ctxStore.clock.value);
}

describe('telegram dispatch', () => {
  it('rejects unknown users, groups, duplicates and unsafe sessions', async () => {
    const delivery = acceptedDelivery();
    const harness = openTestContext(delivery);
    bind(harness);
    harness.store.saveSession(session());
    harness.store.setSelection(session().id);

    expect(await handleTelegramUpdate(harness.ctx, messageUpdate(1, 'haz algo', '7', '7'))).toEqual([
      expect.objectContaining({ text: 'No autorizado.' }),
    ]);
    expect(await handleTelegramUpdate(harness.ctx, messageUpdate(2, '/prompt haz algo', '42', '-100', 'group'))).toEqual([]);
    expect(await handleTelegramUpdate(harness.ctx, callbackUpdate(3, 'sel:s000000000001', '7', '7'))).toEqual([
      expect.objectContaining({ kind: 'callback', text: 'No autorizado.' }),
    ]);
    const first = await handleTelegramUpdate(harness.ctx, messageUpdate(4, 'primera instrucción'));
    expect(first[0]).toMatchObject({ kind: 'message' });
    expect(JSON.stringify(first)).toContain('Instrucción aceptada');
    expect(await handleTelegramUpdate(harness.ctx, messageUpdate(4, 'primera instrucción'))).toEqual([]);
    expect(delivery.prompts).toEqual(['primera instrucción']);

    harness.store.saveSession(session({ state: 'UNKNOWN' }));
    const unsafe = await handleTelegramUpdate(harness.ctx, messageUpdate(5, 'otra'));
    expect(JSON.stringify(unsafe)).toContain('no seguro');
    expect(delivery.prompts).toHaveLength(1);
    harness.remove();
  });

  it('does not deliver while paused, interactive, or remote is disabled', async () => {
    const delivery = acceptedDelivery();
    const harness = openTestContext(delivery);
    bind(harness);
    harness.store.saveSession(session({ mode: 'interactive', remoteEnabled: false, state: 'IDLE' }));
    harness.store.setSelection(session().id);
    const interactive = await handleTelegramUpdate(harness.ctx, messageUpdate(1, 'toca la terminal'));
    expect(JSON.stringify(interactive)).toContain('no es verificable');
    harness.store.saveSession(session({ remoteEnabled: false }));
    const disabled = await handleTelegramUpdate(harness.ctx, messageUpdate(2, '/prompt sigue'));
    expect(JSON.stringify(disabled)).toContain('no está habilitado');
    harness.store.saveSession(session());
    await handleTelegramUpdate(harness.ctx, messageUpdate(3, '/pause'));
    const paused = await handleTelegramUpdate(harness.ctx, messageUpdate(4, 'sigue'));
    expect(JSON.stringify(paused)).toContain('pausa');
    await handleTelegramUpdate(harness.ctx, messageUpdate(5, '/resume'));
    expect(harness.store.isPaused()).toBe(false);
    expect(harness.store.getSession(session().id)?.remoteEnabled).toBe(true);
    expect(delivery.prompts).toEqual([]);
    harness.remove();
  });

  it('keeps a second prompt out of a busy session and does not retry uncertainty', async () => {
    let release: (value: { disposition: 'accepted' }) => void = () => undefined;
    const delivery: DeliveryPort = {
      submit: () => new Promise((resolve) => {
        release = resolve;
      }),
      cancel: async () => ({ disposition: 'accepted' }),
    };
    const harness = openTestContext(delivery);
    bind(harness);
    harness.store.saveSession(session());
    harness.store.setSelection(session().id);
    const first = handleTelegramUpdate(harness.ctx, messageUpdate(1, 'uno'));
    await new Promise((resolve) => setTimeout(resolve, 20));
    const second = await handleTelegramUpdate(harness.ctx, messageUpdate(2, 'dos'));
    expect(JSON.stringify(second)).toContain('en curso');
    release({ disposition: 'accepted' });
    await first;
    const uncertain = openTestContext({
      submit: async () => ({ disposition: 'uncertain', reason: 'timeout' }),
      cancel: async () => ({ disposition: 'uncertain', reason: 'timeout' }),
    });
    uncertain.store.setBinding({ botId: '1', botUsername: 'relay_bot', userId: '42', chatId: '42' }, uncertain.clock.value);
    uncertain.store.saveSession(session());
    uncertain.store.setSelection(session().id);
    const result = await handleTelegramUpdate(uncertain.ctx, messageUpdate(1, 'tal vez'));
    expect(JSON.stringify(result)).toContain('no reenviará');
    expect(uncertain.store.listInstructions()[0]?.state).toBe('uncertain');
    expect(uncertain.store.getSession(session().id)?.state).toBe('UNKNOWN');
    harness.remove();
    uncertain.remove();
  });

  it('links only a private chat that presents the code', async () => {
    const harness = openTestContext(acceptedDelivery());
    harness.store.setPendingBot('9', 'relay_bot');
    harness.store.setPairing({ codeHash: hashPairingCode('ABCD-2345'), expiresAt: harness.clock.value + 1000, failures: 0 });
    expect(await handleTelegramUpdate(harness.ctx, messageUpdate(1, '/start ABCD-2345', '42', '-1', 'supergroup'))).toEqual([]);
    expect(harness.store.getBinding()).toBeNull();
    const wrong = await handleTelegramUpdate(harness.ctx, messageUpdate(2, '/start ZZZZ-ZZZZ', '42', '42'));
    expect(wrong[0]).toMatchObject({ text: 'Código inválido o expirado.' });
    for (let index = 0; index < 4; index += 1) {
      await handleTelegramUpdate(harness.ctx, messageUpdate(10 + index, '/start ZZZZ-ZZZZ', '42', '42'));
    }
    expect(harness.store.getPairing()).toBeNull();
    harness.store.setPairing({ codeHash: hashPairingCode('ABCD-2345'), expiresAt: harness.clock.value + 1000, failures: 0 });
    const linked = await handleTelegramUpdate(harness.ctx, messageUpdate(20, '/start abcd-2345', '42', '42'));
    expect(JSON.stringify(linked)).toContain('@relay_bot');
    expect(harness.store.getBinding()).toMatchObject({ userId: '42', chatId: '42' });
    expect(harness.store.getPairing()).toBeNull();
    harness.remove();
  });

  it('serves status, selection, result, usage and stop without shell execution', async () => {
    const delivery = acceptedDelivery();
    const harness = openTestContext(delivery);
    bind(harness);
    harness.store.saveSession(session({ state: 'RUNNING' }));
    expect(JSON.stringify(await handleTelegramUpdate(harness.ctx, messageUpdate(1, '/help')))).toContain('/pause');
    expect(JSON.stringify(await handleTelegramUpdate(harness.ctx, messageUpdate(2, '/status')))).toContain('RUNNING');
    const sessions = await handleTelegramUpdate(harness.ctx, messageUpdate(3, '/sessions'));
    expect(JSON.stringify(sessions)).toContain('sel:s000000000001');
    const selected = await handleTelegramUpdate(harness.ctx, callbackUpdate(4, 'sel:s000000000001'));
    expect(JSON.stringify(selected)).toContain('Sesión seleccionada');
    expect(harness.store.getSelection()).toBe(session().id);
    const missing = await handleTelegramUpdate(harness.ctx, messageUpdate(5, '/result'));
    expect(JSON.stringify(missing)).toContain('no disponible');
    harness.store.saveSession(session({ state: 'RUNNING', lastResultAvailable: true, lastResult: '123456789:AAHexampleTokenValue123456 listo' }));
    const shown = await handleTelegramUpdate(harness.ctx, messageUpdate(6, '/result'));
    expect(JSON.stringify(shown)).not.toContain('AAHexample');
    expect(JSON.stringify(shown)).toContain('listo');
    const usage = await handleTelegramUpdate(harness.ctx, messageUpdate(7, '/usage'));
    expect(JSON.stringify(usage)).toContain('no es un cargo');
    const stopped = await handleTelegramUpdate(harness.ctx, messageUpdate(8, '/stop'));
    expect(JSON.stringify(stopped)).toContain('Interrupción solicitada');
    expect(delivery.cancels).toBe(1);
    expect(await handleTelegramUpdate(harness.ctx, messageUpdate(9, '/nope'))).toEqual([
      expect.objectContaining({ text: 'Comando no disponible.' }),
    ]);
    expect(JSON.stringify(await handleTelegramUpdate(harness.ctx, messageUpdate(10, 'rm -rf /')))).not.toContain('powershell');
    harness.remove();
  });

  it('rejects control characters and answers an unknown callback', async () => {
    const harness = openTestContext(acceptedDelivery());
    bind(harness);
    harness.store.saveSession(session());
    harness.store.setSelection(session().id);
    const rejected = await handleTelegramUpdate(harness.ctx, messageUpdate(1, 'malo\u001b[2J'));
    expect(JSON.stringify(rejected)).toContain('ansi');
    const callback = await handleTelegramUpdate(harness.ctx, callbackUpdate(2, 'select:../x'));
    expect(callback[0]).toMatchObject({ kind: 'callback', text: 'Sesión no disponible.' });
    expect(harness.store.getSelection()).toBe(session().id);
    harness.remove();
  });
});
