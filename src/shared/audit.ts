import { acpLaunch, interactiveLaunch } from '../agents/grok.js';

export const REMOTE_APPROVAL_ENABLED = false;

export interface PermissionBoundary {
  remoteApproval: 'blocked';
  acpArgs: readonly string[];
  interactiveArgs: readonly string[];
  clientFs: false;
  clientTerminal: false;
  alwaysApprove: false;
  bypassPermissions: false;
  findings: readonly string[];
}

export function acpPermissionBoundary(): PermissionBoundary {
  return {
    remoteApproval: 'blocked',
    acpArgs: acpLaunch('.').args,
    interactiveArgs: interactiveLaunch('.').args,
    clientFs: false,
    clientTerminal: false,
    alwaysApprove: false,
    bypassPermissions: false,
    findings: [
      'El modo ACP arranca con `grok.exe agent stdio` y no recibe --permission-mode. La terminal interactiva sí usa --permission-mode default.',
      'Desactivar fs y terminal en clientCapabilities solo impide que Relay ejecute esas operaciones en nombre del agente. Grok sigue teniendo herramientas internas en su propio proceso.',
      'En una prueba real anterior, Grok creó un archivo sin emitir session/request_permission. Esa escritura no pasó por el cliente ACP ni por una aprobación de Relay.',
      'No hay una política ACP verificable que cubra las herramientas internas. La aprobación remota permanece bloqueada y toda solicitud se responde con outcome cancelled.',
      'Relay no añade always-approve, bypassPermissions ni una autorización global.',
    ],
  };
}
