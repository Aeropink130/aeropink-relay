import type { SessionState } from '../core/states.js';

export interface RuntimeAvailability {
  processAlive: boolean;
  ipcConnected: boolean;
  receiverAlive: boolean;
  agentTransportOpen: boolean;
  promptOpen: boolean;
  localState: SessionState;
  uncertainDelivery: boolean;
}

export interface HeartbeatReport {
  state: 'IDLE' | 'RUNNING' | 'UNAVAILABLE';
  promptOpen: boolean;
  processAlive: boolean;
  ipcConnected: boolean;
  receiverAlive: boolean;
  agentTransportOpen: boolean;
  localState: SessionState;
  uncertainDelivery: boolean;
}

export interface HeartbeatBody extends HeartbeatReport {
  type: 'heartbeat';
  sessionId: string;
}

export function classifyAvailability(input: RuntimeAvailability): HeartbeatReport['state'] {
  if (!input.processAlive || !input.ipcConnected || !input.receiverAlive || !input.agentTransportOpen || input.uncertainDelivery) {
    return 'UNAVAILABLE';
  }
  if (input.localState === 'RUNNING' || (input.localState === 'IDLE' && input.promptOpen)) {
    return 'RUNNING';
  }
  if (input.localState === 'IDLE') {
    return 'IDLE';
  }
  return 'UNAVAILABLE';
}

export function buildHeartbeat(sessionId: string, input: RuntimeAvailability): HeartbeatBody {
  return {
    type: 'heartbeat',
    sessionId,
    state: classifyAvailability(input),
    promptOpen: input.promptOpen,
    processAlive: input.processAlive,
    ipcConnected: input.ipcConnected,
    receiverAlive: input.receiverAlive,
    agentTransportOpen: input.agentTransportOpen,
    localState: input.localState,
    uncertainDelivery: input.uncertainDelivery,
  };
}

export function agentLossAction(input: { transportClosed: boolean; childExited: boolean; alreadyNotified: boolean }): 'disconnect' | 'ignore' {
  if (!input.transportClosed || input.childExited || input.alreadyNotified) {
    return 'ignore';
  }
  return 'disconnect';
}
