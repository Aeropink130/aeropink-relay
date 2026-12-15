import type { InstructionRecord } from '../sessions/types.js';

export type InstructionOrigin = 'local' | 'telegram';
export type DeliveryState = 'pending' | 'accepted' | 'rejected' | 'uncertain';
export type ExecutionState = 'none' | 'running' | 'cancel_requested' | 'cancelled' | 'finished' | 'failed' | 'limit' | 'uncertain';

export function deliveryFor(state: InstructionRecord['state']): DeliveryState {
  switch (state) {
    case 'accepted':
    case 'completed':
      return 'accepted';
    case 'rejected':
      return 'rejected';
    case 'uncertain':
      return 'uncertain';
    default:
      return 'pending';
  }
}

export function executionFor(state: InstructionRecord['state'], reason: string | null): ExecutionState {
  if (state === 'accepted') {
    return 'running';
  }
  if (state !== 'completed') {
    return 'none';
  }
  if (reason === 'cancelled') {
    return 'cancelled';
  }
  if (reason === 'failed') {
    return 'failed';
  }
  return 'finished';
}

export function executionFromOutcome(outcome: 'finished' | 'failed' | 'cancelled' | 'cancel_requested' | 'limit' | 'uncertain'): ExecutionState {
  if (outcome === 'cancelled' || outcome === 'cancel_requested' || outcome === 'limit' || outcome === 'uncertain' || outcome === 'failed') {
    return outcome;
  }
  return 'finished';
}

export function annotateInstruction(instruction: InstructionRecord): InstructionRecord {
  const origin = instruction.origin ?? 'telegram';
  const receivedAt = instruction.receivedAt && instruction.receivedAt > 0 ? instruction.receivedAt : instruction.createdAt;
  return {
    ...instruction,
    origin,
    receivedAt,
    deliveryState: instruction.deliveryState ?? deliveryFor(instruction.state),
    executionState: instruction.executionState ?? executionFor(instruction.state, instruction.reason),
  };
}

export function isExecutionState(value: unknown): value is ExecutionState {
  return value === 'none'
    || value === 'running'
    || value === 'cancel_requested'
    || value === 'cancelled'
    || value === 'finished'
    || value === 'failed'
    || value === 'limit'
    || value === 'uncertain';
}

export function isDeliveryState(value: unknown): value is DeliveryState {
  return value === 'pending' || value === 'accepted' || value === 'rejected' || value === 'uncertain';
}

export function isOrigin(value: unknown): value is InstructionOrigin {
  return value === 'local' || value === 'telegram';
}
