import { BRAND } from '../core/brand.js';

export interface DoctorFacts {
  platform: NodeJS.Platform;
  nodeMajor: number;
  sqliteOk: boolean;
  dpapiOk: boolean;
  grokPath: string | null;
  grokVersion: string | null;
  dataDirOk: boolean;
  aclOk: boolean;
  coordinatorRunning: boolean;
  linked: boolean;
  tokenStored: boolean;
  hookReceiverExists: boolean;
}

export interface DoctorCheck {
  name: string;
  status: 'ok' | 'warn' | 'fail';
  detail: string;
}

export function evaluateDoctor(facts: DoctorFacts): DoctorCheck[] {
  return [
    facts.platform === 'win32'
      ? { name: 'sistema', status: 'ok', detail: 'Windows' }
      : { name: 'sistema', status: 'fail', detail: `Relay v${BRAND.version} requiere Windows.` },
    facts.nodeMajor >= 24
      ? { name: 'node', status: 'ok', detail: `Node.js ${facts.nodeMajor}` }
      : { name: 'node', status: 'fail', detail: `Node.js ${facts.nodeMajor} es anterior a 24.` },
    facts.sqliteOk
      ? { name: 'sqlite', status: 'ok', detail: 'node:sqlite' }
      : { name: 'sqlite', status: 'fail', detail: 'node:sqlite no está disponible.' },
    facts.dpapiOk
      ? { name: 'dpapi', status: 'ok', detail: 'DPAPI del usuario actual' }
      : { name: 'dpapi', status: 'fail', detail: 'DPAPI no protegió el valor de prueba.' },
    facts.grokPath
      ? { name: 'grok', status: 'ok', detail: facts.grokVersion ?? 'versión no disponible' }
      : { name: 'grok', status: 'fail', detail: 'grok.exe no está en PATH.' },
    facts.dataDirOk
      ? { name: 'datos', status: 'ok', detail: 'directorio local' }
      : { name: 'datos', status: 'fail', detail: 'No se pudo preparar el directorio de datos.' },
    facts.aclOk
      ? { name: 'acl', status: 'ok', detail: 'restringido al usuario actual' }
      : { name: 'acl', status: 'warn', detail: 'No se confirmó la ACL del directorio.' },
    facts.coordinatorRunning
      ? { name: 'coordinador', status: 'ok', detail: 'en ejecución' }
      : { name: 'coordinador', status: 'warn', detail: 'detenido' },
    facts.linked
      ? { name: 'telegram', status: 'ok', detail: 'vinculado' }
      : facts.tokenStored
        ? { name: 'telegram', status: 'warn', detail: 'token guardado, sin usuario vinculado' }
        : { name: 'telegram', status: 'warn', detail: 'sin vincular' },
    facts.hookReceiverExists
      ? { name: 'hooks', status: 'ok', detail: 'receptor disponible' }
      : { name: 'hooks', status: 'fail', detail: 'Falta el receptor de hooks. Ejecuta npm run build.' },
  ];
}
