const PATTERNS: readonly RegExp[] = [
  /\b\d{6,}:[A-Za-z0-9_-]{20,}\b/g,
  /\bBearer\s+[A-Za-z0-9._~+/-]{8,}/gi,
  /\bsk-[A-Za-z0-9_-]{8,}\b/g,
  /\b(?:api[_-]?key|token|secret)\s*[:=]\s*\S+/gi,
];

export function redact(text: string): string {
  let output = text;
  for (const pattern of PATTERNS) {
    output = output.replace(pattern, '[redactado]');
  }
  return output;
}

export function redactError(token: string, error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  if (token.length === 0) {
    return redact(message);
  }
  return redact(message.split(token).join('[redactado]'));
}
