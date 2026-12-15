import { decideTerminalWrite, type TerminalWriteInput } from './policy.js';

export interface PtyWriter {
  write(data: string): void;
  resize(cols: number, rows: number): void;
  kill(): void;
}

export class TerminalController {
  constructor(
    private readonly pty: PtyWriter,
    private readonly policy: () => Omit<TerminalWriteInput, 'origin'>,
  ) {}

  writeLocal(data: string): { forwarded: boolean; reason: string } {
    const decision = decideTerminalWrite({ ...this.policy(), origin: 'local' });
    if (!decision.allow) {
      return { forwarded: false, reason: decision.reason };
    }
    this.pty.write(data);
    return { forwarded: true, reason: decision.reason };
  }

  writeRemote(text: string): { forwarded: boolean; reason: string } {
    const decision = decideTerminalWrite({ ...this.policy(), origin: 'remote' });
    if (!decision.allow) {
      return { forwarded: false, reason: decision.reason };
    }
    this.pty.write(text);
    return { forwarded: true, reason: decision.reason };
  }

  resize(cols: number, rows: number): void {
    if (cols > 0 && rows > 0) {
      this.pty.resize(cols, rows);
    }
  }

  close(): void {
    this.pty.kill();
  }
}
