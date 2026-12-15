export interface IncomingMessage {
  kind: 'message';
  updateId: number;
  text: string | null;
  userId: string | null;
  chatId: string | null;
  chatType: string | null;
}

export interface IncomingCallback {
  kind: 'callback';
  updateId: number;
  callbackId: string;
  data: string;
  userId: string | null;
  chatId: string | null;
  chatType: string | null;
}

export type IncomingUpdate = IncomingMessage | IncomingCallback;

export interface Command {
  name: string;
  args: string;
}

function snowflake(value: unknown): string | null {
  if (typeof value === 'string' && /^[0-9]{1,20}$/.test(value)) {
    return value;
  }
  if (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0) {
    return String(value);
  }
  return null;
}

function record(value: unknown): Record<string, unknown> | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return null;
  }
  return value as Record<string, unknown>;
}

export function parseIncoming(value: unknown): IncomingUpdate | null {
  const update = record(value);
  if (!update || typeof update.update_id !== 'number' || !Number.isSafeInteger(update.update_id) || update.update_id < 0) {
    return null;
  }
  const message = record(update.message);
  if (message) {
    const from = record(message.from);
    const chat = record(message.chat);
    return {
      kind: 'message',
      updateId: update.update_id,
      text: typeof message.text === 'string' ? message.text : null,
      userId: snowflake(from?.id),
      chatId: snowflake(chat?.id),
      chatType: typeof chat?.type === 'string' ? chat.type : null,
    };
  }
  const callback = record(update.callback_query);
  if (!callback || typeof callback.id !== 'string' || callback.id.length === 0 || callback.id.length > 200) {
    return null;
  }
  const from = record(callback.from);
  const messageRecord = record(callback.message);
  const chat = record(messageRecord?.chat);
  return {
    kind: 'callback',
    updateId: update.update_id,
    callbackId: callback.id,
    data: typeof callback.data === 'string' ? callback.data : '',
    userId: snowflake(from?.id),
    chatId: snowflake(chat?.id),
    chatType: typeof chat?.type === 'string' ? chat.type : null,
  };
}

export function parseCommand(text: string): Command | null {
  const match = /^\/([a-z0-9_]+)(?:@[A-Za-z0-9_]+)?(?:\s+([\s\S]*))?$/i.exec(text.trim());
  if (!match) {
    return null;
  }
  return {
    name: (match[1] ?? '').toLowerCase(),
    args: (match[2] ?? '').trim(),
  };
}

export function actorOf(update: IncomingUpdate): { userId: string | null; chatId: string | null; chatType: string | null } {
  return { userId: update.userId, chatId: update.chatId, chatType: update.chatType };
}
