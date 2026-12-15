import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

const SCRIPT = `
$ErrorActionPreference = 'Stop'
Add-Type -TypeDefinition @"
using System;
using System.Runtime.InteropServices;
using System.ComponentModel;
public static class RelayDpapi {
  [StructLayout(LayoutKind.Sequential)]
  public struct DATA_BLOB {
    public int cbData;
    public IntPtr pbData;
  }
  [DllImport("crypt32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
  static extern bool CryptProtectData(ref DATA_BLOB pDataIn, string szDataDescr, IntPtr pOptionalEntropy, IntPtr pvReserved, IntPtr pPromptStruct, int dwFlags, ref DATA_BLOB pDataOut);
  [DllImport("crypt32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
  static extern bool CryptUnprotectData(ref DATA_BLOB pDataIn, IntPtr ppszDataDescr, IntPtr pOptionalEntropy, IntPtr pvReserved, IntPtr pPromptStruct, int dwFlags, ref DATA_BLOB pDataOut);
  [DllImport("kernel32.dll", SetLastError = true)]
  static extern IntPtr LocalFree(IntPtr hMem);
  const int UI_FORBIDDEN = 0x1;
  public static string Protect(string b64) {
    return Convert.ToBase64String(Transform(Convert.FromBase64String(b64), true));
  }
  public static string Unprotect(string b64) {
    return Convert.ToBase64String(Transform(Convert.FromBase64String(b64), false));
  }
  static byte[] Transform(byte[] input, bool protect) {
    DATA_BLOB dataIn = new DATA_BLOB();
    DATA_BLOB dataOut = new DATA_BLOB();
    dataIn.cbData = input.Length;
    dataIn.pbData = Marshal.AllocHGlobal(input.Length);
    try {
      Marshal.Copy(input, 0, dataIn.pbData, input.Length);
      bool ok = protect
        ? CryptProtectData(ref dataIn, "aeropink-relay", IntPtr.Zero, IntPtr.Zero, IntPtr.Zero, UI_FORBIDDEN, ref dataOut)
        : CryptUnprotectData(ref dataIn, IntPtr.Zero, IntPtr.Zero, IntPtr.Zero, IntPtr.Zero, UI_FORBIDDEN, ref dataOut);
      if (!ok) throw new Win32Exception(Marshal.GetLastWin32Error());
      byte[] output = new byte[dataOut.cbData];
      Marshal.Copy(dataOut.pbData, output, 0, dataOut.cbData);
      return output;
    } finally {
      if (dataIn.pbData != IntPtr.Zero) Marshal.FreeHGlobal(dataIn.pbData);
      if (dataOut.pbData != IntPtr.Zero) LocalFree(dataOut.pbData);
    }
  }
}
"@
$op = $args[0]
$payload = [Console]::In.ReadToEnd().Trim()
if ($op -eq 'protect') {
  [Console]::Out.Write([RelayDpapi]::Protect($payload))
} elseif ($op -eq 'unprotect') {
  [Console]::Out.Write([RelayDpapi]::Unprotect($payload))
} else {
  throw 'operacion DPAPI desconocida'
}
`;

export interface DpapiRunner {
  run(op: 'protect' | 'unprotect', payload: string): Promise<string>;
}

export function powershellDpapiRunner(): DpapiRunner {
  return {
    run(op, payload) {
      if (process.platform !== 'win32') {
        return Promise.reject(new Error('DPAPI solo está disponible en Windows.'));
      }
      const directory = mkdtempSync(path.join(tmpdir(), 'relay-dpapi-'));
      const script = path.join(directory, 'dpapi.ps1');
      writeFileSync(script, SCRIPT, 'utf8');
      return new Promise((resolve, reject) => {
        const child = spawn(
          'powershell.exe',
          ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', script, op],
          { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] },
        );
        let stdout = '';
        let stderr = '';
        const timer = setTimeout(() => {
          child.kill();
          reject(new Error('DPAPI agotó el tiempo de espera.'));
        }, 20000);
        child.stdout.setEncoding('utf8');
        child.stderr.setEncoding('utf8');
        child.stdout.on('data', (chunk: string) => {
          stdout += chunk;
        });
        child.stderr.on('data', (chunk: string) => {
          stderr += chunk;
        });
        child.on('error', (error) => {
          clearTimeout(timer);
          rmSync(directory, { recursive: true, force: true });
          reject(error);
        });
        child.on('close', (code) => {
          clearTimeout(timer);
          rmSync(directory, { recursive: true, force: true });
          if (code !== 0) {
            reject(new Error(`DPAPI falló (${code ?? 'sin código'}).`));
            return;
          }
          const value = stdout.trim();
          if (value.length === 0) {
            reject(new Error(stderr.trim() || 'DPAPI no devolvió datos.'));
            return;
          }
          resolve(value);
        });
        child.stdin.end(payload);
      });
    },
  };
}

export async function protectString(plain: string, runner: DpapiRunner = powershellDpapiRunner()): Promise<Buffer> {
  if (plain.length === 0) {
    throw new Error('El secreto está vacío.');
  }
  const protectedB64 = await runner.run('protect', Buffer.from(plain, 'utf8').toString('base64'));
  return Buffer.from(protectedB64, 'base64');
}

export async function unprotectString(blob: Buffer, runner: DpapiRunner = powershellDpapiRunner()): Promise<string> {
  const plainB64 = await runner.run('unprotect', blob.toString('base64'));
  return Buffer.from(plainB64, 'base64').toString('utf8');
}

export function randomSecret(bytes = 32): string {
  return randomBytes(bytes).toString('base64url');
}
