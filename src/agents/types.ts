export type AgentId = 'grok' | 'codex' | 'claude-code';

export interface LaunchSpec {
  file: string;
  args: string[];
  cwd: string;
}

export interface AgentAdapter {
  id: AgentId;
  implemented: boolean;
  interactiveLaunch?(cwd: string): LaunchSpec;
  acpLaunch?(cwd: string): LaunchSpec;
}
