import { homedir } from "node:os";

/**
 * Shorten an absolute path under the user's home directory to use `~` / `~/`.
 */
export function formatPath(path: string, home: string = homedir()): string {
  if (!path) return path;
  const normalizedHome = home.endsWith("/") && home.length > 1 ? home.slice(0, -1) : home;
  if (path === normalizedHome) return "~";
  if (path.startsWith(`${normalizedHome}/`)) {
    return `~/${path.slice(normalizedHome.length + 1)}`;
  }
  return path;
}

/**
 * Replace any occurrences of the user's home directory path within arbitrary
 * user-facing text (e.g., tool summaries or previews) with `~` / `~/`.
 */
export function shortenHomeInText(text: string, home: string = homedir()): string {
  if (!text) return text;
  const normalizedHome = home.endsWith("/") && home.length > 1 ? home.slice(0, -1) : home;
  if (!normalizedHome || normalizedHome === "/") return text;
  const escaped = normalizedHome.replace(/[.*+?^${}()|[\]\\]/g, (ch) => `\\${ch}`);
  return text.replace(new RegExp(`${escaped}(?=/|\\b|$)`, "g"), "~");
}
