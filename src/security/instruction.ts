export const MAX_INSTRUCTION_LENGTH = 4000;

export type InstructionValidation =
  | { ok: true; text: string }
  | { ok: false; reason: 'empty' | 'too_long' | 'control_chars' | 'ansi' };

const CONTROL = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/;
const ANSI = /\u001b(?:[@-Z\\-_]|\[[0-?]*[ -/]*[@-~]|\][^\u0007]*(?:\u0007|\u001b\\))/;

export function validateInstruction(input: string): InstructionValidation {
  const text = input.replace(/\r\n/g, '\n').trim();
  if (text.length === 0) {
    return { ok: false, reason: 'empty' };
  }
  if (text.length > MAX_INSTRUCTION_LENGTH) {
    return { ok: false, reason: 'too_long' };
  }
  if (text.includes('\u001b') || ANSI.test(text)) {
    return { ok: false, reason: 'ansi' };
  }
  if (CONTROL.test(text)) {
    return { ok: false, reason: 'control_chars' };
  }
  return { ok: true, text };
}
