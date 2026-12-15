import { renderMarkdown } from './markdown.js';

export interface EditorState {
  draft: string;
  history: string[];
  position: number;
  cols: number;
  rows: number;
  status: string;
}

export type EditorAction =
  | { type: 'text'; text: string }
  | { type: 'submit' }
  | { type: 'newline' }
  | { type: 'backspace' }
  | { type: 'history'; direction: -1 | 1 }
  | { type: 'interrupt' }
  | { type: 'resize'; cols: number; rows: number }
  | { type: 'status'; text: string };

export interface EditorEffect {
  state: EditorState;
  submit: string | null;
  interrupt: boolean;
  redraw: string | null;
}

export function createEditor(cols = 80, rows = 24): EditorState {
  return {
    draft: '',
    history: [],
    position: 0,
    cols: cols > 0 ? cols : 80,
    rows: rows > 0 ? rows : 24,
    status: 'STARTING',
  };
}

export function reduceEditor(state: EditorState, action: EditorAction): EditorEffect {
  if (action.type === 'resize') {
    const next = { ...state, cols: action.cols > 0 ? action.cols : state.cols, rows: action.rows > 0 ? action.rows : state.rows };
    return { state: next, submit: null, interrupt: false, redraw: promptOf(next) };
  }
  if (action.type === 'status') {
    const next = { ...state, status: action.text };
    return { state: next, submit: null, interrupt: false, redraw: promptOf(next) };
  }
  if (action.type === 'interrupt') {
    return { state, submit: null, interrupt: true, redraw: null };
  }
  if (action.type === 'history') {
    if (state.history.length === 0) {
      return { state, submit: null, interrupt: false, redraw: null };
    }
    const nextPosition = Math.min(state.history.length, Math.max(0, state.position + action.direction));
    const draft = nextPosition === state.history.length ? '' : state.history[nextPosition] ?? '';
    const next = { ...state, position: nextPosition, draft };
    return { state: next, submit: null, interrupt: false, redraw: promptOf(next) };
  }
  if (action.type === 'backspace') {
    const next = { ...state, draft: state.draft.slice(0, -1), position: state.history.length };
    return { state: next, submit: null, interrupt: false, redraw: promptOf(next) };
  }
  if (action.type === 'newline') {
    const next = { ...state, draft: `${state.draft}\n`, position: state.history.length };
    return { state: next, submit: null, interrupt: false, redraw: promptOf(next) };
  }
  if (action.type === 'text') {
    const next = { ...state, draft: state.draft + action.text, position: state.history.length };
    return { state: next, submit: null, interrupt: false, redraw: null };
  }
  const trimmed = state.draft.replace(/\r/g, '');
  if (trimmed.endsWith('\\\n') || trimmed.endsWith('\\')) {
    const next = { ...state, draft: trimmed.replace(/\\$/, '\n'), position: state.history.length };
    return { state: next, submit: null, interrupt: false, redraw: promptOf(next) };
  }
  const text = trimmed.trim();
  if (text.length === 0) {
    const next = { ...state, draft: '', position: state.history.length };
    return { state: next, submit: null, interrupt: false, redraw: promptOf(next) };
  }
  const history = [...state.history, text].slice(-100);
  const next = { ...state, draft: '', history, position: history.length };
  return { state: next, submit: text, interrupt: false, redraw: promptOf(next) };
}

export function promptOf(state: EditorState): string {
  const status = state.status.slice(0, Math.max(20, state.cols));
  return `\n[${status}]\n> ${state.draft}`;
}

export type KeyEffect =
  | { type: 'command'; command: '/stop' | '/detach' }
  | { type: 'editor'; action: EditorAction };

export function classifyKey(data: string, status: string): KeyEffect {
  if (data === '\u0003') {
    return status === 'RUNNING' || status === 'WAITING_PERMISSION'
      ? { type: 'command', command: '/stop' }
      : { type: 'command', command: '/detach' };
  }
  if (data === '\u0004') {
    return { type: 'command', command: '/detach' };
  }
  if (data === '\n') {
    return { type: 'editor', action: { type: 'newline' } };
  }
  if (data === '\r') {
    return { type: 'editor', action: { type: 'submit' } };
  }
  if (data === '\u007f' || data === '\b') {
    return { type: 'editor', action: { type: 'backspace' } };
  }
  if (data === '\u001b[A') {
    return { type: 'editor', action: { type: 'history', direction: -1 } };
  }
  if (data === '\u001b[B') {
    return { type: 'editor', action: { type: 'history', direction: 1 } };
  }
  return { type: 'editor', action: { type: 'text', text: data.replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/g, '') } };
}

export function availabilityText(state: string): string {
  switch (state) {
    case 'IDLE':
      return 'La sesión admite instrucciones.';
    case 'STARTING':
      return 'La sesión está iniciando o recuperándose.';
    case 'RUNNING':
    case 'WAITING_PERMISSION':
      return 'La sesión está ocupada.';
    case 'STOPPED':
      return 'La sesión está detenida.';
    case 'DISCONNECTED':
      return 'La sesión está desconectada.';
    case 'FAILED':
      return 'La sesión falló.';
    case 'COMPLETED':
      return 'La sesión está terminada.';
    case 'UNKNOWN':
      return 'La sesión está en un estado no seguro.';
    default:
      return 'La sesión no admite instrucciones.';
  }
}

export function canSendDraft(status: string): boolean {
  return status === 'IDLE';
}

export function restoreDraft(state: EditorState, text: string): EditorState {
  const history = state.history.at(-1) === text ? state.history.slice(0, -1) : state.history;
  return { ...state, draft: text, history, position: history.length };
}

export function submissionNotice(disposition: string, state: string): string {
  if (disposition === 'accepted') {
    return 'Instrucción aceptada.';
  }
  if (disposition === 'uncertain') {
    return 'La entrega quedó incierta. Relay no la reenviará.';
  }
  return `${availabilityText(state)} El borrador no se envió.`;
}

export interface HeldBlock {
  key: string;
  header: string;
  body: string;
}

export interface FeedCursor {
  dynamic: boolean;
  held: HeldBlock | null;
  committed: Record<string, string>;
  liveKey: string | null;
  liveHeader: string | null;
  liveBody: string | null;
  liveLines: number;
  promptLines: number;
  regionLines: number;
}

export interface ConsoleSurface {
  editor: EditorState;
  cursor: FeedCursor;
}

export function createFeedCursor(dynamic = false): FeedCursor {
  return { dynamic, held: null, committed: {}, liveKey: null, liveHeader: null, liveBody: null, liveLines: 0, promptLines: 0, regionLines: 0 };
}

export function createConsoleSurface(cols = 80, rows = 24, dynamic = false): ConsoleSurface {
  return { editor: createEditor(cols, rows), cursor: createFeedCursor(dynamic) };
}

export function feedIdentity(event: {
  origin: string;
  kind?: string | null;
  instructionId?: string | null;
  toolKey?: string | null;
  id?: string | null;
}): { key: string; header: string } {
  const header = event.toolKey
    ? 'Herramienta'
    : event.origin === 'telegram'
      ? 'Telegram'
      : event.origin === 'local'
        ? 'Windows'
        : event.origin === 'agent'
          ? 'Grok'
          : 'Relay';
  if (event.toolKey) {
    return { key: `tool:${event.toolKey}`, header };
  }
  if (event.instructionId && (event.kind === 'agent' || event.origin === 'agent' || event.kind === 'tool')) {
    return { key: `agent:${event.instructionId}`, header: event.kind === 'tool' ? 'Herramienta' : header };
  }
  if (event.id) {
    return { key: `id:${event.id}`, header };
  }
  return { key: `open:${header}`, header };
}

export interface FeedPaint {
  key: string;
  header: string;
  body: string;
  partial: boolean;
}

function blockText(header: string, body: string, width: number): string {
  return `\n${header}\n${renderMarkdown(body, width)}`;
}

function lineCount(text: string): number {
  return text.length === 0 ? 0 : text.split('\n').length;
}

function eraseLines(lines: number): string {
  if (lines <= 0) {
    return '';
  }
  let out = '\r\x1b[2K';
  for (let index = 1; index < lines; index += 1) {
    out += '\x1b[1A\x1b[2K';
  }
  return out;
}

export function renderFeedUpdate(cursor: FeedCursor, editor: EditorState, item: FeedPaint): { cursor: FeedCursor; write: string } {
  if (item.partial && !cursor.dynamic) {
    if (cursor.held && cursor.held.key !== item.key) {
      const flushed = flushFeed(cursor, editor);
      return {
        cursor: { ...flushed.cursor, held: { key: item.key, header: item.header, body: item.body } },
        write: flushed.write,
      };
    }
    return {
      cursor: { ...cursor, held: { key: item.key, header: item.header, body: item.body } },
      write: '',
    };
  }
  if (!item.partial && !cursor.dynamic && cursor.held && cursor.held.key !== item.key) {
    const flushed = flushFeed(cursor, editor);
    const rest = renderFeedUpdate(flushed.cursor, editor, item);
    return { cursor: rest.cursor, write: flushed.write + rest.write };
  }
  if (!cursor.dynamic) {
    if (cursor.committed[item.key] === item.body) {
      return { cursor: { ...cursor, held: null }, write: '' };
    }
    return {
      cursor: {
        ...cursor,
        held: null,
        committed: { ...cursor.committed, [item.key]: item.body },
      },
      write: blockText(item.header, item.body, editor.cols) + promptOf(editor),
    };
  }
  if (cursor.liveKey === item.key && cursor.liveHeader === item.header && cursor.liveBody === item.body) {
    return { cursor: { ...cursor, held: null }, write: '' };
  }
  const fresh = cursor.liveKey !== item.key;
  const answer = `${fresh ? '\n' : ''}${item.header}\n${renderMarkdown(item.body, editor.cols)}`;
  const prompt = promptOf(editor);
  const paint = answer + prompt;
  const erase = eraseLines(cursor.liveKey === item.key ? cursor.regionLines : cursor.promptLines);
  return {
    cursor: {
      ...cursor,
      held: null,
      committed: { ...cursor.committed, [item.key]: item.body },
      liveKey: item.key,
      liveHeader: item.header,
      liveBody: item.body,
      liveLines: lineCount(answer),
      promptLines: lineCount(prompt),
      regionLines: lineCount(paint),
    },
    write: erase + paint,
  };
}

export function renderPrompt(cursor: FeedCursor, editor: EditorState): { cursor: FeedCursor; write: string } {
  const prompt = promptOf(editor);
  const promptLines = lineCount(prompt);
  if (!cursor.dynamic) {
    return { cursor: { ...cursor, promptLines, regionLines: promptLines }, write: prompt };
  }
  const regionLines = cursor.liveKey ? Math.max(promptLines, cursor.regionLines + (promptLines - cursor.promptLines)) : promptLines;
  return { cursor: { ...cursor, promptLines, regionLines }, write: eraseLines(cursor.promptLines) + prompt };
}

export function repaintLive(cursor: FeedCursor, editor: EditorState): { cursor: FeedCursor; write: string } {
  if (!cursor.dynamic || cursor.liveKey === null || cursor.liveBody === null) {
    return renderPrompt(cursor, editor);
  }
  return renderFeedUpdate({ ...cursor, liveBody: null }, editor, {
    key: cursor.liveKey,
    header: cursor.liveHeader ?? 'Relay',
    body: cursor.liveBody,
    partial: true,
  });
}

export function flushFeed(cursor: FeedCursor, editor: EditorState): { cursor: FeedCursor; write: string } {
  if (!cursor.held) {
    return { cursor, write: '' };
  }
  const held = cursor.held;
  return renderFeedUpdate({ ...cursor, held: null, dynamic: false }, editor, { ...held, partial: false });
}

export function originLabel(origin: 'local' | 'telegram' | 'agent' | 'system'): string {
  switch (origin) {
    case 'local':
      return 'Windows';
    case 'telegram':
      return 'Telegram';
    case 'agent':
      return 'Grok';
    case 'system':
      return 'Relay';
    default: {
      const unexpected: never = origin;
      return String(unexpected);
    }
  }
}
