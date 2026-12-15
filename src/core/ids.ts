import { randomBytes } from 'node:crypto';

export function createId(prefix: string, bytes: Buffer = randomBytes(6)): string {
  return `${prefix}${bytes.toString('hex')}`;
}

export function isSessionId(value: string): boolean {
  return /^s[0-9a-f]{12}$/.test(value);
}

export function isInstructionId(value: string): boolean {
  return /^i[0-9a-f]{12}$/.test(value);
}
