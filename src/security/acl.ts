import { spawn } from 'node:child_process';

export function icaclsArguments(target: string, sid: string): string[] {
  return [target, '/inheritance:r', '/grant:r', `*${sid}:(OI)(CI)F`];
}

export interface AclRunner {
  currentSid(): Promise<string>;
  apply(target: string, sid: string): Promise<void>;
}

function run(file: string, args: string[]): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(file, args, { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (chunk: string) => {
      stdout += chunk;
    });
    child.stderr.on('data', (chunk: string) => {
      stderr += chunk;
    });
    child.on('error', reject);
    child.on('close', (code) => {
      resolve({ code, stdout, stderr });
    });
  });
}

export function windowsAclRunner(): AclRunner {
  return {
    async currentSid() {
      const result = await run('powershell.exe', [
        '-NoProfile',
        '-NonInteractive',
        '-Command',
        '[System.Security.Principal.WindowsIdentity]::GetCurrent().User.Value',
      ]);
      const sid = result.stdout.trim();
      if (result.code !== 0 || !/^S-\d+-\d+(?:-\d+)+$/.test(sid)) {
        throw new Error('No se pudo obtener el SID del usuario actual.');
      }
      return sid;
    },
    async apply(target, sid) {
      const result = await run('icacls', icaclsArguments(target, sid));
      if (result.code !== 0) {
        throw new Error('No se pudieron restringir los permisos del directorio de Relay.');
      }
    },
  };
}

export async function restrictToCurrentUser(target: string, runner: AclRunner = windowsAclRunner()): Promise<void> {
  if (process.platform !== 'win32') {
    throw new Error('La restricción de ACL de Relay requiere Windows.');
  }
  const sid = await runner.currentSid();
  await runner.apply(target, sid);
}
