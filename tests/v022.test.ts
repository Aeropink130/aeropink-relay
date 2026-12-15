import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { describe, expect, it } from 'vitest';
import { parseClientEvent } from '../src/coordinator/protocol.js';
import { createEditor, createConsoleSurface, renderFeedUpdate, renderPrompt, repaintLive } from '../src/shared/console.js';
import { cancelRequested, idleTurn, outcomeOf, promptAccepted, settleTurn } from '../src/shared/drive.js';
import { prepareBody, formatHistory } from '../src/shared/events.js';
import { executionFromOutcome } from '../src/shared/instructions.js';
import { boundUnits, boundUtf8, chunkUtf8, fitsIpcBody, incompletenessNote, MAX_RESPONSE_UTF8, TELEGRAM_FILE_UTF8, utf8Bytes } from '../src/shared/limits.js';
import { canonicalText, renderMarkdown } from '../src/shared/markdown.js';
import { acceptPart, assemblyBytes, type Assembly, type TransferPart } from '../src/shared/transfer.js';
import { rememberResult } from '../src/sessions/lifecycle.js';
import { Store } from '../src/storage/store.js';
import { planHistoryRepair } from '../src/storage/repair.js';
import { createSendQueue, createTelegramClient } from '../src/telegram/api.js';
import { deliverResult, joinTelegramParts, planTelegramDelivery, splitTelegramText } from '../src/telegram/format.js';
import { reviewOfflineUpdates } from '../src/telegram/offline.js';
import { pollTelegram } from '../src/telegram/poll.js';
import { callbackUpdate, messageUpdate, session, tempDirectory } from './helpers.js';

const TOKEN = '123456789:AAHexampleTokenValue123456';

function part(sequence: number, body: string, overrides: Partial<TransferPart> = {}): TransferPart {
  return {
    sessionId: 's000000000001',
    instructionId: 'i1',
    turnId: 't1',
    sequence,
    mode: 'delta',
    body,
    final: false,
    ...overrides,
  };
}

describe('response budgets', () => {
  it('keeps 5132 characters and the historical cut points without silent loss', () => {
    const exact = Array.from({ length: 100 }, (_, index) => `${String(index + 1).padStart(2, '0')}-elemento`).join('\n');
    const body = (exact.length >= 5132 ? exact.slice(0, 5132) : exact.padEnd(5132, '.'));
    expect(body).toHaveLength(5132);
    expect(prepareBody(body, 'user')).toMatchObject({ body, complete: true, reason: null });
    expect(prepareBody(body, 'diagnostic').body).toHaveLength(4000);
    expect(prepareBody(body, 'diagnostic').complete).toBe(false);
    const remembered = rememberResult(session(), true, body, 'grok', 10);
    expect(remembered.lastResult).toBe(body);
    expect(remembered.lastResultComplete).toBe(true);
    const parts = splitTelegramText(body);
    expect(parts.length).toBeGreaterThan(1);
    expect(parts.every((item) => item.length <= 4096)).toBe(true);
    expect(joinTelegramParts(parts)).toBe(body);
    expect(utf8Bytes(body)).toBeLessThan(TELEGRAM_FILE_UTF8);
    expect(deliverResult(session({ lastResult: body, lastResultAvailable: true })).file).toBeNull();
    for (const limit of [3500, 3900, 4000, 4096, 8000]) {
      const sample = `${'á'.repeat(limit)}😀`;
      const units = boundUnits(sample, limit);
      expect(units.keptUnits).toBeLessThanOrEqual(limit);
      expect(units.text.endsWith('\uDE00')).toBe(false);
      const bytes = boundUtf8(sample, limit);
      expect(bytes.keptBytes).toBeLessThanOrEqual(limit);
      expect(bytes.complete).toBe(false);
    }
  });

  it('records an incomplete response at the UTF-8 budget without splitting a surrogate', () => {
    const over = `${'y'.repeat(MAX_RESPONSE_UTF8)}😀`;
    const bound = boundUtf8(over, MAX_RESPONSE_UTF8);
    expect(bound.complete).toBe(false);
    expect(bound.reason).toBe('response_budget');
    expect(bound.keptBytes).toBeLessThanOrEqual(MAX_RESPONSE_UTF8);
    expect(bound.text.endsWith('\uDE00')).toBe(false);
    expect(incompletenessNote(bound)).toContain(`${bound.keptBytes} bytes UTF-8 de ${bound.originalBytes}`);
    const prepared = prepareBody(over, 'user');
    expect(prepared.complete).toBe(false);
    expect(prepared.reason).toContain('response_budget');
    const stored = rememberResult(session(), true, over, null, 3);
    expect(stored.lastResultComplete).toBe(false);
    expect(stored.lastResultNote).toContain('incompleta');
    const edge = boundUnits(`a😀`, 2);
    expect(edge.text).toBe('a');
    expect(chunkUtf8(`😀${'b'.repeat(8)}`, 4)[0]).not.toMatch(/[\uD800-\uDBFF]$/);
    expect(chunkUtf8('', 8)).toEqual([]);
    expect(incompletenessNote(boundUtf8('completo', 100))).toBeNull();
    expect(fitsIpcBody('x'.repeat(40_000))).toBe(false);
    expect(fitsIpcBody('ok')).toBe(true);
  });
});

describe('segmented transfer', () => {
  it('detects order, duplicates, replacement snapshots and session isolation', () => {
    let first: Assembly | null = null;
    let second: Assembly | null = null;
    const gap = acceptPart(first, part(1, 'B'));
    expect(gap.status).toBe('gap');
    expect(gap.assembly.complete).toBe(false);
    const filled = acceptPart(gap.assembly, part(0, 'A', { final: false }));
    expect(filled.status).toBe('applied');
    expect(filled.assembly.text).toBe('AB');
    const duplicate = acceptPart(filled.assembly, part(0, 'A'));
    expect(duplicate.status).toBe('duplicate');
    expect(duplicate.assembly.text).toBe('AB');
    const conflict = acceptPart(filled.assembly, part(0, 'Z'));
    expect(conflict.status).toBe('conflict');
    const replaced = acceptPart(filled.assembly, part(2, 'ZZ', { mode: 'snapshot' }));
    expect(replaced.assembly.text).toBe('ZZ');
    const grown = acceptPart(replaced.assembly, part(3, 'ZZ!', { mode: 'snapshot', final: true }));
    expect(grown.assembly.text).toBe('ZZ!');
    expect(grown.assembly.final).toBe(true);
    expect(grown.assembly.complete).toBe(true);
    const other = acceptPart(grown.assembly, part(0, 'no', { sessionId: 's000000000002', instructionId: 'i2', turnId: 't2' }));
    expect(other.assembly.sessionId).toBe('s000000000002');
    second = other.assembly;
    const wrong = acceptPart(acceptPart(null, part(0, 'vivo')).assembly, part(1, 'ajeno', { turnId: 't9' }));
    expect(wrong.status).toBe('wrong_turn');
    expect(wrong.assembly.text).toBe('vivo');
    const huge = acceptPart(null, part(0, 'q'.repeat(MAX_RESPONSE_UTF8 + 5), { mode: 'replace', final: true }));
    expect(huge.status).toBe('over_budget');
    expect(huge.assembly.complete).toBe(false);
    expect(assemblyBytes(huge.assembly)).toBeLessThanOrEqual(MAX_RESPONSE_UTF8);
    const waiting = acceptPart(null, part(1, 'q'.repeat(MAX_RESPONSE_UTF8 + 3)));
    const drained = acceptPart(waiting.assembly, part(0, 'A'));
    expect(drained.status).toBe('over_budget');
    const unfinished = acceptPart(acceptPart(null, part(2, 'C')).assembly, part(0, 'A', { final: true }));
    expect(unfinished.status).toBe('gap');
    expect(unfinished.assembly.complete).toBe(false);
    expect(unfinished.assembly.final).toBe(true);
    expect(first).toBeNull();
    expect(second.text).toBe('no');
    const late = acceptPart(acceptPart(null, part(0, 'A', { final: true })).assembly, part(2, 'C'));
    const closed = acceptPart(late.assembly, part(9, 'no', { sequence: 9 }));
    expect(closed.assembly.final).toBe(true);
    expect(late.assembly.pending.length).toBeGreaterThan(0);
    expect(parseClientEvent({
      type: 'transcript_part',
      sessionId: 's000000000001',
      instructionId: 'i1',
      turnId: 't1',
      sequence: 0,
      mode: 'delta',
      body: 'hola\n\t',
      final: true,
    })).toMatchObject({ type: 'transcript_part', body: 'hola\n\t', final: true });
    expect(parseClientEvent({
      type: 'transcript_part',
      sessionId: 's000000000001',
      instructionId: 'i1',
      turnId: 't1',
      sequence: 0,
      mode: 'delta',
      body: 'x'.repeat(40_000),
      final: false,
    })).toBeNull();
    expect(parseClientEvent({
      type: 'turn',
      sessionId: 's000000000001',
      instructionId: 'i1',
      outcome: 'limit',
      resultAvailable: true,
      resultText: 'parcial',
      resultAssembled: false,
      model: null,
    })).toMatchObject({ outcome: 'limit', resultText: 'parcial', resultAssembled: false });
    expect(parseClientEvent({
      type: 'turn',
      sessionId: 's000000000001',
      instructionId: 'i1',
      outcome: 'uncertain',
      resultAvailable: false,
      resultText: null,
      resultAssembled: true,
    })).toMatchObject({ outcome: 'uncertain', resultAssembled: true });
  });

  it('assembles many fragments inside a measured bound', () => {
    const piece = `${'dato\n'.repeat(100)}`;
    const count = 200;
    let assembly: Assembly | null = null;
    const started = performance.now();
    for (let index = 0; index < count; index += 1) {
      const decision = acceptPart(assembly, part(index, piece, { final: index === count - 1 }));
      assembly = decision.assembly;
    }
    const elapsed = performance.now() - started;
    console.log(`PERF_FRAGMENTS_MS ${elapsed.toFixed(2)} count=${count} chars=${assembly?.text.length ?? 0}`);
    expect(assembly?.text).toBe(piece.repeat(count));
    expect(assembly?.complete).toBe(true);
    expect(assembly?.final).toBe(true);
    expect(assembly?.pending).toEqual([]);
    expect(elapsed).toBeLessThan(2000);
  });
});

describe('telegram delivery', () => {
  it('segments without dropping newlines and exports only the visible result', () => {
    const source = `\n\n\t${'línea\n'.repeat(1200)}😀`;
    const parts = splitTelegramText(source);
    expect(joinTelegramParts(parts)).toBe(source);
    expect(parts.every((item) => item.length <= 4096)).toBe(true);
    expect(parts[0]?.startsWith('(1/')).toBe(true);
    const large = 'N'.repeat(TELEGRAM_FILE_UTF8 + 20);
    const delivered = deliverResult(session({ id: 's000000000009', lastResult: large, lastResultAvailable: true, lastResultComplete: false, lastResultNote: 'nota' }));
    expect(delivered.file?.filename).toBe('s000000000009.txt');
    expect(delivered.file?.body.startsWith(large)).toBe(true);
    expect(delivered.file?.body).toContain('nota');
    expect(delivered.text).toContain('archivo UTF-8');
    expect(delivered.text).not.toContain(large);
    expect(planTelegramDelivery({ project: 'relay', sessionId: 's000000000009', text: 'corto', fileBody: 'corto' }).mode).toBe('messages');
  });

  it('retries one rate limit and uploads one utf-8 document', async () => {
    let calls = 0;
    const limited = createTelegramClient(TOKEN, async () => {
      calls += 1;
      if (calls === 1) {
        return new Response(JSON.stringify({ ok: false, error_code: 429, description: 'retry', parameters: { retry_after: 0 } }));
      }
      return new Response(JSON.stringify({ ok: true, result: {} }));
    });
    await limited.sendMessage('42', 'hola');
    expect(calls).toBe(2);
    let failed = 0;
    const exhausted = createTelegramClient(TOKEN, async () => {
      failed += 1;
      return new Response(JSON.stringify({ ok: false, error_code: 429, description: 'later', parameters: { retry_after: 0 } }));
    });
    await expect(exhausted.sendMessage('42', 'hola')).rejects.toThrow(/later/);
    expect(failed).toBe(2);
    const client = createTelegramClient(TOKEN, async (_url, init) => {
      const form = init?.body;
      expect(form).toBeInstanceOf(FormData);
      const fields = form as FormData;
      expect(fields.get('chat_id')).toBe('42');
      const file = fields.get('document');
      expect(file).toBeInstanceOf(Blob);
      expect(await (file as Blob).text()).toBe('SELECT * FROM users;\nconst result = a * b;');
      return new Response(JSON.stringify({ ok: true, result: {} }));
    });
    await client.sendDocument('42', 's000000000001.txt', 'SELECT * FROM users;\nconst result = a * b;', 'Proyecto: relay');
    const illegible = createTelegramClient(TOKEN, async () => new Response('no-json', { status: 502 }));
    await expect(illegible.sendDocument('42', '../resultado.txt', 'cuerpo', 'titulo')).rejects.toThrow(/ilegible/);
    let documentCalls = 0;
    const retried = createTelegramClient(TOKEN, async () => {
      documentCalls += 1;
      if (documentCalls === 1) {
        return new Response(JSON.stringify({ ok: false, error_code: 429, description: 'retry', parameters: { retry_after: 0 } }));
      }
      return new Response(JSON.stringify({ ok: true, result: { ok: true } }));
    });
    await retried.sendDocument('42', '', 'cuerpo', 'titulo');
    expect(documentCalls).toBe(2);
    const rejected = createTelegramClient(TOKEN, async () => new Response(JSON.stringify({ ok: false, description: 'denied', error_code: 400 })));
    await expect(rejected.sendDocument('42', 'a.txt', 'cuerpo', 'titulo')).rejects.toThrow(/denied/);
    const down = createTelegramClient(TOKEN, async () => {
      throw new Error('down');
    });
    await expect(down.sendMessage('42', 'hola')).rejects.toThrow(/down/);
    const paged: unknown[] = [];
    const pages = createTelegramClient(TOKEN, async (_url, init) => {
      paged.push(JSON.parse(String(init?.body)));
      return new Response(JSON.stringify({ ok: true, result: {} }));
    });
    await pages.sendMessage('42', 'b'.repeat(5000), [[{ text: 'ok', data: 'sel:s000000000001' }]]);
    expect(paged.length).toBeGreaterThan(1);
    expect(paged[1]).not.toHaveProperty('reply_markup');
    const queue = createSendQueue();
    const order: string[] = [];
    const first = queue.run(async () => {
      await new Promise((resolve) => setTimeout(resolve, 15));
      order.push('a');
    });
    const second = queue.run(async () => {
      order.push('b');
    });
    await Promise.all([first, second]);
    await expect(queue.run(async () => {
      throw new Error('fallo');
    })).rejects.toThrow('fallo');
    await queue.run(async () => {
      order.push('c');
    });
    expect(order).toEqual(['a', 'b', 'c']);
  });
});

describe('markdown and cancellation', () => {
  it('keeps literal code and strips terminal controls', () => {
    const source = [
      'DATABASE_URL',
      'API_BASE_URL',
      'user_id',
      'SELECT * FROM users;',
      'const result = a * b;',
      'C:\\Users\\ExampleUser\\Documents',
      'EDITOR_SYNC_OK',
      'PARALLEL_READY',
      '```',
      '\tindented\tcode',
      '    four spaces',
      '```',
    ].join('\n');
    const visual = renderMarkdown(source, 24);
    expect(visual).toContain('EDITOR_SYNC_OK');
    expect(visual).toContain('PARALLEL_READY');
    expect(visual).toContain('SELECT * FROM users;');
    expect(visual).toContain('const result = a * b;');
    expect(visual).toContain('\tindented\tcode');
    expect(visual).toContain('    four spaces');
    expect(canonicalText(source)).toBe(source);
    expect(canonicalText('\u001b[31mhola\u001b[0m\r\n\u001b]0;titulo\u0007')).toBe('hola\n');
    expect(renderMarkdown(`${'a'.repeat(19)}😀 sigue`, 20)).toContain('😀');
    expect(outcomeOf({ phase: 'idle', execution: 'none', cancelRequested: false, idleAnnounced: true })).toBeNull();
    const running = promptAccepted(idleTurn());
    expect(outcomeOf(cancelRequested(running))).toBeNull();
    expect(outcomeOf(settleTurn(cancelRequested(running), { stopReason: 'end_turn' }, false))).toBe('cancel_requested');
    expect(outcomeOf(settleTurn(running, { stopReason: 'cancelled' }, false))).toBe('cancelled');
    expect(outcomeOf(settleTurn(running, { stopReason: 'max_tokens' }, false))).toBe('limit');
    expect(outcomeOf(settleTurn(running, { stopReason: 'refusal' }, false))).toBe('uncertain');
    expect(executionFromOutcome('cancel_requested')).toBe('cancel_requested');
    expect(executionFromOutcome('uncertain')).toBe('uncertain');
    expect(executionFromOutcome('limit')).toBe('limit');
    const editor = createEditor(40, 12);
    const dynamic = createConsoleSurface(40, 12, true).cursor;
    const armed = renderPrompt(dynamic, editor);
    expect(armed.write).not.toContain('\x1b[');
    const first = renderFeedUpdate(armed.cursor, editor, { key: 'agent:i1', header: 'Grok', body: 'AEROPINK', partial: true });
    const second = renderFeedUpdate(first.cursor, editor, { key: 'agent:i1', header: 'Grok', body: 'AEROPINK-LISTO', partial: true });
    const clears = (write: string): number => write.split('\x1b[2K').length - 1;
    expect(clears(second.write)).toBe(first.cursor.regionLines);
    expect(second.write.split('Grok')).toHaveLength(2);
    const third = renderFeedUpdate(second.cursor, editor, { key: 'agent:i1', header: 'Grok', body: 'OTRO', partial: true });
    expect(clears(third.write)).toBe(second.cursor.regionLines);
    expect(third.cursor.regionLines).toBe(second.cursor.regionLines);
    const same = renderFeedUpdate(second.cursor, editor, { key: 'agent:i1', header: 'Grok', body: 'AEROPINK-LISTO', partial: false });
    expect(same.write).toBe('');
    const repainted = repaintLive(second.cursor, { ...editor, cols: 30 });
    expect(repainted.write).toContain('AEROPINK-LISTO');
    expect(renderPrompt(createConsoleSurface().cursor, editor).write).not.toContain('\x1b[');
  });
});

describe('offline commands and history repair', () => {
  it('does not execute old instructions and keeps a pause ahead of an old resume', async () => {
    const decision = reviewOfflineUpdates([
      {},
      messageUpdate(1, '/pause'),
      messageUpdate(2, '/resume'),
      messageUpdate(3, 'haz esto ahora'),
      messageUpdate(4, '/status'),
      callbackUpdate(5, 'sel:s000000000001'),
    ]);
    expect(decision.pause).toBe(true);
    expect(decision.ignoredResume).toBe(true);
    expect(decision.discardedInstructions).toBe(1);
    expect(decision.discardedCommands).toBe(2);
    expect(decision.notices.join('\n')).toContain('queda en pausa');
    expect(decision.notices.join('\n')).toContain('no reactiva');
    expect(decision.notices.join('\n')).not.toContain('haz esto ahora');
    let offset = 4;
    const handled: number[] = [];
    const controller = new AbortController();
    await expect(pollTelegram({
      signal: controller.signal,
      readOffset: () => offset,
      writeOffset: (value) => {
        offset = value;
      },
      sleep: async () => undefined,
      getUpdates: async ({ timeout }) => timeout === 0 ? [messageUpdate(7, '/pause')] : [],
      reviewBacklog: async () => {
        throw new Error('review failed');
      },
      handle: async (update) => {
        handled.push((update as { update_id: number }).update_id);
      },
    })).rejects.toThrow(/review failed/);
    expect(offset).toBe(4);
    expect(handled).toEqual([]);
    const live = new AbortController();
    let polls = 0;
    await pollTelegram({
      signal: live.signal,
      readOffset: () => offset,
      writeOffset: (value) => {
        offset = value;
      },
      sleep: async () => undefined,
      getUpdates: async ({ timeout }) => {
        if (timeout === 0) {
          return [messageUpdate(7, '/pause')];
        }
        polls += 1;
        live.abort();
        return [];
      },
      reviewBacklog: (updates) => {
        expect(updates).toHaveLength(1);
      },
      handle: async (update) => {
        handled.push((update as { update_id: number }).update_id);
      },
    });
    expect(polls).toBe(1);
    expect(handled).toEqual([]);
    expect(offset).toBe(8);
    const stopping = new AbortController();
    const seenLive: number[] = [];
    await pollTelegram({
      signal: stopping.signal,
      readOffset: () => 0,
      writeOffset: () => undefined,
      sleep: async () => undefined,
      getUpdates: async ({ timeout }) => timeout === 0 ? [] : [messageUpdate(1, '/status'), messageUpdate(2, '/status')],
      handle: async (update) => {
        seenLive.push((update as { update_id: number }).update_id);
        stopping.abort();
      },
    });
    expect(seenLive).toEqual([1]);
  });

  it('repairs one truncated event only when the stored result is the same turn', () => {
    const { dir, remove } = tempDirectory();
    try {
      const file = path.join(dir, 'relay.sqlite');
      const opened = Store.open(file);
      opened.close();
      const raw = new DatabaseSync(file);
      raw.prepare(`UPDATE meta SET value = '2' WHERE key = 'schema_version'`).run();
      raw.close();
      const store = Store.open(file);
      expect(store.getMeta('schema_version')).toBe('3');
      const full = `${'A'.repeat(4000)}-elemento-100`;
      const id = 's000000009999';
      store.saveSession(session({ id, lastResult: full, lastResultAvailable: true, lastResultComplete: true }));
      store.appendEvent({
        id: 'e100',
        sessionId: id,
        instructionId: 'i100',
        turnId: 'i100',
        kind: 'agent',
        visibility: 'user',
        origin: 'agent',
        body: full.slice(0, 4000),
        createdAt: 20,
        sequence: 1,
        toolKey: null,
      });
      const dry = planHistoryRepair(store.getSession(id)!, store.listEvents(id));
      expect(dry).toMatchObject({ apply: true, reason: 'prefijo_del_ultimo_resultado', eventId: 'e100' });
      expect(store.listEvents(id)[0]?.body).toHaveLength(4000);
      expect(store.repairHistory(id).apply).toBe(true);
      expect(store.listEvents(id)[0]?.body).toBe(full);
      expect(store.listEvents(id)[0]?.complete).toBe(true);
      expect(store.repairHistory(id).reason).toBe('sin_corte_legacy');
      store.saveSession(session({ id: 's000000000008', lastResult: null, lastResultAvailable: false }));
      expect(store.repairHistory('s000000000008').reason).toBe('sin_resultado_util');
      expect(store.repairHistory('s000000000099').reason).toBe('sesion_ausente');
      store.appendEvent({
        id: 'e1',
        sessionId: 's000000000008',
        instructionId: 'ia',
        turnId: 'ia',
        kind: 'agent',
        visibility: 'user',
        origin: 'agent',
        body: 'A'.repeat(4000),
        createdAt: 1,
        sequence: 1,
        toolKey: null,
      });
      store.appendEvent({
        id: 'e2',
        sessionId: 's000000000008',
        instructionId: 'ib',
        turnId: 'ib',
        kind: 'agent',
        visibility: 'user',
        origin: 'agent',
        body: 'A'.repeat(4000),
        createdAt: 2,
        sequence: 2,
        toolKey: null,
      });
      store.saveSession(session({ id: 's000000000008', lastResult: `${'A'.repeat(4000)}extra`, lastResultAvailable: true }));
      expect(planHistoryRepair(store.getSession('s000000000008')!, store.listEvents('s000000000008')).reason).toBe('ambiguo');
      const shown = formatHistory({
        sessionId: id,
        project: 'relay',
        state: 'IDLE',
        model: null,
        events: [{ ...store.listEvents(id)[0]!, complete: false, incompleteReason: 'Respuesta incompleta (response_budget).' }],
      });
      expect(shown).toContain('response_budget');
      store.close();
    } finally {
      remove();
    }
  });
});

describe('draft retention', () => {
  it('keeps the editor draft while a remote answer is repainted', () => {
    const editor = { ...createEditor(40, 10), draft: 'borrador local' };
    const cursor = renderPrompt(createConsoleSurface(40, 10, true).cursor, editor).cursor;
    const painted = renderFeedUpdate(cursor, editor, { key: 'agent:i1', header: 'Grok', body: 'respuesta', partial: true });
    expect(painted.write).toContain('borrador local');
    expect(painted.write).toContain('respuesta');
    const next = renderFeedUpdate(painted.cursor, editor, { key: 'agent:i1', header: 'Grok', body: 'respuesta completa', partial: true });
    expect(next.write).toContain('borrador local');
    expect(editor.draft).toBe('borrador local');
  });
});
