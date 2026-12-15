export interface FoldedText {
  messages: string[];
  chunk: string;
}

export interface ToolActivity {
  id: string;
  title: string;
  kind: string | null;
  status: string | null;
  path: string | null;
}

export type PermissionKind = 'allow_once' | 'allow_always' | 'reject_once' | 'reject_always' | 'unknown';

export interface PermissionOption {
  optionId: string;
  name: string;
  kind: PermissionKind;
}

export interface PermissionRequestView {
  sessionId: string | null;
  toolCallId: string | null;
  title: string | null;
  kind: string | null;
  path: string | null;
  options: PermissionOption[];
}

export interface ConfigChoice {
  value: string;
  name: string;
}

export interface ConfigOption {
  id: string;
  name: string;
  category: string | null;
  currentValue: string | null;
  choices: ConfigChoice[];
}

function record(value: unknown): Record<string, unknown> | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return null;
  }
  return value as Record<string, unknown>;
}

function bounded(value: unknown, max: number): string | null {
  if (typeof value !== 'string') {
    return null;
  }
  const trimmed = value.trim();
  if (trimmed.length === 0 || trimmed.length > max) {
    return null;
  }
  return trimmed;
}

export function emptyFold(): FoldedText {
  return { messages: [], chunk: '' };
}

function pushDistinct(messages: string[], text: string): FoldedText {
  const last = messages[messages.length - 1];
  if (last === text) {
    return { messages, chunk: '' };
  }
  return { messages: [...messages, text], chunk: '' };
}

function textOf(content: unknown): string | null {
  const block = record(content);
  if (!block || block.type !== 'text' || typeof block.text !== 'string') {
    return null;
  }
  return block.text;
}

function updateOf(params: unknown): { sessionUpdate: string; content: unknown; raw: Record<string, unknown> } | null {
  const root = record(params);
  const update = record(root?.update);
  if (!update || typeof update.sessionUpdate !== 'string') {
    return null;
  }
  return { sessionUpdate: update.sessionUpdate, content: update.content, raw: update };
}

export function foldVisibleUpdate(state: FoldedText, params: unknown): FoldedText {
  const update = updateOf(params);
  if (!update) {
    return state;
  }
  if (update.sessionUpdate !== 'agent_message_chunk' && update.sessionUpdate !== 'agent_message') {
    return state;
  }
  const text = textOf(update.content);
  if (text === null || text.length === 0) {
    return state;
  }
  if (update.sessionUpdate === 'agent_message_chunk') {
    return { ...state, chunk: state.chunk + text };
  }
  if (state.chunk.length === 0) {
    return pushDistinct(state.messages, text);
  }
  if (text === state.chunk || text.startsWith(state.chunk)) {
    return pushDistinct(state.messages, text);
  }
  if (state.chunk.startsWith(text)) {
    return state;
  }
  const flushed = pushDistinct(state.messages, state.chunk);
  return pushDistinct(flushed.messages, text);
}

export function foldedText(state: FoldedText): { available: boolean; text: string | null } {
  const parts = state.chunk.length > 0 ? [...state.messages, state.chunk] : [...state.messages];
  const text = parts.join('\n\n');
  if (text.trim().length === 0) {
    return { available: false, text: null };
  }
  return { available: true, text };
}

export function isHiddenUpdate(params: unknown): boolean {
  const update = updateOf(params);
  if (!update) {
    return false;
  }
  return update.sessionUpdate === 'agent_thought_chunk' || update.sessionUpdate === 'agent_thought';
}

export function readToolActivity(params: unknown): ToolActivity | null {
  const update = updateOf(params);
  if (!update || (update.sessionUpdate !== 'tool_call' && update.sessionUpdate !== 'tool_call_update')) {
    return null;
  }
  const id = bounded(update.raw.toolCallId, 200);
  if (!id) {
    return null;
  }
  const locations = Array.isArray(update.raw.locations) ? update.raw.locations : [];
  const first = record(locations[0]);
  const path = first ? bounded(first.path, 500) : null;
  return {
    id,
    title: bounded(update.raw.title, 200) ?? id,
    kind: bounded(update.raw.kind, 80),
    status: bounded(update.raw.status, 80),
    path,
  };
}

function permissionKind(value: unknown): PermissionKind {
  if (value === 'allow_once' || value === 'allow_always' || value === 'reject_once' || value === 'reject_always') {
    return value;
  }
  return 'unknown';
}

export function readPermissionRequest(params: unknown): PermissionRequestView | null {
  const root = record(params);
  if (!root) {
    return null;
  }
  const tool = record(root.toolCall);
  const options = Array.isArray(root.options) ? root.options : [];
  const parsed: PermissionOption[] = [];
  for (const option of options) {
    const item = record(option);
    const optionId = item ? bounded(item.optionId, 80) : null;
    if (!item || !optionId) {
      continue;
    }
    parsed.push({
      optionId,
      name: bounded(item.name, 80) ?? optionId,
      kind: permissionKind(item.kind),
    });
  }
  const locations = tool && Array.isArray(tool.locations) ? tool.locations : [];
  const first = record(locations[0]);
  return {
    sessionId: bounded(root.sessionId, 200),
    toolCallId: tool ? bounded(tool.toolCallId, 200) : null,
    title: tool ? bounded(tool.title, 200) : null,
    kind: tool ? bounded(tool.kind, 80) : null,
    path: first ? bounded(first.path, 500) : null,
    options: parsed,
  };
}

export function readConfigOptions(result: unknown): ConfigOption[] {
  const root = record(result);
  const rows = root && Array.isArray(root.configOptions) ? root.configOptions : [];
  const options: ConfigOption[] = [];
  for (const row of rows) {
    const item = record(row);
    const id = item ? bounded(item.id, 80) : null;
    if (!item || !id || item.type === 'boolean') {
      continue;
    }
    const choices: ConfigChoice[] = [];
    const rawChoices = Array.isArray(item.options) ? item.options : [];
    for (const choice of rawChoices) {
      const entry = record(choice);
      const value = entry ? bounded(entry.value, 120) : null;
      if (!entry || !value) {
        continue;
      }
      choices.push({ value, name: bounded(entry.name, 120) ?? value });
    }
    const current = bounded(item.currentValue, 120);
    options.push({
      id,
      name: bounded(item.name, 120) ?? id,
      category: bounded(item.category, 40),
      currentValue: current,
      choices,
    });
  }
  return options;
}

export function currentModel(options: readonly ConfigOption[]): string | null {
  const model = options.find((option) => option.category === 'model' || option.id === 'model');
  return model?.currentValue ?? null;
}
