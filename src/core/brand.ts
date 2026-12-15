export const BRAND = {
  name: 'Aeropink Relay',
  packageName: 'aeropink-relay',
  version: '0.2.2',
  mark: 'aeropink',
  site: 'https://aeropink.dev',
} as const;

export const VIOLET = '\u001b[38;2;124;92;255m';
export const DIM = '\u001b[2m';
export const RESET = '\u001b[0m';

export function brandLine(color: boolean): string {
  if (!color) {
    return `${BRAND.mark} relay ${BRAND.version}`;
  }
  return `${VIOLET}${BRAND.mark} relay${RESET} ${DIM}${BRAND.version}${RESET}`;
}
