import { ANSI } from "./ansi.ts";

const SPINNER_FRAMES = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"];

export interface SpinnerOptions {
  write: (text: string) => void;
  /** Optional coordinated live region (e.g. above a pinned input prompt). */
  liveWrite?: (text: string) => void;
  liveClear?: () => void;
  isTTY?: boolean;
  color?: boolean;
  intervalMs?: number;
  columns?: number;
}

function truncate(text: string, maxLength: number): string {
  if (text.length <= maxLength) return text;
  if (maxLength <= 1) return text.slice(0, Math.max(0, maxLength));
  return `${text.slice(0, maxLength - 1)}…`;
}

/**
 * Lightweight zero-dependency terminal spinner for indicating "Thinking..."
 * while waiting on the model or tool execution, clearing its line cleanly
 * before streamed text or tool output is written.
 */
export class ThinkingSpinner {
  private readonly write: (text: string) => void;
  private readonly liveWrite?: (text: string) => void;
  private readonly liveClear?: () => void;
  private readonly isTTY: boolean;
  private readonly color: boolean;
  private readonly intervalMs: number;
  private readonly columns: number;
  private timer: ReturnType<typeof setInterval> | null = null;
  private frameIdx = 0;
  private active = false;
  private label = "Thinking...";

  constructor(options: SpinnerOptions) {
    this.write = options.write;
    this.liveWrite = options.liveWrite;
    this.liveClear = options.liveClear;
    this.isTTY = options.isTTY ?? false;
    this.color = options.color ?? false;
    this.intervalMs = options.intervalMs ?? 80;
    this.columns = Math.max(2, options.columns ?? 80);
  }

  start(label = "Thinking..."): void {
    if (!this.isTTY) return;
    if (this.active && this.label === label) return;
    this.label = label;
    if (!this.active) {
      this.active = true;
      this.frameIdx = 0;
      this.draw();
      this.timer = setInterval(() => {
        this.frameIdx = (this.frameIdx + 1) % SPINNER_FRAMES.length;
        this.draw();
      }, this.intervalMs);
      this.timer.unref?.();
    } else {
      this.draw();
    }
  }

  stop(): void {
    if (!this.active) return;
    this.active = false;
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
    if (this.isTTY) {
      if (this.liveClear) {
        this.liveClear();
      } else {
        this.write("\r\x1b[2K");
      }
    }
  }

  isActive(): boolean {
    return this.active;
  }

  private draw(): void {
    const frame = SPINNER_FRAMES[this.frameIdx];
    // Leave the last column unused: writing there can trigger an automatic
    // wrap, leaving stale frames behind when only the current row is cleared.
    const label = truncate(this.label, Math.max(0, this.columns - 3));
    const text = this.color
      ? `${ANSI.cyan}${frame}${ANSI.reset} ${ANSI.dim}${label}${ANSI.reset}`
      : `${frame} ${label}`;
    if (this.liveWrite) {
      this.liveWrite(text);
    } else {
      this.write(`\r\x1b[2K${text}`);
    }
  }
}
