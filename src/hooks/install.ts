import { lstatSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';

export const HOOK_FILE_NAME = 'aeropink-relay.json';

export interface HookInstallResult {
  changed: boolean;
  path: string;
}

export function hookCommand(receiverPath: string, inboxPath: string): string {
  const receiver = receiverPath.replaceAll('\\', '/');
  const inbox = inboxPath.replaceAll('\\', '/');
  return `node "${receiver}" "${inbox}"`;
}

export function hookDocument(receiverPath: string, inboxPath: string): unknown {
  const command = hookCommand(receiverPath, inboxPath);
  const entry = {
    hooks: [
      {
        type: 'command',
        command,
        timeout: 5,
      },
    ],
  };
  return {
    hooks: {
      SessionStart: [entry],
      SessionEnd: [entry],
      UserPromptSubmit: [entry],
      Stop: [entry],
      StopFailure: [entry],
    },
  };
}

function hookPath(projectDir: string): string {
  return path.join(projectDir, '.grok', 'hooks', HOOK_FILE_NAME);
}

function sameDocument(file: string, desired: string): boolean {
  try {
    return JSON.stringify(JSON.parse(readFileSync(file, 'utf8'))) === JSON.stringify(JSON.parse(desired));
  } catch {
    return false;
  }
}

export function installProjectHooks(projectDir: string, receiverPath: string, inboxPath: string): HookInstallResult {
  const file = hookPath(projectDir);
  try {
    const stat = lstatSync(file);
    if (stat.isSymbolicLink()) {
      throw new Error('El archivo de hooks de Relay es un enlace simbólico y no se modificó.');
    }
  } catch (error) {
    const code = error instanceof Error && 'code' in error ? String(error.code) : '';
    if (code !== 'ENOENT') {
      throw error;
    }
  }
  const desired = `${JSON.stringify(hookDocument(receiverPath, inboxPath), null, 2)}\n`;
  if (sameDocument(file, desired)) {
    return { changed: false, path: file };
  }
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, desired, 'utf8');
  return { changed: true, path: file };
}

export function uninstallProjectHooks(projectDir: string): HookInstallResult {
  const file = hookPath(projectDir);
  try {
    const stat = lstatSync(file);
    if (stat.isSymbolicLink()) {
      throw new Error('El archivo de hooks de Relay es un enlace simbólico y no se eliminó.');
    }
  } catch (error) {
    const code = error instanceof Error && 'code' in error ? String(error.code) : '';
    if (code === 'ENOENT') {
      return { changed: false, path: file };
    }
    throw error;
  }
  rmSync(file, { force: false });
  return { changed: true, path: file };
}
