import type { AgentAdapter, LaunchSpec } from './types.js';

export function interactiveLaunch(cwd: string): LaunchSpec {
  return {
    file: 'grok.exe',
    args: ['--permission-mode', 'default'],
    cwd,
  };
}

export function acpLaunch(cwd: string): LaunchSpec {
  return {
    file: 'grok.exe',
    args: ['agent', 'stdio'],
    cwd,
  };
}

export const grokAdapter: AgentAdapter = {
  id: 'grok',
  implemented: true,
  interactiveLaunch,
  acpLaunch,
};

export const adapters: Partial<Record<AgentAdapter['id'], AgentAdapter>> = {
  grok: grokAdapter,
};

const FORBIDDEN = ['bypass', 'always-approve', 'alwaysapprove', 'dangerously', 'bypasspermissions'];

export function launchIsRestricted(spec: LaunchSpec): boolean {
  const text = [spec.file, ...spec.args].join(' ').toLowerCase();
  return FORBIDDEN.every((flag) => !text.includes(flag));
}
