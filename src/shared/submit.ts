import type { RelayContext } from '../app/context.js';
import { applySessionEvent } from '../sessions/lifecycle.js';
import { decidePrompt, decideStop } from '../sessions/route.js';
import type { DeliveryResult, InstructionRecord, SessionRecord } from '../sessions/types.js';
import { validateInstruction } from '../security/instruction.js';
import { PROMPT_RATE } from '../security/rate-limit.js';
import { formatNotice, reasonText, type Outgoing } from '../telegram/format.js';
import { annotateInstruction } from './instructions.js';
import { decideSharedPrompt, decideSharedStop } from './routing.js';
import { userEvent } from './events.js';
import type { InstructionOrigin } from './instructions.js';

function send(chatId: string, text: string): Outgoing {
  return { kind: 'message', chatId, text };
}

async function awaitDelivery(work: Promise<DeliveryResult>, ms: number): Promise<DeliveryResult> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      work,
      new Promise<DeliveryResult>((resolve) => {
        timer = setTimeout(() => resolve({ disposition: 'uncertain', reason: 'timeout' }), ms);
      }),
    ]);
  } catch {
    return { disposition: 'uncertain', reason: 'delivery_error' };
  } finally {
    if (timer) {
      clearTimeout(timer);
    }
  }
}

function targetOf(session: SessionRecord) {
  return {
    id: session.id,
    mode: session.mode,
    state: session.state,
    remoteEnabled: session.remoteEnabled,
    connected: session.connected,
  };
}

function settle(ctx: RelayContext, chatId: string, instructionId: string, sessionId: string, result: DeliveryResult, acceptedNotice: string): Outgoing[] {
  const current = ctx.instruction(instructionId);
  if (!current || current.state !== 'sending') {
    return [];
  }
  const session = ctx.sessions().find((item) => item.id === sessionId) ?? null;
  if (result.disposition === 'accepted') {
    const tracked = annotateInstruction(current);
    if (session && acceptedNotice === 'Instrucción aceptada.') {
      ctx.saveSession(applySessionEvent(session, { type: 'prompt_accepted' }, ctx.now()).session);
    }
    ctx.saveInstruction({
      ...tracked,
      state: 'accepted',
      deliveryState: 'accepted',
      executionState: acceptedNotice === 'Instrucción aceptada.' ? 'running' : tracked.executionState ?? 'none',
      reason: null,
      updatedAt: ctx.now(),
    });
    const project = session?.project ?? 'relay';
    return [send(chatId, formatNotice({ title: acceptedNotice, project, state: acceptedNotice === 'Instrucción aceptada.' ? 'RUNNING' : session?.state ?? 'UNKNOWN' }))];
  }
  if (result.disposition === 'rejected') {
    ctx.release(sessionId, instructionId);
    ctx.saveInstruction({
      ...annotateInstruction(current),
      state: 'rejected',
      deliveryState: 'rejected',
      executionState: 'none',
      reason: result.reason ?? 'rejected',
      updatedAt: ctx.now(),
    });
    return [send(chatId, formatNotice({
      title: 'Instrucción rechazada',
      project: session?.project ?? 'relay',
      state: session?.state ?? 'UNKNOWN',
      detail: result.reason ?? 'rechazada',
    }))];
  }
  if (session) {
    ctx.saveSession(applySessionEvent(session, { type: 'signal_lost' }, ctx.now()).session);
  }
  ctx.saveInstruction({
    ...annotateInstruction(current),
    state: 'uncertain',
    deliveryState: 'uncertain',
    reason: result.reason ?? 'uncertain',
    updatedAt: ctx.now(),
  });
  return [send(chatId, formatNotice({
    title: 'Entrega no confirmada',
    project: session?.project ?? 'relay',
    state: 'UNKNOWN',
    detail: 'Relay no reenviará la instrucción.',
  }))];
}

export interface EnqueueResult {
  outgoing: Outgoing[];
  delivery: DeliveryResult | null;
  sessionId: string | null;
  instructionId: string | null;
}

export async function enqueueInstruction(ctx: RelayContext, input: {
  origin: InstructionOrigin;
  text: string;
  updateId: number | null;
  sessionId: string | null;
  chatId: string;
  kind: 'prompt' | 'cancel';
}): Promise<EnqueueResult> {
  const sessions = ctx.sessions().map(targetOf);
  const decision = input.kind === 'cancel'
    ? input.origin === 'local'
      ? decideSharedStop({ sessionId: input.sessionId, sessions })
      : decideStop({ selectedId: ctx.selection(), sessions })
    : input.origin === 'local'
      ? decideSharedPrompt({
        sessionId: input.sessionId,
        sessions,
        instruction: validateInstruction(input.text),
        gateHeld: input.sessionId ? ctx.gateHeld(input.sessionId) : false,
      })
      : decidePrompt({
        paused: ctx.paused(),
        selectedId: ctx.selection(),
        sessions,
        instruction: validateInstruction(input.text),
        gateHeld: ctx.selection() ? ctx.gateHeld(ctx.selection() ?? '') : false,
      });
  if (!decision.ok) {
    const session = ctx.sessions().find((item) => item.id === (input.origin === 'local' ? input.sessionId : ctx.selection()));
    return {
      outgoing: [send(input.chatId, input.kind === 'cancel' && input.origin === 'telegram'
        ? reasonText(decision.reason, decision.detail)
        : formatNotice({
          title: input.kind === 'cancel' ? 'Interrupción rechazada' : 'Instrucción rechazada',
          project: session?.project ?? 'relay',
          state: session?.state ?? 'UNKNOWN',
          detail: reasonText(decision.reason, decision.detail),
        }))],
      delivery: { disposition: 'rejected', reason: decision.reason },
      sessionId: input.sessionId,
      instructionId: null,
    };
  }
  if (input.kind === 'prompt' && input.origin === 'local' && !ctx.allow(`prompt:${decision.sessionId}`, PROMPT_RATE)) {
    return {
      outgoing: [send(input.chatId, reasonText('rate_limited'))],
      delivery: { disposition: 'rejected', reason: 'rate_limited' },
      sessionId: decision.sessionId,
      instructionId: null,
    };
  }
  const now = ctx.now();
  const instruction: InstructionRecord = annotateInstruction({
    id: ctx.createId('i'),
    sessionId: decision.sessionId,
    updateId: input.updateId,
    body: input.kind === 'cancel' ? '[stop]' : decision.text,
    state: 'queued',
    reason: null,
    createdAt: now,
    updatedAt: now,
    origin: input.origin,
    receivedAt: now,
    deliveryState: 'pending',
    executionState: 'none',
  });
  ctx.saveInstruction(instruction);
  if (input.kind === 'prompt' && !ctx.tryAcquire(decision.sessionId, instruction.id)) {
    ctx.saveInstruction({
      ...instruction,
      state: 'rejected',
      deliveryState: 'rejected',
      executionState: 'none',
      reason: 'busy',
      updatedAt: ctx.now(),
    });
    return {
      outgoing: [send(input.chatId, reasonText('busy'))],
      delivery: { disposition: 'rejected', reason: 'busy' },
      sessionId: decision.sessionId,
      instructionId: instruction.id,
    };
  }
  ctx.saveInstruction({ ...instruction, state: 'sending', deliveryState: 'pending', updatedAt: ctx.now() });
  const result = input.kind === 'cancel'
    ? await awaitDelivery(ctx.cancel(decision.sessionId, instruction.id), 10_000)
    : await awaitDelivery(ctx.submit(decision.sessionId, instruction.id, decision.text, input.origin), 10_000);
  const notice = input.kind === 'cancel' ? 'Interrupción solicitada.' : 'Instrucción aceptada.';
  const outgoing = settle(ctx, input.chatId, instruction.id, decision.sessionId, result, notice);
  if (result.disposition === 'accepted' && input.kind === 'prompt') {
    ctx.appendEvent(userEvent({
      id: ctx.createId('e'),
      sessionId: decision.sessionId,
      instructionId: instruction.id,
      origin: input.origin,
      body: decision.text,
      createdAt: ctx.now(),
      sequence: ctx.nextSequence(decision.sessionId),
    }));
  }
  if (result.disposition === 'accepted' && input.kind === 'cancel') {
    const saved = ctx.instruction(instruction.id);
    if (saved) {
      ctx.saveInstruction({ ...annotateInstruction(saved), executionState: 'cancel_requested', updatedAt: ctx.now() });
    }
  }
  return { outgoing, delivery: result, sessionId: decision.sessionId, instructionId: instruction.id };
}
