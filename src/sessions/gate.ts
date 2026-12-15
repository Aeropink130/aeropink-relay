export class SessionGate {
  private readonly held = new Map<string, string>();

  tryAcquire(sessionId: string, owner: string): boolean {
    const current = this.held.get(sessionId);
    if (current !== undefined) {
      return false;
    }
    this.held.set(sessionId, owner);
    return true;
  }

  release(sessionId: string, owner: string): boolean {
    if (this.held.get(sessionId) !== owner) {
      return false;
    }
    this.held.delete(sessionId);
    return true;
  }

  isHeld(sessionId: string): boolean {
    return this.held.has(sessionId);
  }

  owner(sessionId: string): string | undefined {
    return this.held.get(sessionId);
  }

  releaseAll(sessionId: string): void {
    this.held.delete(sessionId);
  }
}
