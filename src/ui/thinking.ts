import type { ThinkingDisplayMode } from "../config/types.ts";
import { ANSI } from "./ansi.ts";

export interface ThinkingDisplayOptions {
  write: (text: string) => void;
  /** Optional coordinated live region (e.g. above a pinned input prompt). */
  liveWrite?: (text: string) => void;
  liveClear?: () => void;
  mode?: ThinkingDisplayMode;
  isTTY?: boolean;
  color?: boolean;
  columns?: number;
  tailLines?: number;
  now?: () => number;
}

function truncate(text: string, maxLen: number): string {
  if (maxLen <= 1) return text.slice(0, Math.max(0, maxLen));
  if (text.length <= maxLen) return text;
  return `${text.slice(0, maxLen - 1)}…`;
}

function countWords(text: string): number {
  const trimmed = text.trim();
  if (!trimmed) return 0;
  return trimmed.split(/\s+/).length;
}

function extractLatestSnippet(text: string): string {
  const lines = text
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l.length > 0);
  if (lines.length === 0) return "";
  return lines[lines.length - 1].replace(/\s+/g, " ");
}

function extractTailLines(text: string, count: number, maxWidth: number): string[] {
  const rawLines = text
    .split(/\r?\n/)
    .map((l) => l.replace(/\s+/g, " ").trim())
    .filter((l) => l.length > 0);
  const tail = rawLines.slice(-count);
  return tail.map((line) => truncate(line, maxWidth));
}

/**
 * Renders streamed model reasoning in either:
 * - `compact` (default): single-line live preview that collapses to a concise summary.
 * - `tail`: rolling 3-line tail box updated in place on TTY, collapsing to a summary.
 */
export class ThinkingDisplay {
  private readonly write: (text: string) => void;
  private readonly liveWrite?: (text: string) => void;
  private readonly liveClear?: () => void;
  private mode: ThinkingDisplayMode;
  private readonly isTTY: boolean;
  private readonly color: boolean;
  private readonly columns: number;
  private readonly tailLines: number;
  private readonly now: () => number;

  private active = false;
  private buffer = "";
  private startedAt = 0;
  private renderedLines = 0;

  constructor(options: ThinkingDisplayOptions) {
    this.write = options.write;
    this.liveWrite = options.liveWrite;
    this.liveClear = options.liveClear;
    this.mode = options.mode ?? "compact";
    this.isTTY = options.isTTY ?? false;
    this.color = options.color ?? false;
    this.columns = Math.max(30, options.columns ?? 80);
    this.tailLines = Math.max(2, options.tailLines ?? 3);
    this.now = options.now ?? (() => Date.now());
  }

  setMode(mode: ThinkingDisplayMode): void {
    this.mode = mode;
  }

  isActive(): boolean {
    return this.active;
  }

  push(delta: string): void {
    if (!delta) return;
    if (!this.active) {
      this.active = true;
      this.buffer = "";
      this.startedAt = this.now();
      this.renderedLines = 0;
    }
    this.buffer += delta;
    if (!this.isTTY) return;

    if (this.mode === "tail") {
      this.renderTail();
    } else {
      this.renderCompact();
    }
  }

  finish(): void {
    if (!this.active) return;
    const elapsedMs = Math.max(0, this.now() - this.startedAt);
    const words = countWords(this.buffer);

    this.clearLive();
    this.active = false;
    this.buffer = "";
    this.startedAt = 0;

    if (words === 0) return;

    const secs = (elapsedMs / 1000).toFixed(1);
    const summary = `⋯ thought for ${secs}s (${words} ${words === 1 ? "word" : "words"})`;
    const styled = this.color ? `${ANSI.dim}${summary}${ANSI.reset}` : summary;
    this.write(`${styled}\n`);
  }

  reset(): void {
    if (!this.active) return;
    this.clearLive();
    this.active = false;
    this.buffer = "";
    this.startedAt = 0;
  }

  private renderCompact(): void {
    const snippet = extractLatestSnippet(this.buffer);
    const prefix = "⋯ thinking: ";
    const avail = Math.max(10, this.columns - prefix.length - 1);
    const line = `${prefix}${truncate(snippet, avail)}`;
    const styled = this.color ? `${ANSI.dim}${line}${ANSI.reset}` : line;
    if (this.liveWrite) this.liveWrite(styled);
    else this.write(`\r\x1b[2K${styled}`);
    this.renderedLines = 1;
  }

  private renderTail(): void {
    if (!this.liveWrite) this.clearLive();
    const contentWidth = Math.max(10, this.columns - 4);
    const lines = extractTailLines(this.buffer, this.tailLines, contentWidth);
    if (lines.length === 0) return;

    const header = this.color
      ? `${ANSI.cyan}⋯${ANSI.reset} ${ANSI.dim}thinking${ANSI.reset}`
      : "⋯ thinking";
    const body = lines.map((l) =>
      this.color ? `${ANSI.dim}│ ${l}${ANSI.reset}` : `│ ${l}`,
    );
    const all = [header, ...body];
    const frame = all.join("\n");
    if (this.liveWrite) this.liveWrite(frame);
    else this.write(frame);
    this.renderedLines = all.length;
  }

  private clearLive(): void {
    if (!this.isTTY || this.renderedLines === 0) return;
    if (this.liveClear) {
      this.liveClear();
      this.renderedLines = 0;
      return;
    }
    if (this.renderedLines === 1) {
      this.write("\r\x1b[2K");
    } else {
      // Move up to the first rendered line, clearing each line along the way.
      let seq = "\r\x1b[2K";
      for (let i = 1; i < this.renderedLines; i++) {
        seq += "\x1b[1A\r\x1b[2K";
      }
      this.write(seq);
    }
    this.renderedLines = 0;
  }
}
