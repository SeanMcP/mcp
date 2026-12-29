import { ANSI } from "./ansi.ts";

const SPINNER_FRAMES = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"];

export interface SpinnerOptions {
  write: (text: string) => void;
  isTTY?: boolean;
  color?: boolean;
  intervalMs?: number;
}

/**
 * Lightweight zero-dependency terminal spinner for indicating "Thinking..."
 * while waiting on the model or tool execution, clearing its line cleanly
 * before streamed text or tool output is written.
 */
export class ThinkingSpinner {
  private readonly write: (text: string) => void;
  private readonly isTTY: boolean;
  private readonly color: boolean;
  private readonly intervalMs: number;
  private timer: ReturnType<typeof setInterval> | null = null;
  private frameIdx = 0;
  private active = false;
  private label = "Thinking...";

  constructor(options: SpinnerOptions) {
    this.write = options.write;
    this.isTTY = options.isTTY ?? false;
    this.color = options.color ?? false;
    this.intervalMs = options.intervalMs ?? 80;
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
      this.write("\r\x1b[2K");
    }
  }

  isActive(): boolean {
    return this.active;
  }

  private draw(): void {
    const frame = SPINNER_FRAMES[this.frameIdx];
    const text = this.color
      ? `\r\x1b[2K${ANSI.cyan}${frame}${ANSI.reset} ${ANSI.dim}${this.label}${ANSI.reset}`
      : `\r\x1b[2K${frame} ${this.label}`;
    this.write(text);
  }
}
