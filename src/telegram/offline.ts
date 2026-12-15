import { parseCommand, parseIncoming } from './parse.js';

export interface OfflineDecision {
  pause: boolean;
  ignoredResume: boolean;
  discardedInstructions: number;
  discardedCommands: number;
  notices: string[];
}

export function reviewOfflineUpdates(updates: readonly unknown[]): OfflineDecision {
  let pause = false;
  let ignoredResume = false;
  let discardedInstructions = 0;
  let discardedCommands = 0;
  for (const raw of updates) {
    const update = parseIncoming(raw);
    if (!update || update.kind === 'callback') {
      discardedCommands += update ? 1 : 0;
      continue;
    }
    const command = update.text ? parseCommand(update.text) : null;
    if (!command) {
      if (update.text && update.text.trim().length > 0) {
        discardedInstructions += 1;
      }
      continue;
    }
    if (command.name === 'pause') {
      pause = true;
      continue;
    }
    if (command.name === 'resume') {
      ignoredResume = true;
      continue;
    }
    discardedCommands += 1;
  }
  const notices: string[] = [];
  if (pause) {
    notices.push('Llegó un /pause mientras Relay estaba apagado. El control remoto queda en pausa. Envía /resume de nuevo para reactivarlo.');
  }
  if (ignoredResume) {
    notices.push('Un /resume antiguo no reactiva el control remoto. Envíalo de nuevo si sigue haciendo falta.');
  }
  if (discardedInstructions > 0) {
    notices.push(`${discardedInstructions} instrucciones llegaron con Relay apagado y no se ejecutaron. Envíalas de nuevo si siguen vigentes.`);
  }
  if (discardedCommands > 0) {
    notices.push(`${discardedCommands} comandos antiguos se descartaron. Repite /status, /sessions, /result o /select si todavía los necesitas.`);
  }
  return { pause, ignoredResume, discardedInstructions, discardedCommands, notices };
}
