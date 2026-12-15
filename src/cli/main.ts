import { existsSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { BRAND } from '../core/brand.js';
import { evaluateDoctor, type DoctorFacts } from '../app/doctor.js';
import { header, writeLine, type Io } from './output.js';
import { HiddenInputAborted, readHidden } from './hidden.js';
import { protectString } from '../security/dpapi.js';
import { restrictToCurrentUser } from '../security/acl.js';
import { hashPairingCode, generatePairingCode, PAIRING_TTL_MS } from '../security/pairing.js';
import { pipeName, relayHome, relayPaths } from '../security/paths.js';
import { Store } from '../storage/store.js';
import { createTelegramClient } from '../telegram/api.js';
import { aggregateUsage } from '../usage/aggregate.js';
import { formatUsage } from '../telegram/format.js';
import { installProjectHooks, uninstallProjectHooks } from '../hooks/install.js';
import { presentHistory } from '../shared/events.js';
import { planHistoryRepair } from '../storage/repair.js';
import { DatabaseSync } from 'node:sqlite';

const HELP = `Aeropink Relay ${BRAND.version}

  relay setup              vincula Telegram
  relay grok               terminal original de Grok
  relay grok --acp         sesión ACP dedicada
  relay grok --acp --remote
                           sesión ACP con instrucciones remotas
  relay grok --shared      sesión ACP compartida con Telegram
  relay grok --shared --resume <id>
                           recupera esa conversación si el agente lo anuncia
  relay attach [id]        reconecta la consola sin abrir otro agente
  relay history [id]       muestra el historial guardado
  relay history repair <id> [--apply]
                           propone, o aplica, reparar un evento truncado
  relay sessions           lista sesiones
  relay status             estado local
  relay doctor             comprobaciones
  relay usage              consumo reportado
  relay config             configuración
  relay coordinator        proceso interno de sondeo

Telegram no cifra de extremo a extremo las conversaciones con bots.
El modo interactivo no recibe instrucciones remotas.
`;

function openStore(): Store {
  const paths = relayPaths(relayHome());
  return Store.open(paths.database);
}

function tokenGuard(argv: string[], io: Io): boolean {
  if (argv.some((arg) => /\d{6,}:[A-Za-z0-9_-]{20,}/.test(arg))) {
    writeLine(io.stderr, 'No pases el token por la línea de comandos.');
    return true;
  }
  return false;
}

async function coordinatorRunning(): Promise<boolean> {
  const net = await import('node:net');
  const name = pipeName(process.env.USERNAME || 'user');
  return new Promise((resolve) => {
    const socket = net.connect(name);
    const timer = setTimeout(() => {
      socket.destroy();
      resolve(false);
    }, 300);
    socket.once('connect', () => {
      clearTimeout(timer);
      socket.destroy();
      resolve(true);
    });
    socket.once('error', () => {
      clearTimeout(timer);
      resolve(false);
    });
  });
}

function commandOutput(file: string, args: string[]): Promise<string | null> {
  return new Promise((resolve) => {
    const child = spawn(file, args, { windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] });
    let output = '';
    const timer = setTimeout(() => {
      child.kill();
      resolve(null);
    }, 4000);
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk: string) => {
      output += chunk;
    });
    child.on('error', () => {
      clearTimeout(timer);
      resolve(null);
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve(code === 0 ? output.trim() : null);
    });
  });
}

async function collectDoctor(): Promise<DoctorFacts> {
  const paths = relayPaths(relayHome());
  let sqliteOk = false;
  try {
    const db = new DatabaseSync(':memory:');
    db.exec('SELECT 1');
    db.close();
    sqliteOk = true;
  } catch {
    sqliteOk = false;
  }
  let dpapiOk = false;
  try {
    const { unprotectString } = await import('../security/dpapi.js');
    const blob = await protectString('relay-doctor');
    dpapiOk = await unprotectString(blob) === 'relay-doctor';
  } catch {
    dpapiOk = false;
  }
  const grokPath = await commandOutput('where.exe', ['grok']);
  const grokVersion = grokPath ? await commandOutput('grok', ['--version']) : null;
  let dataDirOk = false;
  let aclOk = false;
  try {
    const { mkdirSync } = await import('node:fs');
    mkdirSync(paths.home, { recursive: true });
    dataDirOk = true;
    await restrictToCurrentUser(paths.home);
    aclOk = true;
  } catch {
    aclOk = false;
  }
  const receiver = fileURLToPath(new URL('../hook-entry.js', import.meta.url));
  let linked = false;
  let tokenStored = existsSync(paths.token);
  try {
    const store = openStore();
    linked = store.getBinding() !== null;
    store.close();
  } catch {
    linked = false;
  }
  return {
    platform: process.platform,
    nodeMajor: Number(process.versions.node.split('.')[0] ?? 0),
    sqliteOk,
    dpapiOk,
    grokPath,
    grokVersion,
    dataDirOk,
    aclOk,
    coordinatorRunning: await coordinatorRunning(),
    linked,
    tokenStored,
    hookReceiverExists: existsSync(receiver),
  };
}

async function setup(io: Io, relink: boolean): Promise<number> {
  const paths = relayPaths(relayHome());
  const { mkdirSync } = await import('node:fs');
  mkdirSync(paths.home, { recursive: true });
  const store = openStore();
  if (store.getBinding() && !relink) {
    store.close();
    writeLine(io.stdout, 'Ya existe una vinculación. Ejecuta relay setup --relink para reemplazarla.');
    return 1;
  }
  if (relink) {
    store.clearBinding();
    store.clearPairing();
  }
  let closed = false;
  const close = (): void => {
    if (!closed) {
      closed = true;
      store.close();
    }
  };
  let token = '';
  try {
    token = await readHidden(io.stdin, (text) => io.stdout.write(text), 'Token de Telegram: ');
  } catch (error) {
    close();
    if (error instanceof HiddenInputAborted) {
      return 130;
    }
    writeLine(io.stderr, error instanceof Error ? error.message : 'No se pudo leer el token.');
    return 1;
  }
  if (token.trim().length === 0) {
    close();
    writeLine(io.stderr, 'El token está vacío.');
    return 1;
  }
  try {
    const identity = await createTelegramClient(token.trim()).getMe();
    const blob = await protectString(token.trim());
    const temporary = `${paths.token}.${process.pid}.tmp`;
    writeFileSync(temporary, blob);
    renameSync(temporary, paths.token);
    store.setPendingBot(identity.id, identity.username);
    const code = generatePairingCode();
    store.setPairing({ codeHash: hashPairingCode(code), expiresAt: Date.now() + PAIRING_TTL_MS, failures: 0 });
    close();
    writeLine(io.stdout, `Bot verificado: @${identity.username}`);
    writeLine(io.stdout, `Código de vinculación (expira en 10 minutos): ${code}`);
    writeLine(io.stdout, 'Abre un chat privado con el bot y envía:');
    writeLine(io.stdout, `/start ${code}`);
    const { ensureCoordinator } = await import('../runtime/session.js');
    await ensureCoordinator(pipeName(process.env.USERNAME || 'user'));
    const deadline = Date.now() + PAIRING_TTL_MS;
    while (Date.now() < deadline) {
      const current = openStore();
      const binding = current.getBinding();
      current.close();
      if (binding) {
        writeLine(io.stdout, `Vinculado al usuario ${binding.userId}.`);
        return 0;
      }
      await new Promise((resolve) => setTimeout(resolve, 500));
    }
    writeLine(io.stderr, 'La vinculación expiró.');
    return 1;
  } catch (error) {
    close();
    writeLine(io.stderr, error instanceof Error ? error.message : 'No se pudo completar la vinculación.');
    return 1;
  }
}

function printSessions(io: Io): number {
  const store = openStore();
  const sessions = store.listSessions();
  store.close();
  if (sessions.length === 0) {
    writeLine(io.stdout, 'No hay sesiones administradas.');
    return 0;
  }
  for (const session of sessions) {
    const model = session.model ?? 'modelo no disponible';
    writeLine(io.stdout, `${session.id}  ${session.project}  ${session.mode}  ${session.state}  ${model}  remoto=${session.remoteEnabled ? 'sí' : 'no'}`);
  }
  return 0;
}

async function printStatus(io: Io): Promise<number> {
  const store = openStore();
  const binding = store.getBinding();
  const paused = store.isPaused();
  const count = store.listSessions().length;
  store.close();
  writeLine(io.stdout, `Vinculación: ${binding ? `@${binding.botUsername}` : 'no'}`);
  writeLine(io.stdout, `Control remoto: ${paused ? 'en pausa' : 'según cada sesión'}`);
  writeLine(io.stdout, `Sesiones registradas: ${count}`);
  writeLine(io.stdout, `Coordinador: ${await coordinatorRunning() ? 'en ejecución' : 'detenido'}`);
  writeLine(io.stdout, `Datos: ${relayHome()}`);
  return 0;
}

function printUsage(io: Io): number {
  const store = openStore();
  const totals = aggregateUsage(store.listUsage());
  store.close();
  writeLine(io.stdout, formatUsage(totals));
  return 0;
}

async function config(io: Io, args: string[]): Promise<number> {
  const [action, extra] = args;
  const paths = relayPaths(relayHome());
  if (!action || action === 'show') {
    const store = openStore();
    const binding = store.getBinding();
    store.close();
    writeLine(io.stdout, `Datos: ${paths.home}`);
    writeLine(io.stdout, `Telegram: ${binding ? `vinculado como @${binding.botUsername}, usuario ${binding.userId}` : 'sin vincular'}`);
    writeLine(io.stdout, 'Licencia: todavía no se ha elegido una licencia.');
    return 0;
  }
  if (action === 'unlink') {
    const store = openStore();
    store.clearBinding();
    store.clearPairing();
    store.close();
    rmSync(paths.token, { force: true });
    try {
      const { sendCoordinator } = await import('../runtime/session.js');
      await sendCoordinator({ type: 'shutdown' });
    } catch {
      writeLine(io.stdout, 'Vinculación eliminada. Si el coordinador sigue en memoria, ejecuta relay config coordinator stop.');
      return 0;
    }
    writeLine(io.stdout, 'Vinculación eliminada y coordinador detenido.');
    return 0;
  }
  if (action === 'pause' || action === 'resume') {
    const store = openStore();
    store.setPaused(action === 'pause');
    store.close();
    writeLine(io.stdout, action === 'pause' ? 'Control remoto en pausa.' : 'Pausa retirada.');
    return 0;
  }
  if (action === 'coordinator' && extra === 'stop') {
    try {
      const { sendCoordinator } = await import('../runtime/session.js');
      await sendCoordinator({ type: 'shutdown' });
      writeLine(io.stdout, 'Coordinador detenido.');
      return 0;
    } catch {
      writeLine(io.stderr, 'El coordinador no está en ejecución.');
      return 1;
    }
  }
  if (action === 'hooks' && (extra === 'install' || extra === 'uninstall')) {
    const receiver = fileURLToPath(new URL('../hook-entry.js', import.meta.url));
    const result = extra === 'install'
      ? installProjectHooks(process.cwd(), receiver, paths.inbox)
      : uninstallProjectHooks(process.cwd());
    writeLine(io.stdout, result.changed ? `${extra === 'install' ? 'Hooks instalados' : 'Hooks eliminados'}: ${result.path}` : `Sin cambios: ${result.path}`);
    return 0;
  }
  writeLine(io.stderr, 'Uso: relay config [show|unlink|pause|resume|coordinator stop|hooks install|hooks uninstall]');
  return 1;
}

export async function main(argv: string[], io: Io): Promise<number> {
  if (tokenGuard(argv, io)) {
    return 2;
  }
  const [command, ...rest] = argv;
  if (!command || command === '--help' || command === 'help' || command === '-h') {
    header(io);
    writeLine(io.stdout, HELP);
    return 0;
  }
  if (command === '--version' || command === '-v') {
    writeLine(io.stdout, BRAND.version);
    return 0;
  }
  if (command === 'coordinator') {
    const { runCoordinatorProcess } = await import('../coordinator/process.js');
    return runCoordinatorProcess();
  }
  if (command === 'setup') {
    if (rest.some((arg) => arg !== '--relink')) {
      writeLine(io.stderr, 'Uso: relay setup [--relink]');
      return 1;
    }
    header(io);
    return setup(io, rest.includes('--relink'));
  }
  if (command === 'grok') {
    const { parseGrokArgs, runManagedSession } = await import('../runtime/session.js');
    const parsed = parseGrokArgs(rest);
    if (!parsed.ok) {
      writeLine(io.stderr, parsed.message);
      return 2;
    }
    return runManagedSession({
      acp: parsed.acp,
      remote: parsed.remote,
      shared: parsed.shared,
      resume: parsed.resume,
      owner: parsed.owner,
      ready: parsed.ready,
      attempt: parsed.attempt,
      cwd: process.cwd(),
    });
  }
  if (command === 'history') {
    const store = openStore();
    try {
      if (rest[0] === 'repair') {
        const apply = rest.includes('--apply');
        const id = rest.find((arg) => arg !== 'repair' && arg !== '--apply') ?? null;
        if (!id) {
          writeLine(io.stderr, 'Uso: relay history repair <sessionId> [--apply]');
          return 2;
        }
        const current = store.getSession(id);
        if (!current) {
          writeLine(io.stderr, `No existe la sesión ${id}. Relay no modifica el historial.`);
          return 2;
        }
        const plan = apply ? store.repairHistory(id) : planHistoryRepair(current, store.listEvents(id));
        writeLine(io.stdout, [
          `Sesión: ${plan.sessionId}`,
          `Motivo: ${plan.reason}`,
          `Evento: ${plan.eventId ?? 'ninguno'}`,
          apply && plan.apply ? 'La reparación se escribió en la base local.' : 'Sin una coincidencia inequívoca, o sin --apply, la base no se modifica.',
        ].join('\n'));
        return apply && !plan.apply ? 2 : 0;
      }
      const requested = rest[0] ?? null;
      const selected = store.getSelection();
      const id = requested ?? selected;
      const presented = presentHistory({
        requested,
        selected,
        sessions: store.listSessions(),
        events: id ? store.listEvents(id) : [],
      });
      writeLine(presented.code === 0 ? io.stdout : io.stderr, presented.text);
      return presented.code;
    } finally {
      store.close();
    }
  }
  if (command === 'attach') {
    const { runAttachCommand } = await import('../runtime/shared-session.js');
    return runAttachCommand(rest[0] ?? null);
  }
  if (command === 'sessions') {
    return printSessions(io);
  }
  if (command === 'status') {
    return printStatus(io);
  }
  if (command === 'doctor') {
    header(io);
    const checks = evaluateDoctor(await collectDoctor());
    for (const check of checks) {
      writeLine(io.stdout, `[${check.status}] ${check.name}: ${check.detail}`);
    }
    return checks.some((check) => check.status === 'fail') ? 1 : 0;
  }
  if (command === 'usage') {
    return printUsage(io);
  }
  if (command === 'config') {
    return config(io, rest);
  }
  writeLine(io.stderr, `Comando no disponible: ${command}`);
  writeLine(io.stderr, 'Usa relay --help.');
  return 1;
}
