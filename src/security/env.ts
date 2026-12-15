const REMOVED = [
  'RELAY_TOKEN',
  'RELAY_CHAT_ID',
  'TELEGRAM_BOT_TOKEN',
  'AEROPINK_RELAY_TOKEN',
  'AEROPINK_RELAY_IPC_SECRET',
] as const;

export function childEnvironment(source: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const next: NodeJS.ProcessEnv = { ...source };
  for (const key of REMOVED) {
    delete next[key];
  }
  return next;
}
