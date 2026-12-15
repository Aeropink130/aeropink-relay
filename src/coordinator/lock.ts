import { readFileSync, rmSync, writeFileSync } from 'node:fs';

export interface LockProbe {
  alive(pid: number): boolean;
}

export function processAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) {
    return false;
  }
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    const code = error instanceof Error && 'code' in error ? String(error.code) : '';
    return code === 'EPERM';
  }
}

export function tryAcquireLock(lockPath: string, pid: number, probe: LockProbe = { alive: processAlive }): boolean {
  try {
    writeFileSync(lockPath, String(pid), { flag: 'wx' });
    return true;
  } catch (error) {
    const code = error instanceof Error && 'code' in error ? String(error.code) : '';
    if (code !== 'EEXIST') {
      throw error;
    }
  }
  let existing = Number.NaN;
  try {
    existing = Number(readFileSync(lockPath, 'utf8').trim());
  } catch {
    return false;
  }
  if (probe.alive(existing)) {
    return false;
  }
  rmSync(lockPath, { force: true });
  try {
    writeFileSync(lockPath, String(pid), { flag: 'wx' });
    return true;
  } catch {
    return false;
  }
}

export function releaseLock(lockPath: string, pid: number): void {
  try {
    const existing = Number(readFileSync(lockPath, 'utf8').trim());
    if (existing === pid) {
      rmSync(lockPath, { force: true });
    }
  } catch {
    // The lock is already gone.
  }
}
