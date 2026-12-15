import { createHash } from 'node:crypto';
import type { PermissionOption, PermissionRequestView } from '../acp/updates.js';
import { REMOTE_APPROVAL_ENABLED } from './audit.js';

export const PERMISSION_TTL_MS = 120_000;
export const MAX_CALLBACK_BYTES = 64;

export type PermissionState = 'pending' | 'denied' | 'approved' | 'expired' | 'rejected';

export interface StoredPermission {
  id: string;
  sessionId: string;
  toolCallId: string | null;
  title: string | null;
  kind: string | null;
  path: string | null;
  options: PermissionOption[];
  state: PermissionState;
  decisionOptionId: string | null;
  reason: string | null;
  createdAt: number;
  expiresAt: number;
  resolvedAt: number | null;
}

export type PermissionResolution =
  | { ok: true; outcome: 'cancelled' }
  | { ok: true; outcome: 'selected'; optionId: string; kind: PermissionOption['kind'] }
  | { ok: false; reason: 'missing' | 'unauthorized' | 'other_session' | 'already_resolved' | 'expired' | 'unknown_option' | 'global_not_allowed' | 'remote_approval_blocked' | 'unsupported_option' };

export function permissionCallbackData(id: string, index: number): string {
  return `prm:${id}:${index}`;
}

export function parsePermissionCallback(data: string): { id: string; index: number } | null {
  const match = /^prm:(p[0-9a-f]{12}):(\d{1,2})$/.exec(data);
  if (!match?.[1] || !match[2]) {
    return null;
  }
  if (Buffer.byteLength(data) > MAX_CALLBACK_BYTES) {
    return null;
  }
  return { id: match[1], index: Number(match[2]) };
}

export function createBlockedPermission(input: {
  id: string;
  sessionId: string;
  view: PermissionRequestView;
  now: number;
}): StoredPermission {
  return {
    id: input.id,
    sessionId: input.sessionId,
    toolCallId: input.view.toolCallId,
    title: input.view.title,
    kind: input.view.kind,
    path: input.view.path,
    options: input.view.options,
    state: 'denied',
    decisionOptionId: null,
    reason: 'remote_approval_blocked',
    createdAt: input.now,
    expiresAt: input.now + PERMISSION_TTL_MS,
    resolvedAt: input.now,
  };
}

export function permissionForCallback(input: {
  request: StoredPermission | null;
  claimedSessionId: string | null;
  optionId: string | null;
  now: number;
  actorAuthorized: boolean;
  remoteApprovalEnabled?: boolean;
}): PermissionResolution {
  if (input.claimedSessionId && input.request && input.claimedSessionId !== input.request.sessionId) {
    return { ok: false, reason: 'other_session' };
  }
  return resolvePermission({
    request: input.request,
    sessionId: input.request?.sessionId ?? input.claimedSessionId ?? '',
    optionId: input.optionId,
    now: input.now,
    actorAuthorized: input.actorAuthorized,
    ...(input.remoteApprovalEnabled === undefined ? {} : { remoteApprovalEnabled: input.remoteApprovalEnabled }),
  });
}

export function permissionButtons(request: StoredPermission, enabled: boolean): { text: string; data: string }[][] {
  if (!enabled || request.state !== 'pending') {
    return [];
  }
  const rows: { text: string; data: string }[][] = [];
  request.options.forEach((option, index) => {
    if (option.kind === 'allow_once' || option.kind === 'reject_once') {
      const data = permissionCallbackData(request.id, index);
      if (Buffer.byteLength(data) <= MAX_CALLBACK_BYTES) {
        rows.push([{ text: option.name, data }]);
      }
    }
  });
  return rows;
}

export function resolvePermission(input: {
  request: StoredPermission | null;
  sessionId: string;
  optionId: string | null;
  now: number;
  actorAuthorized: boolean;
  remoteApprovalEnabled?: boolean;
}): PermissionResolution {
  const enabled = input.remoteApprovalEnabled ?? REMOTE_APPROVAL_ENABLED;
  if (!input.actorAuthorized) {
    return { ok: false, reason: 'unauthorized' };
  }
  if (!input.request) {
    return { ok: false, reason: 'missing' };
  }
  if (input.request.sessionId !== input.sessionId) {
    return { ok: false, reason: 'other_session' };
  }
  if (input.request.state !== 'pending') {
    return { ok: false, reason: 'already_resolved' };
  }
  if (input.now >= input.request.expiresAt) {
    return { ok: false, reason: 'expired' };
  }
  if (input.optionId === null) {
    return { ok: true, outcome: 'cancelled' };
  }
  const option = input.request.options.find((item) => item.optionId === input.optionId);
  if (!option) {
    return { ok: false, reason: 'unknown_option' };
  }
  if (option.kind === 'allow_always') {
    return { ok: false, reason: 'global_not_allowed' };
  }
  if (option.kind === 'allow_once') {
    if (!enabled) {
      return { ok: false, reason: 'remote_approval_blocked' };
    }
    return { ok: true, outcome: 'selected', optionId: option.optionId, kind: option.kind };
  }
  if (option.kind === 'reject_once' || option.kind === 'reject_always') {
    if (option.kind === 'reject_always') {
      return { ok: false, reason: 'global_not_allowed' };
    }
    return { ok: true, outcome: 'selected', optionId: option.optionId, kind: option.kind };
  }
  return { ok: false, reason: 'unsupported_option' };
}

export function applyPermissionResolution(request: StoredPermission, resolution: PermissionResolution, now: number): StoredPermission {
  if (!resolution.ok) {
    if (resolution.reason === 'expired' && request.state === 'pending') {
      return { ...request, state: 'expired', reason: 'expired', resolvedAt: now };
    }
    if (resolution.reason === 'remote_approval_blocked' && request.state === 'pending') {
      return { ...request, state: 'denied', reason: 'remote_approval_blocked', resolvedAt: now };
    }
    return request;
  }
  if (request.state !== 'pending') {
    return request;
  }
  if (resolution.outcome === 'cancelled') {
    return { ...request, state: 'denied', reason: 'denied', resolvedAt: now };
  }
  if (resolution.kind === 'allow_once') {
    return { ...request, state: 'approved', decisionOptionId: resolution.optionId, reason: 'allow_once', resolvedAt: now };
  }
  return { ...request, state: 'rejected', decisionOptionId: resolution.optionId, reason: 'reject_once', resolvedAt: now };
}

export function expirePermissions(rows: readonly StoredPermission[], now: number): StoredPermission[] {
  return rows.map((row) => {
    if (row.state === 'pending' && now >= row.expiresAt) {
      return { ...row, state: 'expired', reason: 'expired', resolvedAt: now };
    }
    return row;
  });
}

function permissionKindLabel(kind: string): string {
  switch (kind) {
    case 'allow_once':
      return 'una vez';
    case 'allow_always':
      return 'siempre';
    case 'reject_once':
      return 'rechazar';
    case 'reject_always':
      return 'rechazar siempre';
    default:
      return 'desconocida';
  }
}

export function formatPermission(input: {
  project: string;
  sessionId: string;
  request: StoredPermission;
}): string {
  const lines = [
    'Solicitud de permiso',
    `Proyecto: ${input.project}`,
    `Sesión: ${input.sessionId}`,
    `Herramienta: ${input.request.kind ?? input.request.title ?? 'no indicada'}`,
    `Operación: ${input.request.title ?? 'no indicada'}`,
    `Destino: ${input.request.path ?? 'no indicado'}`,
    'Opciones del protocolo:',
  ];
  if (input.request.options.length === 0) {
    lines.push('ninguna');
  } else {
    for (const option of input.request.options) {
      lines.push(`- ${option.name} (${permissionKindLabel(option.kind)})`);
    }
  }
  lines.push('Aprobación remota: bloqueada. Relay deniega la solicitud y no aprueba ni una vez ni de forma permanente.');
  lines.push(`Estado: ${input.request.state}`);
  return lines.join('\n');
}

export function permissionIdentity(sessionId: string, toolCallId: string | null, now: number): string {
  const hash = createHash('sha256').update(`${sessionId}\0${toolCallId ?? ''}\0${now}`).digest('hex').slice(0, 12);
  return `p${hash}`;
}
