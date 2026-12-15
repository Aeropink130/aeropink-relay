export interface Binding {
  botId: string;
  botUsername: string;
  userId: string;
  chatId: string;
}

export interface Actor {
  userId: string | null;
  chatId: string | null;
  chatType: string | null;
}

export type Authorization =
  | { ok: true }
  | { ok: false; reason: 'unbound' | 'missing_actor' | 'not_private' | 'user_mismatch' | 'chat_mismatch' };

export function authorizeActor(binding: Binding | null, actor: Actor): Authorization {
  if (!binding) {
    return { ok: false, reason: 'unbound' };
  }
  if (!actor.userId || !actor.chatId || !actor.chatType) {
    return { ok: false, reason: 'missing_actor' };
  }
  if (actor.chatType !== 'private') {
    return { ok: false, reason: 'not_private' };
  }
  if (actor.userId !== binding.userId) {
    return { ok: false, reason: 'user_mismatch' };
  }
  if (actor.chatId !== binding.chatId) {
    return { ok: false, reason: 'chat_mismatch' };
  }
  return { ok: true };
}

export function isPrivateUserChat(actor: Actor): boolean {
  return actor.chatType === 'private' && actor.userId !== null && actor.chatId !== null && actor.userId === actor.chatId;
}
