import { createHash, timingSafeEqual } from 'node:crypto';

export function secretsEqual(left: string, right: string): boolean {
  const actual = Buffer.from(left);
  const expected = Buffer.from(right);
  if (actual.length !== expected.length) {
    const actualHash = createHash('sha256').update(actual).digest();
    const expectedHash = createHash('sha256').update(expected).digest();
    timingSafeEqual(actualHash, expectedHash);
    return false;
  }
  return timingSafeEqual(actual, expected);
}
