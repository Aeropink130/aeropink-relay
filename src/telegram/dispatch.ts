import type { RelayContext } from '../app/context.js';
import type { DeliveryResult } from '../sessions/types.js';
import { planModelChange } from '../shared/models.js';
import { REMOTE_APPROVAL_ENABLED } from '../shared/audit.js';
import { applyPermissionResolution, parsePermissionCallback, permissionForCallback } from '../shared/permissions.js';
import { enqueueInstruction } from '../shared/submit.js';
import { authorizeActor, isPrivateUserChat } from '../security/authorize.js';
import { checkPairing, MAX_PAIRING_FAILURES } from '../security/pairing.js';
import { PROMPT_RATE, UPDATE_RATE } from '../security/rate-limit.js';
import { isSessionId } from '../core/ids.js';
import { aggregateUsage } from '../usage/aggregate.js';
import { actorOf, parseCommand, parseIncoming, type IncomingUpdate } from './parse.js';
import { deliverResult, formatSessions, formatUsage, reasonText, type Outgoing } from './format.js';

const HELP = [
  'Aeropink Relay',
  '/status — estado local',
  '/sessions — sesiones',
  '/select — elegir sesión',
  '/prompt — instrucción remota',
  '/result — último resultado',
  '/stop — interrumpir turno ACP',
  '/usage — consumo reportado',
  '/model — modelos anunciados por el agente',
  '/pause — pausar control remoto',
  '/resume — reanudar control remoto',
  'Un mensaje de texto equivale a /prompt solo si el control remoto de la sesión ACP está habilitado.',
].join('\n');

function send(chatId: string, text: string, buttons?: { text: string; data: string }[][]): Outgoing {
  return buttons && buttons.length > 0 ? { kind: 'message', chatId, text, buttons } : { kind: 'message', chatId, text };
}

function answer(callbackId: string, text: string): Outgoing {
  return { kind: 'callback', callbackId, text };
}

export async function awaitDelivery(work: Promise<DeliveryResult>, ms: number): Promise<DeliveryResult> {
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

async function runPrompt(ctx: RelayContext, chatId: string, updateId: number, text: string): Promise<Outgoing[]> {
  if (!ctx.allow(`prompt:${chatId}`, PROMPT_RATE)) {
    return [send(chatId, reasonText('rate_limited'))];
  }
  const result = await enqueueInstruction(ctx, {
    origin: 'telegram',
    text,
    updateId,
    sessionId: null,
    chatId,
    kind: 'prompt',
  });
  return result.outgoing;
}

async function runStop(ctx: RelayContext, chatId: string, updateId: number): Promise<Outgoing[]> {
  const result = await enqueueInstruction(ctx, {
    origin: 'telegram',
    text: '',
    updateId,
    sessionId: null,
    chatId,
    kind: 'cancel',
  });
  return result.outgoing;
}

function handlePairing(ctx: RelayContext, update: IncomingUpdate, code: string): Outgoing[] {
  if (update.kind !== 'message' || !update.chatId || !update.userId || !isPrivateUserChat(actorOf(update))) {
    return update.kind === 'message' && update.chatId ? [send(update.chatId, 'Código inválido o expirado.')] : [];
  }
  const record = ctx.pairing();
  const check = checkPairing(record, code, ctx.now());
  if (!check.ok) {
    if (record && check.reason === 'mismatch') {
      const failures = ctx.recordPairingFailure();
      if (failures >= MAX_PAIRING_FAILURES) {
        ctx.clearPairing();
      }
    }
    if (check.reason === 'expired' || check.reason === 'locked') {
      ctx.clearPairing();
    }
    return [send(update.chatId, 'Código inválido o expirado.')];
  }
  const bot = ctx.pendingBot();
  if (!bot || !update.userId) {
    return [send(update.chatId, 'La verificación del bot no está disponible.')];
  }
  ctx.setBinding({
    botId: bot.id,
    botUsername: bot.username,
    userId: update.userId,
    chatId: update.chatId,
  });
  ctx.clearPairing();
  return [send(update.chatId, `Vinculación completada con @${bot.username}.\n${HELP}`)];
}

async function handleCommand(ctx: RelayContext, update: Extract<IncomingUpdate, { kind: 'message' }>, name: string, args: string): Promise<Outgoing[]> {
  const chatId = update.chatId ?? '';
  switch (name) {
    case 'start':
      return [send(chatId, `Aeropink Relay está vinculado.\n${HELP}`)];
    case 'help':
      return [send(chatId, HELP)];
    case 'status': {
      const sessions = ctx.sessions();
      const lines = [
        'Estado',
        `Control remoto: ${ctx.paused() ? 'en pausa' : 'activo'}`,
        `Selección: ${ctx.selection() ?? 'ninguna'}`,
        `Sesiones: ${sessions.length}`,
      ];
      for (const state of ['STARTING', 'IDLE', 'RUNNING', 'WAITING_PERMISSION', 'UNKNOWN'] as const) {
        const count = sessions.filter((session) => session.state === state).length;
        if (count > 0) {
          lines.push(`${state}: ${count}`);
        }
      }
      return [send(chatId, lines.join('\n'))];
    }
    case 'sessions': {
      const view = formatSessions(ctx.sessions());
      return [send(chatId, view.text, view.buttons)];
    }
    case 'select': {
      if (!isSessionId(args) || !ctx.sessions().some((session) => session.id === args)) {
        return [send(chatId, 'Selecciona una sesión de la lista.')];
      }
      ctx.select(args);
      return [send(chatId, `Sesión seleccionada: ${args}`)];
    }
    case 'prompt':
      return runPrompt(ctx, chatId, update.updateId, args);
    case 'result': {
      const selected = ctx.sessions().find((session) => session.id === ctx.selection());
      if (!selected) {
        return [send(chatId, reasonText('not_selected'))];
      }
      const delivered = deliverResult(selected);
      return [{ kind: 'message', chatId, text: delivered.text, ...(delivered.file ? { file: delivered.file } : {}) }];
    }
    case 'stop':
      return runStop(ctx, chatId, update.updateId);
    case 'model': {
      const selected = ctx.sessions().find((session) => session.id === ctx.selection());
      if (!selected) {
        return [send(chatId, reasonText('not_selected'))];
      }
      const plan = planModelChange(args, ctx.configOptions(selected.id));
      if (plan.action === 'show') {
        return [send(chatId, plan.lines.join('\n'))];
      }
      if (plan.action === 'unavailable') {
        return [send(chatId, 'Modelos: no disponibles. El agente no anunció opciones estructuradas.')];
      }
      if (plan.action === 'reject') {
        return [send(chatId, plan.message)];
      }
      if (ctx.gateHeld(selected.id)) {
        return [send(chatId, reasonText('busy'))];
      }
      const delivered = await ctx.requestModel(selected.id, plan.value);
      return [send(chatId, delivered.disposition === 'accepted'
        ? `Modelo solicitado: ${plan.value}. Estas cifras no son consumo facturable.`
        : 'El agente no confirmó el cambio de modelo.')];
    }
    case 'usage':
      return [send(chatId, formatUsage(aggregateUsage(ctx.usage())))];
    case 'pause':
      ctx.setPaused(true);
      return [send(chatId, 'Control remoto en pausa.')];
    case 'resume':
      ctx.setPaused(false);
      return [send(chatId, 'Pausa retirada. Las sesiones sin control remoto explícito siguen cerradas.')];
    default:
      return [send(chatId, 'Comando no disponible.')];
  }
}

function handlePermission(ctx: RelayContext, update: Extract<IncomingUpdate, { kind: 'callback' }>, parsed: { id: string; index: number }): Outgoing[] {
  const request = ctx.permission(parsed.id);
  const option = request?.options[parsed.index] ?? null;
  const resolution = permissionForCallback({
    request,
    claimedSessionId: request?.sessionId ?? null,
    optionId: option?.optionId ?? null,
    now: ctx.now(),
    actorAuthorized: true,
    remoteApprovalEnabled: REMOTE_APPROVAL_ENABLED,
  });
  if (request) {
    const next = applyPermissionResolution(request, resolution, ctx.now());
    ctx.savePermission(next.state === request.state && next.reason === request.reason ? request : next);
  }
  if (!resolution.ok) {
    return [answer(update.callbackId, 'La solicitud ya no admite esa autorización.')];
  }
  return [answer(update.callbackId, resolution.outcome === 'cancelled' ? 'Denegado.' : 'Registrado.')];
}

function handleCallback(ctx: RelayContext, update: Extract<IncomingUpdate, { kind: 'callback' }>): Outgoing[] {
  const permission = parsePermissionCallback(update.data);
  if (permission) {
    return handlePermission(ctx, update, permission);
  }
  const match = /^sel:(s[0-9a-f]{12})$/.exec(update.data);
  const sessionId = match?.[1];
  if (!sessionId || !ctx.sessions().some((session) => session.id === sessionId)) {
    return [answer(update.callbackId, 'Sesión no disponible.')];
  }
  ctx.select(sessionId);
  return [answer(update.callbackId, 'Sesión seleccionada.'), send(update.chatId ?? '', `Sesión seleccionada: ${sessionId}`)];
}

export async function handleTelegramUpdate(ctx: RelayContext, raw: unknown): Promise<Outgoing[]> {
  const update = parseIncoming(raw);
  if (!update) {
    return [];
  }
  if (!ctx.markSeen(update.updateId)) {
    return [];
  }
  const actor = actorOf(update);
  const rateKey = `updates:${actor.userId ?? 'anonymous'}`;
  if (!ctx.allow(rateKey, UPDATE_RATE)) {
    if (update.kind === 'callback') {
      return [answer(update.callbackId, 'Demasiadas solicitudes.')];
    }
    if (actor.chatType === 'private' && actor.chatId) {
      return [send(actor.chatId, 'Demasiadas solicitudes. Espera un momento.')];
    }
    return [];
  }
  const binding = ctx.binding();
  if (update.kind === 'callback') {
    if (!authorizeActor(binding, actor).ok || !update.chatId) {
      return [answer(update.callbackId, 'No autorizado.')];
    }
    return handleCallback(ctx, update);
  }
  if (actor.chatType !== 'private' || !actor.chatId) {
    return [];
  }
  const command = update.text ? parseCommand(update.text) : null;
  if (!binding) {
    if (command?.name === 'start' && command.args.length > 0) {
      return handlePairing(ctx, update, command.args);
    }
    return [send(actor.chatId, 'Relay no está vinculado.')];
  }
  if (!authorizeActor(binding, actor).ok) {
    return [send(actor.chatId, 'No autorizado.')];
  }
  if (!update.text) {
    return [];
  }
  if (command) {
    return handleCommand(ctx, update, command.name, command.args);
  }
  return runPrompt(ctx, actor.chatId, update.updateId, update.text);
}
