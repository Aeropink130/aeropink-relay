import { redactError } from '../security/redact.js';
import { boundUnits } from '../shared/limits.js';
import type { Button } from './format.js';
import { splitTelegramText } from './format.js';

export interface TelegramIdentity {
  id: string;
  username: string;
  isBot: boolean;
}

export class TelegramRequestError extends Error {
  constructor(
    message: string,
    readonly status: number | undefined,
    readonly retryAfterSeconds: number | undefined,
  ) {
    super(message);
    this.name = 'TelegramRequestError';
  }
}

export interface TelegramTransport {
  getMe(): Promise<TelegramIdentity>;
  getUpdates(args: { offset: number; timeout: number; signal?: AbortSignal }): Promise<unknown[]>;
  sendMessage(chatId: string, text: string, buttons?: Button[][]): Promise<void>;
  sendDocument(chatId: string, filename: string, body: string, caption: string): Promise<void>;
  answerCallbackQuery(callbackId: string, text: string): Promise<void>;
}

export function createSendQueue(): { run<T>(work: () => Promise<T>): Promise<T> } {
  let chain: Promise<unknown> = Promise.resolve();
  return {
    run(work) {
      const result = chain.then(work, work);
      chain = result.then(() => undefined, () => undefined);
      return result;
    },
  };
}

type FetchLike = typeof fetch;

function identityOf(value: unknown): TelegramIdentity {
  if (!value || typeof value !== 'object') {
    throw new TelegramRequestError('Respuesta getMe inválida.', undefined, undefined);
  }
  const record = value as { id?: unknown; username?: unknown; is_bot?: unknown };
  const id = typeof record.id === 'number' && Number.isSafeInteger(record.id) ? String(record.id) : null;
  if (!id || record.is_bot !== true || typeof record.username !== 'string' || record.username.length === 0) {
    throw new TelegramRequestError('El token no pertenece a un bot utilizable.', undefined, undefined);
  }
  return { id, username: record.username, isBot: true };
}

export function createTelegramClient(token: string, fetchImpl: FetchLike = fetch): TelegramTransport {
  const call = async (method: string, body: unknown, timeoutMs: number, signal?: AbortSignal): Promise<unknown> => {
    let response: Response;
    try {
      response = await fetchImpl(`https://api.telegram.org/bot${token}/${method}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
        signal: signal ?? AbortSignal.timeout(timeoutMs),
      });
    } catch (error) {
      throw new TelegramRequestError(redactError(token, error), undefined, undefined);
    }
    const raw = await response.text();
    let payload: unknown;
    try {
      payload = JSON.parse(raw);
    } catch {
      throw new TelegramRequestError('Respuesta de Telegram ilegible.', response.status, undefined);
    }
    const record = payload as { ok?: unknown; result?: unknown; description?: unknown; error_code?: unknown; parameters?: { retry_after?: unknown } };
    if (record.ok !== true) {
      const retry = record.parameters && typeof record.parameters.retry_after === 'number' ? record.parameters.retry_after : undefined;
      const description = typeof record.description === 'string' ? record.description : 'Error de Telegram';
      throw new TelegramRequestError(redactError(token, new Error(description)), typeof record.error_code === 'number' ? record.error_code : response.status, retry);
    }
    return record.result;
  };

  const callReliable = async (method: string, body: unknown, timeoutMs: number): Promise<unknown> => {
    try {
      return await call(method, body, timeoutMs);
    } catch (error) {
      if (!(error instanceof TelegramRequestError) || (error.status !== 429 && error.retryAfterSeconds === undefined)) {
        throw error;
      }
      const wait = Math.max(0, error.retryAfterSeconds ?? 1) * 1000;
      await new Promise((resolve) => setTimeout(resolve, wait));
      return call(method, body, timeoutMs);
    }
  };

  const postForm = async (method: string, form: FormData): Promise<unknown> => {
    let response: Response;
    try {
      response = await fetchImpl(`https://api.telegram.org/bot${token}/${method}`, {
        method: 'POST',
        body: form,
        signal: AbortSignal.timeout(15000),
      });
    } catch (error) {
      throw new TelegramRequestError(redactError(token, error), undefined, undefined);
    }
    const raw = await response.text();
    let payload: unknown;
    try {
      payload = JSON.parse(raw);
    } catch {
      throw new TelegramRequestError('Respuesta de Telegram ilegible.', response.status, undefined);
    }
    const record = payload as { ok?: unknown; result?: unknown; description?: unknown; error_code?: unknown; parameters?: { retry_after?: unknown } };
    if (record.ok !== true) {
      const retry = record.parameters && typeof record.parameters.retry_after === 'number' ? record.parameters.retry_after : undefined;
      const description = typeof record.description === 'string' ? record.description : 'Error de Telegram';
      throw new TelegramRequestError(redactError(token, new Error(description)), typeof record.error_code === 'number' ? record.error_code : response.status, retry);
    }
    return record.result;
  };

  return {
    async getMe() {
      return identityOf(await call('getMe', {}, 15000));
    },
    async getUpdates(args) {
      const result = await call('getUpdates', {
        offset: args.offset,
        timeout: args.timeout,
        limit: 50,
        allowed_updates: ['message', 'callback_query'],
      }, args.timeout === 0 ? 15000 : 40000, args.signal);
      return Array.isArray(result) ? result : [];
    },
    async sendMessage(chatId, text, buttons) {
      const parts = splitTelegramText(text);
      for (const [index, part] of parts.entries()) {
        await callReliable('sendMessage', {
          chat_id: chatId,
          text: part,
          link_preview_options: { is_disabled: true },
          ...(index === 0 && buttons && buttons.length > 0 ? { reply_markup: { inline_keyboard: buttons.map(row => row.map(button => ({ text: button.text, callback_data: button.data }))) } } : {}),
        }, 15000);
      }
    },
    async sendDocument(chatId, filename, body, caption) {
      const safeName = filename.replace(/[^\w.-]+/g, '_').slice(0, 80) || 'resultado.txt';
      const form = new FormData();
      form.set('chat_id', chatId);
      form.set('document', new Blob([body], { type: 'text/plain;charset=utf-8' }), safeName);
      form.set('caption', boundUnits(caption, 1024).text);
      try {
        await postForm('sendDocument', form);
      } catch (error) {
        if (!(error instanceof TelegramRequestError) || (error.status !== 429 && error.retryAfterSeconds === undefined)) {
          throw error;
        }
        const wait = Math.max(0, error.retryAfterSeconds ?? 1) * 1000;
        await new Promise((resolve) => setTimeout(resolve, wait));
        const again = new FormData();
        again.set('chat_id', chatId);
        again.set('document', new Blob([body], { type: 'text/plain;charset=utf-8' }), safeName);
        again.set('caption', boundUnits(caption, 1024).text);
        await postForm('sendDocument', again);
      }
    },
    async answerCallbackQuery(callbackId, text) {
      await call('answerCallbackQuery', { callback_query_id: callbackId, text: boundUnits(text, 180).text }, 15000);
    },
  };
}
