export type ConsoleCloseKind = 'console_detach' | 'turn_cancel' | 'voluntary_stop';

export type ProcessCloseKind = 'voluntary_stop' | 'unexpected_disconnect' | 'process_failure' | 'process_completed';

export function classifyConsoleCommand(command: '/detach' | '/stop' | '/shutdown'): ConsoleCloseKind {
  if (command === '/detach') {
    return 'console_detach';
  }
  if (command === '/stop') {
    return 'turn_cancel';
  }
  return 'voluntary_stop';
}

export function requestedStopForExit(input: { voluntary: boolean; spawnError: boolean }): boolean {
  return input.voluntary && !input.spawnError;
}

export function classifyProcessClose(input: { requestedStop: boolean; code: number | null; spawnError: boolean }): ProcessCloseKind {
  if (input.spawnError) {
    return 'process_failure';
  }
  if (input.requestedStop) {
    return 'voluntary_stop';
  }
  if (input.code === null) {
    return 'unexpected_disconnect';
  }
  if (input.code === 0) {
    return 'process_completed';
  }
  return 'process_failure';
}

export function closeIsExpected(kind: ConsoleCloseKind | ProcessCloseKind): boolean {
  return kind === 'console_detach' || kind === 'turn_cancel' || kind === 'voluntary_stop' || kind === 'process_completed';
}
