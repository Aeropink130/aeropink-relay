import { cancelledPermission } from './permission.js';

export interface AgentRequestResult {
  result?: unknown;
  error?: { code: number; message: string };
  permission: boolean;
}

export function handleAgentRequest(method: string): AgentRequestResult {
  if (method === 'session/request_permission') {
    return { result: cancelledPermission(), permission: true };
  }
  return {
    error: { code: -32601, message: 'Relay no ejecuta esa solicitud del agente.' },
    permission: false,
  };
}
