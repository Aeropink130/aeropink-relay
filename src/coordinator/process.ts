import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import net from 'node:net';
import { createRelayContext } from '../app/context.js';
import { randomSecret, unprotectString } from '../security/dpapi.js';
import { restrictToCurrentUser } from '../security/acl.js';
import { createLogger, formatLogEvent } from '../security/logger.js';
import { pipeName, relayHome, relayPaths } from '../security/paths.js';
import { SessionGate } from '../sessions/gate.js';
import { applySessionEvent } from '../sessions/lifecycle.js';
import { sessionsPastReconnectGrace } from '../sessions/recover.js';
import { utf8Bytes } from '../shared/limits.js';
import { expirePermissions } from '../shared/permissions.js';
import { enqueueInstruction } from '../shared/submit.js';
import { isTerminal } from '../core/states.js';
import { Store } from '../storage/store.js';
import { createSendQueue, createTelegramClient } from '../telegram/api.js';
import { reviewOfflineUpdates } from '../telegram/offline.js';
import { handleTelegramUpdate } from '../telegram/dispatch.js';
import { pollTelegram } from '../telegram/poll.js';
import { consumeInbox, discardPending } from '../hooks/inbox.js';
import { encodeMessage, createFrameParser } from './frame.js';
import { processAlive, releaseLock, tryAcquireLock } from './lock.js';
import { CoordinatorService, type Peer } from './service.js';

const GRACE_MS = 20_000;

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    signal.addEventListener('abort', () => {
      clearTimeout(timer);
      resolve();
    }, { once: true });
  });
}

function loadOrCreateSecret(file: string): string {
  try {
    const current = readFileSync(file, 'utf8').trim();
    if (current.length >= 32) {
      return current;
    }
  } catch {
    // Create a new local IPC secret.
  }
  const secret = randomSecret();
  writeFileSync(file, secret, { encoding: 'utf8', flag: 'w' });
  return secret;
}

async function readToken(file: string): Promise<string | null> {
  try {
    return await unprotectString(readFileSync(file));
  } catch {
    return null;
  }
}

export async function runCoordinatorProcess(): Promise<number> {
  const home = relayHome();
  const paths = relayPaths(home);
  mkdirSync(paths.inbox, { recursive: true });
  mkdirSync(paths.discarded, { recursive: true });
  try {
    await restrictToCurrentUser(home);
  } catch {
    // Doctor reports the ACL failure. The process still starts for this user.
  }
  if (!tryAcquireLock(paths.lock, process.pid, { alive: processAlive })) {
    process.stdout.write('El coordinador ya está en ejecución.\n');
    return 0;
  }
  const logger = createLogger(paths.log);
  const store = Store.open(paths.database);
  store.recover(Date.now());
  const secret = loadOrCreateSecret(paths.ipcSecret);
  const gate = new SessionGate();
  const abort = new AbortController();
  const telegramQueue = createSendQueue();
  const deliver = async (token: string, chatId: string, text: string, buttons?: { text: string; data: string }[][], file?: { filename: string; body: string }): Promise<void> => {
    const client = createTelegramClient(token);
    try {
      if (file) {
        await client.sendDocument(chatId, file.filename, file.body, text);
        return;
      }
      await client.sendMessage(chatId, text, buttons);
    } catch (error) {
      logger.error(formatLogEvent('telegram_send_failed', {
        reason: error instanceof Error ? error.message : 'send_failed',
      }));
      if (!file && utf8Bytes(text) <= 4096) {
        return;
      }
      try {
        await client.sendMessage(chatId, 'La entrega de la respuesta quedó incompleta. El resultado sigue en la sesión. Relay no reenvía el contenido.');
      } catch (noticeError) {
        logger.error(formatLogEvent('telegram_send_failed', {
          reason: noticeError instanceof Error ? noticeError.message : 'incomplete_notice_failed',
        }));
      }
    }
  };
  const service = new CoordinatorService(
    store,
    secret,
    (text, buttons, file) => {
      void telegramQueue.run(async () => {
        const binding = store.getBinding();
        const token = await readToken(paths.token);
        if (!binding || !token) {
          return;
        }
        await deliver(token, binding.chatId, text, buttons, file);
      });
    },
    () => abort.abort(),
    (sessionId) => gate.releaseAll(sessionId),
    logger,
  );
  const context = createRelayContext({
    store,
    gate,
    delivery: {
      submit: (sessionId, instructionId, text, origin) => service.hub.request(sessionId, instructionId, {
        type: 'prompt',
        instructionId,
        text,
        origin: origin ?? 'telegram',
      }),
      cancel: (sessionId, instructionId) => service.hub.request(sessionId, instructionId, { type: 'cancel', instructionId }),
      configure: (sessionId, instructionId, value) => service.hub.request(sessionId, instructionId, {
        type: 'model_set',
        instructionId,
        value,
      }),
    },
  });
  service.setSharedRuntime({
    gateHeld: (sessionId) => gate.isHeld(sessionId),
    enqueue: (input) => enqueueInstruction(context, {
      origin: 'local',
      text: input.text,
      updateId: null,
      sessionId: input.sessionId,
      chatId: store.getBinding()?.chatId ?? 'local',
      kind: input.kind,
    }),
  });
  const server = net.createServer((socket) => {
    const peer: Peer = {
      send(message) {
        socket.write(encodeMessage(message));
      },
      close() {
        socket.destroy();
      },
    };
    let closed = false;
    const close = (): void => {
      if (closed) {
        return;
      }
      closed = true;
      service.onClose(peer);
    };
    service.addPeer(peer);
    socket.setEncoding('utf8');
    socket.on('data', createFrameParser((message) => service.onMessage(peer, message), close));
    socket.on('close', close);
    socket.on('error', close);
  });
  discardPending(paths.inbox, paths.discarded);
  const timer = setInterval(() => {
    const now = Date.now();
    for (const id of sessionsPastReconnectGrace(store.listSessions(), now, GRACE_MS)) {
      const session = store.getSession(id);
      if (!session || isTerminal(session.state)) {
        continue;
      }
      const next = applySessionEvent(session, { type: 'disconnected' }, now).session;
      store.saveSession({ ...next, awaitingReconnect: false });
    }
    consumeInbox(paths.inbox, paths.discarded, (raw) => service.applyInbox(raw));
    for (const row of expirePermissions(store.listPermissions(), now)) {
      if (row.state === 'expired') {
        const current = store.getPermission(row.id);
        if (current && current.state === 'pending') {
          store.savePermission(row);
        }
      }
    }
  }, 400);
  process.once('SIGINT', () => abort.abort());
  process.once('SIGBREAK', () => abort.abort());
  const poll = (async () => {
    while (!abort.signal.aborted) {
      const token = await readToken(paths.token);
      if (!token) {
        await sleep(1000, abort.signal);
        continue;
      }
      try {
        await pollTelegram({
          signal: abort.signal,
          sleep: (ms) => sleep(ms, abort.signal),
          readOffset: () => store.getOffset(),
          writeOffset: (offset) => store.setOffset(offset),
          getUpdates: (args) => createTelegramClient(token).getUpdates(args),
          reviewBacklog: async (updates) => {
            const decision = reviewOfflineUpdates(updates);
            if (decision.pause) {
              store.setPaused(true);
            }
            const binding = store.getBinding();
            if (!binding || decision.notices.length === 0) {
              return;
            }
            for (const notice of decision.notices) {
              await deliver(token, binding.chatId, notice);
            }
          },
          handle: async (update) => {
            const outgoing = await handleTelegramUpdate(context, update);
            for (const item of outgoing) {
              await telegramQueue.run(async () => {
                if (item.kind === 'message') {
                  await deliver(token, item.chatId, item.text, item.buttons, item.file);
                  return;
                }
                await createTelegramClient(token).answerCallbackQuery(item.callbackId, item.text);
              });
            }
          },
        });
      } catch (error) {
        logger.error(formatLogEvent('telegram_poll_failed', {
          reason: error instanceof Error ? error.message : 'poll_failed',
        }));
        await sleep(3000, abort.signal);
      }
    }
  })();
  const username = process.env.USERNAME || 'user';
  try {
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(pipeName(username), () => resolve());
    });
    logger.info('Coordinador en ejecución.');
    await new Promise<void>((resolve) => {
      abort.signal.addEventListener('abort', () => resolve(), { once: true });
    });
  } catch (error) {
    logger.error(error instanceof Error ? error.message : 'No se pudo abrir el canal local.');
    return 1;
  } finally {
    clearInterval(timer);
    abort.abort();
    server.close();
    await poll.catch(() => undefined);
    for (const session of store.listSessions()) {
      if (!isTerminal(session.state)) {
        store.saveSession(applySessionEvent(session, { type: 'disconnected' }, Date.now()).session);
      }
    }
    store.close();
    releaseLock(paths.lock, process.pid);
  }
  return 0;
}
