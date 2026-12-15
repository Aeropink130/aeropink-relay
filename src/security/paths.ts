import { createHash } from 'node:crypto';
import { homedir } from 'node:os';
import path from 'node:path';

export interface RelayPaths {
  home: string;
  database: string;
  token: string;
  ipcSecret: string;
  lock: string;
  inbox: string;
  discarded: string;
  log: string;
}

export function relayHome(env: NodeJS.ProcessEnv = process.env, home: string = homedir()): string {
  const override = env.AEROPINK_RELAY_HOME;
  if (override && override.trim().length > 0) {
    return path.resolve(override);
  }
  const local = env.LOCALAPPDATA;
  if (local && local.trim().length > 0) {
    return path.join(local, 'aeropink', 'relay');
  }
  return path.join(home, '.aeropink', 'relay');
}

export function relayPaths(home: string): RelayPaths {
  return {
    home,
    database: path.join(home, 'relay.sqlite'),
    token: path.join(home, 'token.dpapi'),
    ipcSecret: path.join(home, 'ipc.secret'),
    lock: path.join(home, 'coordinator.lock'),
    inbox: path.join(home, 'inbox'),
    discarded: path.join(home, 'inbox', 'discarded'),
    log: path.join(home, 'relay.log'),
  };
}

export function legacyPipeName(username: string): string {
  const hash = createHash('sha256').update(username).digest('hex').slice(0, 16);
  return `\\\\.\\pipe\\aeropink-relay-${hash}`;
}

export function pipeName(username: string, home: string = relayHome()): string {
  const hash = createHash('sha256').update(`${username}\0${path.resolve(home)}`).digest('hex').slice(0, 16);
  return `\\\\.\\pipe\\aeropink-relay-${hash}`;
}

export function blocksLiveUpgrade(env: NodeJS.ProcessEnv, legacyListening: boolean): boolean {
  const override = env.AEROPINK_RELAY_HOME;
  return legacyListening && !(override && override.trim().length > 0);
}
