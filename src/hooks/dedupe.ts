import { createHash } from 'node:crypto';

export class HookDedupe {
  private readonly seen = new Map<string, number>();

  constructor(private readonly windowMs = 3000) {}

  duplicate(payload: string, now: number): boolean {
    const hash = createHash('sha256').update(payload).digest('hex');
    for (const [key, at] of this.seen) {
      if (now - at > this.windowMs) {
        this.seen.delete(key);
      }
    }
    const previous = this.seen.get(hash);
    if (previous !== undefined && now - previous <= this.windowMs) {
      return true;
    }
    this.seen.set(hash, now);
    return false;
  }
}
