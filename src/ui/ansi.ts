export const ANSI = {
  reset: "\x1b[0m",
  bold: "\x1b[1m",
  boldOff: "\x1b[22m",
  dim: "\x1b[2m",
  dimOff: "\x1b[22m",
  italic: "\x1b[3m",
  italicOff: "\x1b[23m",
  underline: "\x1b[4m",
  underlineOff: "\x1b[24m",
  strike: "\x1b[9m",
  strikeOff: "\x1b[29m",
  fgReset: "\x1b[39m",
  red: "\x1b[31m",
  green: "\x1b[32m",
  yellow: "\x1b[33m",
  blue: "\x1b[34m",
  magenta: "\x1b[35m",
  cyan: "\x1b[36m",
  gray: "\x1b[90m",
};

// Matches SGR color codes and OSC 8 hyperlinks.
const ANSI_REGEX = /\x1b(?:\[[0-9;]*m|\][^\x07\x1b]*(?:\x07|\x1b\\))/g;

/** Shortens text to `maxLength` chars, ending with … when cut. */
export function truncate(text: string, maxLength: number): string {
  if (text.length <= maxLength) return text;
  if (maxLength <= 1) return text.slice(0, Math.max(0, maxLength));
  return `${text.slice(0, maxLength - 1)}…`;
}

export function stripAnsi(text: string): string {
  return text.replace(ANSI_REGEX, "");
}
