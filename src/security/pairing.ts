import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';

const ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
export const PAIRING_TTL_MS = 10 * 60 * 1000;
export const MAX_PAIRING_FAILURES = 5;

export interface PairingRecord {
  codeHash: string;
  expiresAt: number;
  failures: number;
}

export function generatePairingCode(source: Buffer = randomBytes(8)): string {
  if (source.length < 8) {
    throw new Error('La entropía de vinculación es insuficiente.');
  }
  let raw = '';
  for (let index = 0; index < 8; index += 1) {
    raw += ALPHABET[source[index]! % ALPHABET.length]!;
  }
  return `${raw.slice(0, 4)}-${raw.slice(4)}`;
}

export function normalizePairingCode(input: string): string {
  return input.trim().toUpperCase().replace(/[\s-]+/g, '');
}

export function hashPairingCode(code: string): string {
  return createHash('sha256').update(normalizePairingCode(code)).digest('hex');
}

export function pairingMatches(code: string, hash: string): boolean {
  const actual = Buffer.from(hashPairingCode(code), 'hex');
  const expected = Buffer.from(hash, 'hex');
  if (actual.length === 0 || actual.length !== expected.length) {
    return false;
  }
  return timingSafeEqual(actual, expected);
}

export type PairingCheck =
  | { ok: true }
  | { ok: false; reason: 'missing' | 'expired' | 'mismatch' | 'locked' };

export function checkPairing(record: PairingRecord | null, code: string, now: number): PairingCheck {
  if (!record) {
    return { ok: false, reason: 'missing' };
  }
  if (record.failures >= MAX_PAIRING_FAILURES) {
    return { ok: false, reason: 'locked' };
  }
  if (now > record.expiresAt) {
    return { ok: false, reason: 'expired' };
  }
  if (!pairingMatches(code, record.codeHash)) {
    return { ok: false, reason: 'mismatch' };
  }
  return { ok: true };
}
