import { boundUtf8, MAX_RESPONSE_UTF8, utf8Bytes } from './limits.js';

export type TransferMode = 'delta' | 'replace' | 'snapshot';

export interface TransferPart {
  sessionId: string;
  instructionId: string;
  turnId: string;
  sequence: number;
  mode: TransferMode;
  body: string;
  final: boolean;
}

export type PartStatus = 'applied' | 'duplicate' | 'gap' | 'conflict' | 'wrong_turn' | 'over_budget';

export interface Assembly {
  sessionId: string;
  instructionId: string;
  turnId: string;
  text: string;
  nextSequence: number;
  final: boolean;
  complete: boolean;
  reason: string | null;
  pending: TransferPart[];
  seen: Record<number, string>;
}

export interface PartDecision {
  status: PartStatus;
  assembly: Assembly;
}

function signature(part: TransferPart): string {
  return `${part.mode}\0${part.final ? 1 : 0}\0${part.body}`;
}

function fresh(part: TransferPart): Assembly {
  return {
    sessionId: part.sessionId,
    instructionId: part.instructionId,
    turnId: part.turnId,
    text: '',
    nextSequence: 0,
    final: false,
    complete: true,
    reason: null,
    pending: [],
    seen: {},
  };
}

function applyBody(assembly: Assembly, part: TransferPart): Assembly {
  let text = assembly.text;
  if (part.mode === 'delta') {
    text += part.body;
  } else if (part.mode === 'replace') {
    text = part.body;
  } else if (part.body.startsWith(text)) {
    text = part.body;
  } else {
    text = part.body;
  }
  const bounded = boundUtf8(text, MAX_RESPONSE_UTF8);
  const conflicted = assembly.reason === 'conflict';
  return {
    ...assembly,
    text: bounded.text,
    nextSequence: part.sequence + 1,
    final: part.final || assembly.final,
    complete: bounded.complete && !conflicted,
    reason: !bounded.complete ? bounded.reason : conflicted ? 'conflict' : null,
    pending: assembly.pending,
  };
}

function remember(assembly: Assembly, part: TransferPart): Assembly {
  return { ...assembly, seen: { ...assembly.seen, [part.sequence]: signature(part) } };
}

export function acceptPart(current: Assembly | null, part: TransferPart): PartDecision {
  if (current && (current.sessionId !== part.sessionId || current.turnId !== part.turnId || current.instructionId !== part.instructionId)) {
    if (!current.final) {
      return { status: 'wrong_turn', assembly: { ...current, complete: false, reason: current.reason ?? 'wrong_turn' } };
    }
  }
  const assembly = current && current.sessionId === part.sessionId && current.turnId === part.turnId && current.instructionId === part.instructionId
    ? current
    : fresh(part);
  const known = assembly.seen[part.sequence];
  if (known !== undefined) {
    return known === signature(part)
      ? { status: 'duplicate', assembly }
      : { status: 'conflict', assembly: { ...assembly, complete: false, reason: 'conflict' } };
  }
  if (part.sequence > assembly.nextSequence) {
    const pending = [...assembly.pending.filter((item) => item.sequence !== part.sequence), part].sort((left, right) => left.sequence - right.sequence);
    return { status: 'gap', assembly: remember({ ...assembly, pending, complete: false, reason: 'gap' }, part) };
  }
  let next = remember(applyBody(assembly, part), part);
  let status: PartStatus = next.complete ? 'applied' : 'over_budget';
  while (next.pending.some((item) => item.sequence === next.nextSequence)) {
    const following = next.pending.find((item) => item.sequence === next.nextSequence);
    if (!following) {
      break;
    }
    if (next.seen[following.sequence] !== signature(following)) {
      next = { ...next, complete: false, reason: 'conflict' };
      return { status: 'conflict', assembly: next };
    }
    next = remember(applyBody({ ...next, pending: next.pending.filter((item) => item.sequence !== following.sequence) }, following), following);
    if (!next.complete) {
      status = 'over_budget';
    }
  }
  if (next.final && next.pending.length > 0) {
    next = { ...next, complete: false, reason: next.reason ?? 'gap' };
    status = 'gap';
  }
  return { status, assembly: next };
}

export function assemblyBytes(assembly: Assembly): number {
  return utf8Bytes(assembly.text);
}
