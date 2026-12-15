import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { readFileSync } from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { BRAND } from '../core/brand.js';
import { createId } from '../core/ids.js';
import type { SessionState } from '../core/states.js';
import { acpLaunch, interactiveLaunch } from '../agents/grok.js';
import { JsonRpcPeer } from '../acp/jsonrpc.js';
import { createTurnText, stopReasonOf } from '../acp/result.js';
import { parseUsagePayload } from '../usage/parse.js';
import { installProjectHooks } from '../hooks/install.js';
import { childEnvironment } from '../security/env.js';
import { createLogger, formatLogEvent, type Logger } from '../security/logger.js';
import { pipeName, relayHome, relayPaths } from '../security/paths.js';
import { agentLossAction, buildHeartbeat, type RuntimeAvailability } from '../sessions/availability.js';
import { requestedStopForExit } from '../shared/shutdown.js';
import { projectLabel } from '../sessions/lifecycle.js';
import { decideTerminalWrite } from '../terminal/policy.js';
import { TerminalController, type PtyWriter } from '../terminal/controller.js';
import { asControlSocket, ControlChannel, readControls, type ControlStop } from './control.js';

export interface ManagedOptions {
  acp: boolean;
  remote: boolean;
  shared: boolean;
  resume: string | null;
  owner: boolean;
  ready: string | null;
  attempt: string | null;
  cwd: string;
}

export function parseGrokArgs(argv: string[]): { ok: true; acp: boolean; remote: boolean; shared: boolean; resume: string | null; owner: boolean; ready: string | null; attempt: string | null } | { ok: false; message: string } {
  let acp = false;
  let remote = false;
  let shared = false;
  let resume: string | null = null;
  let owner = false;
  let ready: string | null = null;
  let attempt: string | null = null;
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === '--acp') {
      acp = true;
    } else if (arg === '--remote') {
      remote = true;
    } else if (arg === '--shared') {
      shared = true;
    } else if (arg === '--owner') {
      owner = true;
    } else if (arg === '--resume') {
      const value = argv[index + 1];
      if (!value || value.startsWith('--')) {
        return { ok: false, message: 'Falta el identificador de --resume.' };
      }
      resume = value;
      index += 1;
    } else if (arg === '--ready') {
      const value = argv[index + 1];
      if (!value || value.startsWith('--')) {
        return { ok: false, message: 'Falta la ruta de --ready.' };
      }
      ready = value;
      index += 1;
    } else if (arg === '--attempt') {
      const value = argv[index + 1];
      if (!value || value.startsWith('--') || !/^[0-9a-f]{16}$/.test(value)) {
        return { ok: false, message: 'Falta un intento válido en --attempt.' };
      }
      attempt = value;
      index += 1;
    } else {
      return { ok: false, message: `Argumento no reconocido: ${arg}` };
    }
  }
  if (shared && acp) {
    return { ok: false, message: '--shared no se combina con --acp.' };
  }
  if (remote && !acp && !shared) {
    return {
      ok: false,
      message: 'El modo interactivo no admite control remoto: el campo de entrada no es verificable. Usa relay grok --acp --remote.',
    };
  }
  if ((resume !== null || owner || ready !== null || attempt !== null) && !shared) {
    return { ok: false, message: '--resume, --owner y --ready requieren --shared.' };
  }
  if ((ready !== null || attempt !== null) && !owner) {
    return { ok: false, message: '--ready solo lo usa el propietario interno.' };
  }
  if ((ready === null) !== (attempt === null)) {
    return { ok: false, message: '--ready y --attempt se usan juntos.' };
  }
  return { ok: true, acp, remote: remote || shared, shared, resume, owner, ready, attempt };
}

function projectName(cwd: string): string {
  try {
    const parsed = JSON.parse(readFileSync(path.join(cwd, 'package.json'), 'utf8')) as { name?: unknown };
    return projectLabel(cwd, typeof parsed.name === 'string' ? parsed.name : null);
  } catch {
    return projectLabel(cwd, null);
  }
}

function connectPipe(name: string): Promise<net.Socket> {
  return new Promise((resolve, reject) => {
    const socket = net.connect(name);
    const fail = (error: Error): void => {
      socket.destroy();
      reject(error);
    };
    socket.once('error', fail);
    socket.once('connect', () => {
      socket.off('error', fail);
      resolve(socket);
    });
  });
}

export async function sendCoordinator(message: unknown): Promise<void> {
  const paths = relayPaths(relayHome());
  const channel = new ControlChannel(asControlSocket(await connectPipe(pipeName(process.env.USERNAME || 'user'))));
  const secret = readFileSync(paths.ipcSecret, 'utf8').trim();
  channel.send({ type: 'auth', secret });
  const ready = await channel.next(3000);
  if (!ready || typeof ready !== 'object' || (ready as { type?: string }).type !== 'ready') {
    channel.close();
    throw new Error('El coordinador rechazó la conexión local.');
  }
  channel.send(message);
  await new Promise((resolve) => setTimeout(resolve, 200));
  channel.close();
}

export async function ensureCoordinator(pipe: string): Promise<void> {
  try {
    const existing = await connectPipe(pipe);
    existing.destroy();
    return;
  } catch {
    // The coordinator is not listening yet.
  }
  const cli = fileURLToPath(new URL('../cli.js', import.meta.url));
  const child = spawn(process.execPath, [cli, 'coordinator'], {
    detached: true,
    stdio: 'ignore',
    windowsHide: true,
    env: childEnvironment(process.env),
  });
  child.unref();
  for (let attempt = 0; attempt < 50; attempt += 1) {
    try {
      const socket = await connectPipe(pipe);
      socket.destroy();
      return;
    } catch {
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  }
  throw new Error('No se pudo iniciar el coordinador.');
}

function runtimeLogger(): Logger {
  try {
    return createLogger(relayPaths(relayHome()).log);
  } catch {
    return {
      info() {
        return undefined;
      },
      error() {
        return undefined;
      },
    };
  }
}

function logReceiverStop(logger: Logger, sessionId: string, mode: 'interactive' | 'acp', stop: ControlStop, unexpected: boolean): void {
  const reason = stop.status === 'error' ? stop.message : stop.status;
  const line = formatLogEvent('ipc_receiver_stopped', { session: sessionId, reason, mode });
  if (unexpected) {
    logger.error(line);
  } else {
    logger.info(line);
  }
  if (unexpected && (stop.status === 'closed' || stop.status === 'error')) {
    logger.error(formatLogEvent('ipc_channel_closed', {
      session: sessionId,
      reason: stop.status === 'error' ? stop.message : 'closed',
      mode,
    }));
  }
}

async function openControl(cwd: string, mode: 'interactive' | 'acp', remote: boolean, pid: number): Promise<{ channel: ControlChannel; id: string }> {
  const paths = relayPaths(relayHome());
  const pipe = pipeName(process.env.USERNAME || 'user');
  await ensureCoordinator(pipe);
  const channel = new ControlChannel(asControlSocket(await connectPipe(pipe)));
  const secret = readFileSync(paths.ipcSecret, 'utf8').trim();
  channel.send({ type: 'auth', secret });
  const ready = await channel.next(5000);
  if (!ready || typeof ready !== 'object' || (ready as { type?: string }).type !== 'ready') {
    channel.close();
    throw new Error('El coordinador rechazó la sesión local.');
  }
  const id = createId('s');
  channel.send({
    type: 'register',
    session: { id, mode, project: projectName(cwd), cwd, pid, remoteEnabled: remote },
  });
  const registered = await channel.next(5000);
  if (!registered || typeof registered !== 'object' || (registered as { type?: string }).type !== 'registered') {
    channel.close();
    throw new Error('No se pudo registrar la sesión.');
  }
  return { channel, id };
}

function sessionIdOf(result: unknown): string | null {
  if (!result || typeof result !== 'object') {
    return null;
  }
  const id = (result as { sessionId?: unknown }).sessionId;
  return typeof id === 'string' && id.length > 0 && id.length <= 200 ? id : null;
}

export async function runManagedSession(options: ManagedOptions): Promise<number> {
  if (options.shared) {
    const { launchSharedCli } = await import('./shared-session.js');
    return launchSharedCli({
      cwd: options.cwd,
      resume: options.resume,
      owner: options.owner,
      readyFile: options.ready,
      attempt: options.attempt,
    });
  }
  const inbox = relayPaths(relayHome()).inbox;
  installProjectHooks(options.cwd, fileURLToPath(new URL('../hook-entry.js', import.meta.url)), inbox);
  if (options.acp) {
    return runAcp(options);
  }
  return runInteractive(options);
}

async function runInteractive(options: ManagedOptions): Promise<number> {
  process.stdout.write('Sesión interactiva. Las instrucciones remotas están desactivadas.\n');
  const pty = await import('node-pty');
  const spec = interactiveLaunch(options.cwd);
  const terminal = pty.spawn(spec.file, spec.args, {
    name: 'xterm-256color',
    cols: process.stdout.columns || 120,
    rows: process.stdout.rows || 30,
    cwd: spec.cwd,
    env: childEnvironment(process.env),
  });
  const controller = new TerminalController({
    write: (data) => terminal.write(data),
    resize: (cols, rows) => terminal.resize(cols, rows),
    kill: () => terminal.kill(),
  } satisfies PtyWriter, () => ({
    mode: 'interactive',
    exclusiveRemote: false,
    remoteEnabled: false,
    paused: false,
    state: 'IDLE',
    gateHeld: false,
  }));
  let channel: ControlChannel | null = null;
  let stopped = false;
  let voluntaryStop = false;
  let spawnError = false;
  let receiverAlive = true;
  let agentTransportOpen = true;
  const logger = runtimeLogger();
  const onSigint = (): void => {
    voluntaryStop = true;
    try {
      terminal.kill();
    } catch {
      // The terminal already exited.
    }
  };
  process.once('SIGINT', onSigint);
  const stopReading = new AbortController();
  let reading: Promise<ControlStop> = Promise.resolve({ status: 'cancelled' });
  try {
    const opened = await openControl(options.cwd, 'interactive', false, terminal.pid);
    channel = opened.channel;
    const id = opened.id;
    channel.send({ type: 'event', sessionId: id, event: { type: 'ready' } });
    terminal.onData((data) => process.stdout.write(data));
    const detach = attachInput((data) => {
      if (data.includes('\u0003')) {
        voluntaryStop = true;
      }
      controller.writeLocal(data);
    });
    const onResize = (): void => controller.resize(process.stdout.columns || 120, process.stdout.rows || 30);
    process.stdout.on('resize', onResize);
    const availability = (): RuntimeAvailability => ({
      processAlive: !stopped,
      ipcConnected: channel?.isOpen() ?? false,
      receiverAlive,
      agentTransportOpen,
      promptOpen: false,
      localState: 'IDLE',
      uncertainDelivery: false,
    });
    logger.info(formatLogEvent('ipc_receiver_started', { session: id, mode: 'interactive' }));
    reading = readControls(channel, (message) => {
      const record = message as { type?: string; instructionId?: string; text?: string };
      if (record.type === 'prompt' && record.instructionId) {
        const decision = controller.writeRemote(typeof record.text === 'string' ? record.text : '');
        channel?.send({
          type: 'ack',
          sessionId: id,
          instructionId: record.instructionId,
          disposition: 'rejected',
          reason: decision.reason,
        });
      } else if (record.type === 'cancel' && record.instructionId) {
        channel?.send({
          type: 'ack',
          sessionId: id,
          instructionId: record.instructionId,
          disposition: 'rejected',
          reason: 'interactive_unverified',
        });
      }
    }, stopReading.signal).then((stop) => {
      receiverAlive = false;
      logReceiverStop(logger, id, 'interactive', stop, !stopped);
      return stop;
    });
    const heartbeat = setInterval(() => {
      channel?.send(buildHeartbeat(id, availability()));
    }, 5000);
    const exitCode = await new Promise<number>((resolve) => {
      terminal.onExit((event) => {
        agentTransportOpen = false;
        resolve(typeof event.exitCode === 'number' ? event.exitCode : 1);
      });
    });
    stopped = true;
    receiverAlive = false;
    clearInterval(heartbeat);
    detach();
    process.stdout.off('resize', onResize);
    stopReading.abort();
    channel.send({ type: 'event', sessionId: id, event: { type: 'process_exit', code: exitCode, requestedStop: requestedStopForExit({ voluntary: voluntaryStop, spawnError }) } });
    channel.close();
    await reading;
    return exitCode;
  } finally {
    stopped = true;
    receiverAlive = false;
    stopReading.abort();
    process.off('SIGINT', onSigint);
    channel?.close();
    await reading;
    try {
      terminal.kill();
    } catch {
      // The terminal already exited.
    }
  }
}

async function runAcp(options: ManagedOptions): Promise<number> {
  process.stdout.write(options.remote
    ? 'Sesión ACP exclusiva. El control remoto está habilitado y la entrada local está cerrada.\n'
    : 'Sesión ACP. El control remoto no está habilitado.\n');
  const spec = acpLaunch(options.cwd);
  const child = spawn(spec.file, spec.args, {
    cwd: spec.cwd,
    env: childEnvironment(process.env),
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
  }) as ChildProcessWithoutNullStreams;
  child.stderr.on('data', (chunk: Buffer) => process.stderr.write(chunk));
  let channel: ControlChannel | null = null;
  let sessionId = '';
  let grokSessionId = '';
  let promptOpen = false;
  let state: SessionState = 'STARTING';
  let stopped = false;
  let receiverAlive = true;
  let agentTransportOpen = true;
  let childExited = false;
  let voluntaryStop = false;
  let spawnError = false;
  let agentClosedNotified = false;
  let uncertainDelivery = false;
  const onSigint = (): void => {
    voluntaryStop = true;
    try {
      child.kill();
    } catch {
      // The agent process already exited.
    }
  };
  process.once('SIGINT', onSigint);
  let transportTimer: NodeJS.Timeout | undefined;
  const logger = runtimeLogger();
  const stopReading = new AbortController();
  let reading: Promise<ControlStop> = Promise.resolve({ status: 'cancelled' });
  const turn = createTurnText();
  const peer = new JsonRpcPeer(child.stdout, child.stdin, {
    onNotification(method, params) {
      if (method !== 'session/update' || !channel || sessionId.length === 0) {
        if (method === 'session/update') {
          turn.observe(params);
        }
        return;
      }
      turn.observe(params);
      const usage = parseUsagePayload(params);
      if (usage.available) {
        channel.send({
          type: 'usage',
          sessionId,
          invocationId: usage.invocationId ?? createId('u'),
          payload: params,
        });
      }
    },
    onPermission() {
      state = 'UNKNOWN';
      channel?.send({ type: 'event', sessionId, event: { type: 'permission_required' } });
      channel?.send({ type: 'event', sessionId, event: { type: 'permission_cancelled' } });
    },
    onClose() {
      if (transportTimer || childExited || stopped || agentClosedNotified) {
        return;
      }
      transportTimer = setTimeout(() => {
        transportTimer = undefined;
        if (agentLossAction({ transportClosed: true, childExited, alreadyNotified: agentClosedNotified || stopped }) === 'ignore') {
          return;
        }
        agentTransportOpen = false;
        state = 'DISCONNECTED';
        agentClosedNotified = true;
        if (channel && sessionId.length > 0) {
          channel.send({ type: 'event', sessionId, event: { type: 'disconnected' } });
          logger.error(formatLogEvent('acp_disconnected', { session: sessionId }));
        }
      }, 200);
      transportTimer.unref();
    },
  });
  try {
    const opened = await openControl(options.cwd, 'acp', options.remote, child.pid ?? 0);
    channel = opened.channel;
    sessionId = opened.id;
    const initialized = await peer.request('initialize', {
      protocolVersion: 1,
      clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
      clientInfo: { name: 'aeropink-relay', version: BRAND.version },
    });
    const version = initialized && typeof initialized === 'object' ? (initialized as { protocolVersion?: unknown }).protocolVersion : undefined;
    if (version !== 1) {
      channel.send({ type: 'event', sessionId, event: { type: 'spawn_failed' } });
      return 1;
    }
    const created = sessionIdOf(await peer.request('session/new', { cwd: options.cwd, mcpServers: [] }));
    if (!created) {
      channel.send({ type: 'event', sessionId, event: { type: 'spawn_failed' } });
      return 1;
    }
    grokSessionId = created;
    state = 'IDLE';
    channel.send({ type: 'event', sessionId, event: { type: 'ready' } });
    channel.send({ type: 'annotate', sessionId, grokSessionId, model: null });
    const availability = (): RuntimeAvailability => ({
      processAlive: !childExited && !stopped,
      ipcConnected: channel?.isOpen() ?? false,
      receiverAlive,
      agentTransportOpen,
      promptOpen,
      localState: state,
      uncertainDelivery,
    });
    logger.info(formatLogEvent('ipc_receiver_started', { session: sessionId, mode: 'acp' }));
    reading = readControls(channel, (message) => {
      handleAcpCommand(message);
    }, stopReading.signal).then((stop) => {
      receiverAlive = false;
      logReceiverStop(logger, sessionId, 'acp', stop, !stopped);
      return stop;
    });
    const heartbeat = setInterval(() => {
      channel?.send(buildHeartbeat(sessionId, availability()));
    }, 5000);
    if (process.stdin.isTTY) {
      process.stdin.setRawMode(true);
      process.stdin.resume();
      process.stdin.setEncoding('utf8');
      process.stdin.on('data', (data: string) => {
        if (data === '\u0003') {
          voluntaryStop = true;
          child.kill();
        }
      });
    }
    const exitCode = await new Promise<number>((resolve) => {
      const finish = (code: number): void => {
        childExited = true;
        if (transportTimer) {
          clearTimeout(transportTimer);
          transportTimer = undefined;
        }
        resolve(code);
      };
      child.on('exit', (code) => finish(code ?? 1));
      child.on('error', () => {
        spawnError = true;
        finish(1);
      });
    });
    stopped = true;
    receiverAlive = false;
    clearInterval(heartbeat);
    stopReading.abort();
    channel.send({ type: 'event', sessionId, event: { type: 'process_exit', code: exitCode, requestedStop: requestedStopForExit({ voluntary: voluntaryStop, spawnError }) } });
    channel.close();
    await reading;
    return exitCode;
  } finally {
    stopped = true;
    receiverAlive = false;
    process.off('SIGINT', onSigint);
    if (transportTimer) {
      clearTimeout(transportTimer);
      transportTimer = undefined;
    }
    if (process.stdin.isTTY) {
      process.stdin.setRawMode(false);
    }
    stopReading.abort();
    channel?.close();
    await reading;
    try {
      child.kill();
    } catch {
      // The agent process already exited.
    }
  }

  function handleAcpCommand(message: unknown): void {
    const record = message as { type?: string; instructionId?: string; text?: string };
    if (!channel || !record.instructionId || (record.type !== 'prompt' && record.type !== 'cancel')) {
      return;
    }
    if (record.type === 'cancel') {
      const sent = peer.notify('session/cancel', { sessionId: grokSessionId });
      if (!sent) {
        uncertainDelivery = true;
      }
      channel.send({
        type: 'ack',
        sessionId,
        instructionId: record.instructionId,
        disposition: sent ? 'accepted' : 'uncertain',
        ...(sent ? {} : { reason: 'cancel_failed' }),
      });
      return;
    }
    const decision = decideTerminalWrite({
      origin: 'remote',
      mode: 'acp',
      exclusiveRemote: true,
      remoteEnabled: options.remote,
      paused: false,
      state,
      gateHeld: promptOpen,
    });
    if (!decision.allow || typeof record.text !== 'string') {
      channel.send({
        type: 'ack',
        sessionId,
        instructionId: record.instructionId,
        disposition: 'rejected',
        reason: decision.reason,
      });
      return;
    }
    turn.clear();
    const started = peer.beginPrompt(grokSessionId, record.text);
    if (!started.ok) {
      uncertainDelivery = true;
      state = 'UNKNOWN';
      channel.send({
        type: 'ack',
        sessionId,
        instructionId: record.instructionId,
        disposition: 'uncertain',
        reason: started.reason,
      });
      return;
    }
    promptOpen = true;
    state = 'RUNNING';
    channel.send({
      type: 'ack',
      sessionId,
      instructionId: record.instructionId,
      disposition: 'accepted',
    });
    const instructionId = record.instructionId;
    void started.done.then((result) => {
      const reason = stopReasonOf(result);
      const text = turn.text();
      state = 'IDLE';
      promptOpen = false;
      channel?.send({
        type: 'turn',
        sessionId,
        instructionId,
        outcome: reason === 'cancelled' ? 'cancelled' : 'finished',
        resultAvailable: text.available,
        resultText: text.text,
        model: null,
      });
    }).catch(() => {
      state = 'FAILED';
      promptOpen = false;
      channel?.send({
        type: 'turn',
        sessionId,
        instructionId,
        outcome: 'failed',
        resultAvailable: false,
        resultText: null,
        model: null,
      });
    });
  }
}

function attachInput(onData: (data: string) => void): () => void {
  if (!process.stdin.isTTY) {
    return () => undefined;
  }
  process.stdin.setRawMode(true);
  process.stdin.setEncoding('utf8');
  process.stdin.resume();
  const handler = (data: string): void => onData(data);
  process.stdin.on('data', handler);
  return () => {
    process.stdin.off('data', handler);
    process.stdin.setRawMode(false);
    process.stdin.pause();
  };
}
