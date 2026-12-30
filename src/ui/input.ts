import {
  readClipboardImage,
  readClipboardText,
  tryLoadImageFromPastedPath,
} from "./clipboard.ts";
import type { ImageAttachment } from "../providers/types.ts";
import { ANSI, stripAnsi } from "./ansi.ts";

export interface PromptSuggestion {
  label: string;
  insertText: string;
  description?: string;
}

export interface PromptSuggestionResult {
  items: PromptSuggestion[];
  substring: string;
}

export type PromptInput = NodeJS.ReadableStream & {
  isTTY?: boolean;
  isRaw?: boolean;
  setRawMode?: (mode: boolean) => void;
  resume?: () => void;
  pause?: () => void;
};

export type PromptOutput = NodeJS.WritableStream & {
  columns?: number;
  isTTY?: boolean;
};

export interface ReadPromptOptions {
  prompt: string;
  input?: PromptInput;
  output?: PromptOutput;
  completer?: (line: string) => Promise<[string[], string]> | [string[], string];
  suggest?: (
    lineBeforeCursor: string,
  ) => PromptSuggestionResult | Promise<PromptSuggestionResult>;
  clipboardImageReader?: () => Promise<ImageAttachment | null>;
  clipboardTextReader?: () => Promise<string | null>;
  imagePathLoader?: (rawText: string) => Promise<ImageAttachment | null>;
  history?: string[];
  color?: boolean;
  /** Draw a horizontal stroke above and below the prompt (visual only). */
  border?: boolean;
  /** Optional status line rendered immediately beneath the input area. */
  footer?: string | (() => string | undefined);
}

export interface InteractivePromptOptions extends ReadPromptOptions {
  /** Called whenever the user presses Enter while a turn is active. */
  onQueue?: (result: PromptResult, queueLength: number) => void;
  /** Called when the user presses Ctrl+C on an empty buffer during an active turn. */
  onCancel?: () => void;
  /** Called on EOF (Ctrl+D on empty buffer when idle, or stdin end). */
  onEof?: () => void;
}

export interface InteractivePrompt {
  start(): void;
  stop(): void;
  read(): Promise<PromptResult>;
  setTurnActive(active: boolean): void;
  readonly queueLength: number;
  clearQueued(): void;
  /** Stream arbitrary text (may be partial lines); renders above the pinned input. */
  write(text: string): void;
  /** Write a complete line or block above the pinned input, preserving the current draft. */
  writeAbove(text: string): void;
  /** Replace the transient status/spinner/thinking region above the pinned input. */
  writeStatus(text: string): void;
  /** Clear the transient status region above the pinned input. */
  clearStatus(): void;
  /** Commit any unfinished streamed partial line above the pinned input. */
  flush(): void;
  /** Redraw the pinned input (e.g. after footer changes). */
  refresh(): void;
  /** Clear screen and redraw the pinned input. */
  clearScreen(): void;
  /** Temporarily release stdin/raw-mode and hide the input while keeping the draft intact. */
  suspend(): void;
  /** Re-acquire stdin/raw-mode and redraw the preserved draft. */
  resume(): void;
}

export interface PromptResult {
  text: string;
  images: ImageAttachment[];
  hadContent?: boolean;
  cancelled?: boolean;
  eof?: boolean;
  queued?: boolean;
}

export const BRACKETED_PASTE_ON = "\x1b[?2004h";
export const BRACKETED_PASTE_OFF = "\x1b[?2004l";
const PASTE_START = "\x1b[200~";
const PASTE_END = "\x1b[201~";

/**
 * Pure parser for splitting raw terminal input into keystrokes and bracketed
 * paste payloads, handling escape sequences split across chunks.
 */
export class BracketedPasteStreamParser {
  private buffer = "";
  private inPaste = false;
  private emittedInCurrentPaste = false;

  feed(chunk: string): Array<{ type: "key" | "paste"; data: string }> {
    this.buffer += chunk;
    const events: Array<{ type: "key" | "paste"; data: string }> = [];

    while (this.buffer.length > 0) {
      if (!this.inPaste) {
        const startIdx = this.buffer.indexOf(PASTE_START);
        if (startIdx === -1) {
          const hold = longestPartialSuffix(this.buffer, PASTE_START);
          const emitLen = this.buffer.length - hold;
          if (emitLen > 0) {
            events.push({ type: "key", data: this.buffer.slice(0, emitLen) });
            this.buffer = this.buffer.slice(emitLen);
          }
          break;
        }
        if (startIdx > 0) {
          events.push({ type: "key", data: this.buffer.slice(0, startIdx) });
        }
        this.buffer = this.buffer.slice(startIdx + PASTE_START.length);
        this.inPaste = true;
        this.emittedInCurrentPaste = false;
      } else {
        const endIdx = this.buffer.indexOf(PASTE_END);
        if (endIdx === -1) {
          const hold = longestPartialSuffix(this.buffer, PASTE_END);
          const emitLen = this.buffer.length - hold;
          if (emitLen > 0) {
            events.push({ type: "paste", data: this.buffer.slice(0, emitLen) });
            this.buffer = this.buffer.slice(emitLen);
            this.emittedInCurrentPaste = true;
          }
          break;
        }
        if (endIdx > 0 || !this.emittedInCurrentPaste) {
          events.push({ type: "paste", data: this.buffer.slice(0, endIdx) });
        }
        this.buffer = this.buffer.slice(endIdx + PASTE_END.length);
        this.inPaste = false;
        this.emittedInCurrentPaste = false;
      }
    }

    return events;
  }

  isInPaste(): boolean {
    return this.inPaste;
  }

  hasPendingPrefix(): boolean {
    return !this.inPaste && this.buffer.length > 0;
  }

  flush(): Array<{ type: "key" | "paste"; data: string }> {
    if (!this.buffer) return [];
    const data = this.buffer;
    this.buffer = "";
    const type = this.inPaste ? "paste" : "key";
    this.inPaste = false;
    return [{ type, data }];
  }
}

function longestPartialSuffix(text: string, marker: string): number {
  const maxCheck = Math.min(text.length, marker.length - 1);
  for (let len = maxCheck; len >= 1; len--) {
    if (text.endsWith(marker.slice(0, len))) {
      return len;
    }
  }
  return 0;
}

export function normalizePastedText(raw: string): string {
  return raw.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
}

export function formatPasteMarker(text: string, pasteIndex: number): string {
  const lines = text.split("\n").length;
  const chars = text.length;
  return `[Pasted text #${pasteIndex}: ${lines} lines, ${chars} chars]`;
}

export function formatImageMarker(
  imageIndex: number,
  image: ImageAttachment,
): string {
  const kb = Math.max(1, Math.round((image.base64.length * 3) / 4 / 1024));
  const ext = (image.mimeType.split("/")[1] ?? "img").replace("jpeg", "jpg");
  const label = image.label ? ` (${image.label})` : "";
  return `[Image #${imageIndex}: ${ext}, ~${kb}KB${label}]`;
}

type BufferSegment =
  | { kind: "text"; text: string }
  | { kind: "paste"; text: string; marker: string }
  | { kind: "image"; image: ImageAttachment; marker: string };

/**
 * Editable prompt buffer that represents typed text as individual chars
 * and pasted multiline blocks / images as atomic tokens so backspace removes
 * an entire attachment or paste cleanly while submitting sends the full text
 * and image payloads.
 */
export class PromptBuffer {
  private segments: BufferSegment[] = [];
  private cursor = 0; // index in display units where each paste/image marker counts as 1 unit? No: let's track segment/char cursor or keep simple:
  // Actually, keeping a list of tokens where each char is 1 token or paste/image is 1 atomic token makes cursor movement super clean!
  private pasteCount = 0;
  private imageCount = 0;

  private tokens(): Array<
    | { kind: "char"; ch: string }
    | { kind: "paste"; text: string; marker: string }
    | { kind: "image"; image: ImageAttachment; marker: string }
  > {
    const out: Array<
      | { kind: "char"; ch: string }
      | { kind: "paste"; text: string; marker: string }
      | { kind: "image"; image: ImageAttachment; marker: string }
    > = [];
    for (const seg of this.segments) {
      if (seg.kind === "text") {
        for (const ch of seg.text) out.push({ kind: "char", ch });
      } else {
        out.push(seg);
      }
    }
    return out;
  }

  private setFromTokens(
    toks: Array<
      | { kind: "char"; ch: string }
      | { kind: "paste"; text: string; marker: string }
      | { kind: "image"; image: ImageAttachment; marker: string }
    >,
  ): void {
    const next: BufferSegment[] = [];
    for (const tok of toks) {
      if (tok.kind === "char") {
        const prev = next[next.length - 1];
        if (prev && prev.kind === "text") {
          prev.text += tok.ch;
        } else {
          next.push({ kind: "text", text: tok.ch });
        }
      } else {
        next.push(tok);
      }
    }
    this.segments = next;
  }

  get tokenLength(): number {
    return this.tokens().length;
  }

  isEmpty(): boolean {
    return this.segments.length === 0;
  }

  insertText(str: string): void {
    const toks = this.tokens();
    const chars = [...str].map((ch) => ({ kind: "char" as const, ch }));
    toks.splice(this.cursor, 0, ...chars);
    this.setFromTokens(toks);
    this.cursor += chars.length;
  }

  insertPaste(rawText: string): string {
    const normalized = normalizePastedText(rawText);
    // Single short line without newlines: insert inline as normal editable text
    if (!normalized.includes("\n") && normalized.length < 160) {
      this.insertText(normalized);
      return "";
    }
    this.pasteCount++;
    const marker = formatPasteMarker(normalized, this.pasteCount);
    const toks = this.tokens();
    toks.splice(this.cursor, 0, {
      kind: "paste",
      text: normalized,
      marker,
    });
    this.setFromTokens(toks);
    this.cursor += 1;
    return marker;
  }

  insertImage(image: ImageAttachment): string {
    this.imageCount++;
    const marker = formatImageMarker(this.imageCount, image);
    const toks = this.tokens();
    toks.splice(this.cursor, 0, {
      kind: "image",
      image,
      marker,
    });
    this.setFromTokens(toks);
    this.cursor += 1;
    return marker;
  }

  backspace(): boolean {
    if (this.cursor === 0) return false;
    const toks = this.tokens();
    toks.splice(this.cursor - 1, 1);
    this.setFromTokens(toks);
    this.cursor -= 1;
    return true;
  }

  deleteForward(): boolean {
    const toks = this.tokens();
    if (this.cursor >= toks.length) return false;
    toks.splice(this.cursor, 1);
    this.setFromTokens(toks);
    return true;
  }

  moveLeft(): boolean {
    if (this.cursor === 0) return false;
    this.cursor -= 1;
    return true;
  }

  moveRight(): boolean {
    if (this.cursor >= this.tokenLength) return false;
    this.cursor += 1;
    return true;
  }

  moveWordLeft(): boolean {
    if (this.cursor === 0) return false;
    const toks = this.tokens();
    let idx = this.cursor - 1;
    if (toks[idx].kind !== "char") {
      this.cursor = idx;
      return true;
    }
    while (idx >= 0 && toks[idx].kind === "char" && /\s/.test((toks[idx] as { kind: "char"; ch: string }).ch)) {
      idx--;
    }
    while (idx >= 0 && toks[idx].kind === "char" && !/\s/.test((toks[idx] as { kind: "char"; ch: string }).ch)) {
      idx--;
    }
    this.cursor = idx + 1;
    return true;
  }

  moveWordRight(): boolean {
    const toks = this.tokens();
    if (this.cursor >= toks.length) return false;
    let idx = this.cursor;
    if (toks[idx].kind !== "char") {
      this.cursor = idx + 1;
      return true;
    }
    while (idx < toks.length && toks[idx].kind === "char" && !/\s/.test((toks[idx] as { kind: "char"; ch: string }).ch)) {
      idx++;
    }
    while (idx < toks.length && toks[idx].kind === "char" && /\s/.test((toks[idx] as { kind: "char"; ch: string }).ch)) {
      idx++;
    }
    this.cursor = idx;
    return true;
  }

  moveHome(): void {
    this.cursor = 0;
  }

  moveEnd(): void {
    this.cursor = this.tokenLength;
  }

  clear(): void {
    this.segments = [];
    this.cursor = 0;
  }

  killToEnd(): void {
    const toks = this.tokens();
    toks.splice(this.cursor);
    this.setFromTokens(toks);
  }

  killToStart(): void {
    const toks = this.tokens();
    toks.splice(0, this.cursor);
    this.setFromTokens(toks);
    this.cursor = 0;
  }

  deleteWordBack(): boolean {
    if (this.cursor === 0) return false;
    const toks = this.tokens();
    let idx = this.cursor - 1;
    // If right after a paste/image token, remove just that token
    if (toks[idx].kind !== "char") {
      toks.splice(idx, 1);
      this.setFromTokens(toks);
      this.cursor = idx;
      return true;
    }
    while (idx >= 0 && toks[idx].kind === "char" && /\s/.test((toks[idx] as { kind: "char"; ch: string }).ch)) {
      idx--;
    }
    while (idx >= 0 && toks[idx].kind === "char" && !/\s/.test((toks[idx] as { kind: "char"; ch: string }).ch)) {
      idx--;
    }
    const newCursor = idx + 1;
    toks.splice(newCursor, this.cursor - newCursor);
    this.setFromTokens(toks);
    this.cursor = newCursor;
    return true;
  }

  /**
   * Plain typed text up to cursor (used for `@path` tab completion).
   */
  getTextBeforeCursor(): string {
    const toks = this.tokens().slice(0, this.cursor);
    return toks
      .map((t) => (t.kind === "char" ? t.ch : t.marker))
      .join("");
  }

  replaceBeforeCursor(oldSuffix: string, replacement: string): void {
    const toks = this.tokens();
    const removeCount = [...oldSuffix].length;
    if (removeCount > this.cursor) return;
    const start = this.cursor - removeCount;
    const repChars = [...replacement].map((ch) => ({
      kind: "char" as const,
      ch,
    }));
    toks.splice(start, removeCount, ...repChars);
    this.setFromTokens(toks);
    this.cursor = start + repChars.length;
  }

  getDisplayInfo(): { display: string; cursorOffset: number } {
    const toks = this.tokens();
    let display = "";
    let cursorOffset = 0;
    for (let i = 0; i < toks.length; i++) {
      const tok = toks[i];
      const chunk = tok.kind === "char" ? tok.ch : tok.marker;
      if (i < this.cursor) {
        cursorOffset += chunk.length;
      }
      display += chunk;
    }
    return { display, cursorOffset };
  }

  buildPayload(): { text: string; images: ImageAttachment[] } {
    const parts: string[] = [];
    const images: ImageAttachment[] = [];
    for (const seg of this.segments) {
      if (seg.kind === "text") {
        parts.push(seg.text);
      } else if (seg.kind === "paste") {
        parts.push(seg.text);
      } else if (seg.kind === "image") {
        images.push(seg.image);
      }
    }
    return {
      text: parts.join(""),
      images,
    };
  }
}

function countDisplayRows(text: string, cols: number): number {
  const lines = text.split("\n");
  return lines.reduce(
    (acc, line) =>
      acc + Math.max(1, Math.ceil(Math.max(1, stripAnsi(line).length) / cols)),
    0,
  );
}

function formatPreviewLines(
  suggestions: PromptSuggestion[],
  selectedIdx: number,
  cols: number,
  useColor: boolean,
): string[] {
  if (suggestions.length === 0) return [];
  const maxVisible = 8;
  const total = suggestions.length;
  const start = Math.max(
    0,
    Math.min(selectedIdx - Math.floor(maxVisible / 2), total - maxVisible),
  );
  const windowItems = suggestions.slice(start, start + maxVisible);
  const maxLabelWidth = Math.min(
    34,
    Math.max(...windowItems.map((it) => it.label.length)),
  );

  const lines: string[] = [];
  for (let i = 0; i < windowItems.length; i++) {
    const item = windowItems[i];
    const absIdx = start + i;
    const isSelected = absIdx === selectedIdx;
    const pointer = isSelected ? "›" : " ";
    const paddedLabel = item.label.padEnd(maxLabelWidth);
    const desc = item.description ? `  ${item.description}` : "";
    let line = `${pointer} ${paddedLabel}${desc}`;
    if (line.length > cols - 1) {
      line = `${line.slice(0, Math.max(1, cols - 2))}…`;
    }
    if (useColor) {
      const clippedDesc =
        `${pointer} ${paddedLabel}${desc}`.length > cols - 1
          ? line.slice(2 + paddedLabel.length)
          : desc;
      if (isSelected) {
        lines.push(
          `${ANSI.cyan}${pointer}${ANSI.reset} ${ANSI.bold}${ANSI.cyan}${paddedLabel}${ANSI.reset}${clippedDesc ? `${ANSI.dim}${clippedDesc}${ANSI.reset}` : ""}`,
        );
      } else {
        lines.push(
          `  ${ANSI.cyan}${paddedLabel}${ANSI.reset}${clippedDesc ? `${ANSI.dim}${clippedDesc}${ANSI.reset}` : ""}`,
        );
      }
    } else {
      lines.push(line);
    }
  }
  if (total > maxVisible) {
    let more = `  (${total} matching commands — ↑/↓ to select, Tab to complete)`;
    if (more.length > cols - 1) {
      more = `${more.slice(0, Math.max(1, cols - 2))}…`;
    }
    lines.push(useColor ? `${ANSI.dim}${more}${ANSI.reset}` : more);
  }
  return lines;
}

/**
 * Persistent bottom-pinned interactive prompt controller.
 *
 * Keeps a single raw-mode editor alive for the entire interactive session:
 * - Output (`write`, `writeAbove`, `writeStatus`) atomically erases the prompt,
 *   prints above it, and redraws the live draft underneath inside a synchronized
 *   terminal update (`\x1b[?2026h` ... `\x1b[?2026l`).
 * - Pressing Enter while idle submits immediately; pressing Enter while a turn
 *   is active (`setTurnActive(true)`) queues the full payload (text + images)
 *   without disturbing the running turn.
 * - `suspend()` / `resume()` temporarily release stdin for modal prompts or
 *   shell escapes while preserving the user's draft.
 */
export function createInteractivePrompt(
  options: InteractivePromptOptions,
): InteractivePrompt {
  return createPromptEngine(options, false).controller;
}

/**
 * Interactive single-turn prompt reader with:
 * - Terminal bracketed paste (`\x1b[?2004h` / `\x1b[200~...\x1b[201~`) so long
 *   multiline text & quotes are buffered as one prompt instead of submitting on `\n`
 * - Automatic image detection when pasting an image file path (drag-and-drop / Finder copy)
 * - Clipboard image paste via `Ctrl+V` / `Ctrl+Y` (and fallback when `Cmd+V` yields an empty paste)
 * - `@path` Tab completion
 * - History navigation (Up/Down)
 */
export async function readInteractivePrompt(
  options: ReadPromptOptions,
): Promise<PromptResult> {
  const { controller, oneShotPromise } = createPromptEngine(options, true);
  controller.start();
  return oneShotPromise;
}

function createPromptEngine(
  options: InteractivePromptOptions,
  oneShot: boolean,
): { controller: InteractivePrompt; oneShotPromise: Promise<PromptResult> } {
  const input: PromptInput = options.input ?? process.stdin;
  const output: PromptOutput = options.output ?? process.stdout;
  const clipboardReader = options.clipboardImageReader ?? readClipboardImage;
  const clipboardTextReader = options.clipboardTextReader ?? readClipboardText;
  const imagePathLoader = options.imagePathLoader ?? tryLoadImageFromPastedPath;
  const history = options.history ?? [];
  const useColor = options.color ?? Boolean(output.isTTY && !process.env.NO_COLOR);

  const buf = new PromptBuffer();
  const parser = new BracketedPasteStreamParser();
  let pasteAccumulator = "";
  let historyIdx = history.length;
  let draftBeforeHistory: string | null = null;
  let cursorRowFromTop = 0;
  let rendered = false;
  let transientRows = 0;
  let liveStatus: string | null = null;
  let partialLine = "";
  let activeSuggestions: PromptSuggestionResult = { items: [], substring: "" };
  let selectedSuggestion = 0;
  let previewHidden = false;

  let started = false;
  let stopped = false;
  let suspendDepth = 0;
  let turnActive = false;
  let wasRaw = false;
  let keyEscapeBuf = "";
  let escTimer: ReturnType<typeof setTimeout> | null = null;
  let pastePrefixTimer: ReturnType<typeof setTimeout> | null = null;
  // Serialize async handlers so pasted chunks & keystrokes execute in strict order
  let queue = Promise.resolve();
  const enqueue = (fn: () => void | Promise<void>) => {
    queue = queue.then(fn).catch(() => {});
  };

  const queued: PromptResult[] = [];
  let readWaiter: ((result: PromptResult) => void) | null = null;

  let resolveOneShot!: (result: PromptResult) => void;
  const oneShotPromise = new Promise<PromptResult>((resolve) => {
    resolveOneShot = resolve;
  });

  let lastCols = Math.max(20, output.columns ?? 80);

  const promptVisibleLen = stripAnsi(options.prompt).length;

  const isVisible = () => started && !stopped && suspendDepth === 0;

  const resetDraft = () => {
    buf.clear();
    historyIdx = history.length;
    draftBeforeHistory = null;
    activeSuggestions = { items: [], substring: "" };
    selectedSuggestion = 0;
    previewHidden = false;
  };

  const resolveFooter = (): string | undefined =>
    typeof options.footer === "function" ? options.footer() : options.footer;

  const buildEraseInput = (): string => {
    if (!rendered) return "";
    const up = cursorRowFromTop > 0 ? `\x1b[${cursorRowFromTop}A` : "";
    rendered = false;
    cursorRowFromTop = 0;
    return `${up}\r\x1b[J`;
  };

  const buildEraseAll = (): string => {
    let seq = buildEraseInput();
    if (transientRows > 0) {
      seq += `\x1b[${transientRows}A\r\x1b[J`;
      transientRows = 0;
    }
    return seq;
  };

  const buildTransientBlock = (cols: number): string => {
    const text = partialLine || liveStatus;
    if (!text) {
      transientRows = 0;
      return "";
    }
    // Status is rewritten every spinner frame. A hard newline commits each
    // frame to the scrollback. A bare line leaves the cursor on that row, so
    // the next erase (which starts at the prompt) never covers it. Move down
    // onto a fresh row without committing the status line.
    const normalized = partialLine
      ? text.endsWith("\n")
        ? text.slice(0, -1)
        : text
      : text.replace(/[\r\n]+$/g, "");
    transientRows = countDisplayRows(normalized, cols);
    return partialLine ? `${normalized}\n` : `${normalized}\x1b[1B\r`;
  };

  const buildFinalizedPrompt = (cols: number): string => {
    const { display } = buf.getDisplayInfo();
    const showBorder = Boolean(options.border);
    const stroke = showBorder
      ? useColor
        ? `${ANSI.dim}${"─".repeat(Math.max(1, cols - 1))}${ANSI.reset}`
        : "─".repeat(Math.max(1, cols - 1))
      : "";
    const styledDisplay = useColor
      ? display.replace(
          /\[(Pasted text #\d+: [^\]]+|Image #\d+: [^\]]+)\]/g,
          `${ANSI.cyan}[$1]${ANSI.reset}`,
        )
      : display;
    let out = "";
    if (showBorder) out += `${stroke}\n`;
    out += `${options.prompt}${styledDisplay}`;
    if (showBorder) out += `\n${stroke}`;
    out += "\n";
    return out;
  };

  const buildInputFrame = (
    cols: number,
    opts: { clearPreviewOnly?: boolean } = {},
  ): string => {
    const { display, cursorOffset } = buf.getDisplayInfo();
    const showBorder = Boolean(options.border);
    const stroke = showBorder
      ? useColor
        ? `${ANSI.dim}${"─".repeat(Math.max(1, cols - 1))}${ANSI.reset}`
        : "─".repeat(Math.max(1, cols - 1))
      : "";
    const footerLine = (() => {
      const configured = resolveFooter();
      if (!configured) return "";
      let text = configured;
      const visibleLen = stripAnsi(text).length;
      if (visibleLen > cols - 1) {
        const plain = stripAnsi(text);
        text = `${plain.slice(0, Math.max(1, cols - 2))}…`;
      }
      return useColor ? `${ANSI.dim}${text}${ANSI.reset}` : text;
    })();

    const styledDisplay = useColor
      ? display.replace(
          /\[(Pasted text #\d+: [^\]]+|Image #\d+: [^\]]+)\]/g,
          `${ANSI.cyan}[$1]${ANSI.reset}`,
        )
      : display;

    let frame = "";
    if (showBorder) {
      frame += `${stroke}\n`;
    }
    frame += `${options.prompt}${styledDisplay}`;
    if (showBorder) {
      frame += `\n${stroke}`;
    }

    const totalRows = countDisplayRows(
      `${" ".repeat(promptVisibleLen)}${display}`,
      cols,
    );

    const beforeCursor = `${" ".repeat(promptVisibleLen)}${display.slice(0, cursorOffset)}`;
    const beforeLines = beforeCursor.split("\n");
    let targetRow = showBorder ? 1 : 0;
    for (let i = 0; i < beforeLines.length - 1; i++) {
      targetRow += Math.max(
        1,
        Math.ceil(Math.max(1, beforeLines[i].length) / cols),
      );
    }
    const lastLineLen = beforeLines[beforeLines.length - 1].length;
    const targetRowInLast = Math.floor(lastLineLen / cols);
    const targetCol = lastLineLen % cols;
    targetRow += targetRowInLast;

    const previewLines =
      !opts.clearPreviewOnly &&
      !previewHidden &&
      activeSuggestions.items.length > 0
        ? formatPreviewLines(activeSuggestions.items, selectedSuggestion, cols, useColor)
        : [];

    const belowLines: string[] = [];
    if (footerLine) belowLines.push(footerLine);
    if (previewLines.length > 0) belowLines.push(...previewLines);

    if (belowLines.length > 0) {
      frame += `\n${belowLines.join("\n")}`;
    }

    const belowRows = belowLines.reduce(
      (acc, line) => acc + countDisplayRows(line, cols),
      0,
    );
    const currentBottomRow =
      (showBorder ? 1 + totalRows : totalRows - 1) + belowRows;
    const rowsUp = currentBottomRow - targetRow;
    if (rowsUp > 0) {
      frame += `\x1b[${rowsUp}A`;
    }
    frame += "\r";
    if (targetCol > 0) {
      frame += `\x1b[${targetCol}C`;
    }

    rendered = true;
    cursorRowFromTop = targetRow;
    return frame;
  };

  const render = (opts: { clearPreviewOnly?: boolean; finalize?: boolean } = {}) => {
    if (!isVisible()) return;
    const cols = Math.max(20, output.columns ?? 80);

    if (opts.finalize) {
      const erase = buildEraseInput();
      output.write(`${erase}${buildFinalizedPrompt(cols)}`);
      return;
    }

    // Buffer the entire frame into a single write, wrapped in synchronized
    // output (DEC mode 2026) and cursor hide/show so terminals never paint
    // intermediate cursor positions while clearing/redrawing.
    const erase = rendered ? buildEraseInput() : "\r\x1b[J";
    const frame = `\x1b[?2026h\x1b[?25l${erase}${buildInputFrame(cols, opts)}\x1b[?25h\x1b[?2026l`;
    output.write(frame);
  };

  const redrawWithOutput = (committedText: string) => {
    if (!isVisible()) {
      if (committedText) output.write(committedText);
      return;
    }
    const cols = Math.max(20, output.columns ?? 80);
    const erase = buildEraseAll();
    const transient = buildTransientBlock(cols);
    const inputFrame = buildInputFrame(cols);
    output.write(
      `\x1b[?2026h\x1b[?25l${erase}${committedText}${transient}${inputFrame}\x1b[?25h\x1b[?2026l`,
    );
  };

  const onResize = () => {
    if (!isVisible()) return;
    const nextCols = Math.max(20, output.columns ?? 80);
    if (nextCols !== lastCols) {
      lastCols = nextCols;
      redrawWithOutput("");
    }
  };

  const computeSuggestions = async (): Promise<PromptSuggestionResult> => {
    if (!options.suggest) return { items: [], substring: "" };
    const before = buf.getTextBeforeCursor();
    if (!before.startsWith("/") && !/^\s+\//.test(before)) {
      return { items: [], substring: "" };
    }
    return options.suggest(before);
  };

  const refreshAndRender = async () => {
    const prevKey = activeSuggestions.items.map((i) => i.label).join("\0");
    activeSuggestions = await computeSuggestions();
    if (!isVisible()) return;
    const nextKey = activeSuggestions.items.map((i) => i.label).join("\0");
    if (prevKey !== nextKey) {
      selectedSuggestion = 0;
      previewHidden = false;
    } else if (selectedSuggestion >= activeSuggestions.items.length) {
      selectedSuggestion = Math.max(0, activeSuggestions.items.length - 1);
    }
    render();
  };

  const attachClipboardImage = async (): Promise<boolean> => {
    const img = await clipboardReader();
    if (!img) return false;
    buf.insertImage(img);
    render();
    return true;
  };

  const deliverResult = (result: PromptResult) => {
    if (oneShot) {
      controller.stop();
      resolveOneShot(result);
      return;
    }
    const waiter = readWaiter;
    readWaiter = null;
    if (waiter) {
      waiter(result);
    } else {
      queued.push(result);
    }
  };

  const detachListeners = () => {
    if (escTimer) {
      clearTimeout(escTimer);
      escTimer = null;
    }
    if (pastePrefixTimer) {
      clearTimeout(pastePrefixTimer);
      pastePrefixTimer = null;
    }
    keyEscapeBuf = "";
    input.off("data", onData);
    input.off("end", onEnd);
    output.off("resize", onResize);
    if (input.isTTY) {
      output.write(BRACKETED_PASTE_OFF);
      if (!wasRaw) {
        input.setRawMode?.(false);
      }
    }
    input.pause?.();
  };

  const attachListeners = () => {
    if (input.isTTY) {
      input.setRawMode?.(true);
      output.write(BRACKETED_PASTE_ON);
    }
    input.resume?.();
    input.on("data", onData);
    input.on("end", onEnd);
    output.on("resize", onResize);
  };

  const handleCompletePaste = async (rawPaste: string) => {
    if (!isVisible()) return;
    const trimmed = rawPaste.trim();
    if (!trimmed) {
      // An empty bracketed paste happens on macOS when the user presses Cmd+V
      // while an image (screenshot, etc.) is on the clipboard!
      const attached = await attachClipboardImage();
      if (!attached) {
        render();
      }
      return;
    }

    // If the pasted payload is a path to an image file (drag-and-drop / Finder copy), attach it as an image
    const imgFromPath = await imagePathLoader(rawPaste);
    if (!isVisible()) return;
    if (imgFromPath) {
      buf.insertImage(imgFromPath);
      await refreshAndRender();
      return;
    }

    buf.insertPaste(rawPaste);
    await refreshAndRender();
  };

  const pasteFromClipboard = async (): Promise<boolean> => {
    if (await attachClipboardImage()) return true;
    const clipText = await clipboardTextReader();
    if (!isVisible()) return true;
    if (clipText) {
      const imgFromPath = await imagePathLoader(clipText);
      if (!isVisible()) return true;
      if (imgFromPath) {
        buf.insertImage(imgFromPath);
      } else {
        buf.insertPaste(clipText);
      }
      await refreshAndRender();
      return true;
    }
    return false;
  };

  const handleClipboardPasteKey = async () => {
    const pasted = await pasteFromClipboard();
    if (!pasted) {
      if (oneShot) {
        render({ clearPreviewOnly: true, finalize: true });
        output.write("[clipboard is empty]\n");
        render();
      } else {
        controller.writeAbove("[clipboard is empty]");
      }
    }
  };

  const handleTab = async () => {
    if (!isVisible()) return;
    // When live slash suggestions are active and visible, Tab completes the highlighted item
    if (
      options.suggest &&
      !previewHidden &&
      activeSuggestions.items.length > 0
    ) {
      const chosen =
        activeSuggestions.items[selectedSuggestion] ??
        activeSuggestions.items[0];
      buf.replaceBeforeCursor(activeSuggestions.substring, chosen.insertText);
      await refreshAndRender();
      return;
    }

    if (!options.completer) return;
    const before = buf.getTextBeforeCursor();
    const [candidates, substring] = await options.completer(before);
    if (!isVisible()) return;
    if (candidates.length === 0) return;
    if (candidates.length === 1) {
      buf.replaceBeforeCursor(substring, candidates[0]);
      await refreshAndRender();
      return;
    }
    // Multiple candidates: apply longest common prefix if longer than substring, and list matches
    const lcp = longestCommonPrefix(candidates);
    if (lcp.length > substring.length) {
      buf.replaceBeforeCursor(substring, lcp);
    }
    if (oneShot) {
      render({ clearPreviewOnly: true, finalize: true });
      output.write(`${candidates.join("  ")}\n`);
      await refreshAndRender();
    } else {
      controller.writeAbove(candidates.join("  "));
      await refreshAndRender();
    }
  };

  const processKeySequence = async (seq: string) => {
    if (!isVisible()) return;

    // Ctrl+C
    if (seq === "\x03") {
      if (oneShot) {
        render({ clearPreviewOnly: true, finalize: true });
        deliverResult({
          text: "",
          images: [],
          hadContent: !buf.isEmpty(),
          cancelled: true,
        });
        return;
      }
      if (!buf.isEmpty()) {
        resetDraft();
        render();
        return;
      }
      if (turnActive) {
        options.onCancel?.();
        return;
      }
      deliverResult({
        text: "",
        images: [],
        hadContent: false,
        cancelled: true,
      });
      return;
    }

    // Escape key -> dismiss live autocomplete preview if open
    if (seq === "\x1b") {
      if (!previewHidden && activeSuggestions.items.length > 0) {
        previewHidden = true;
        render();
      }
      return;
    }

    // Ctrl+D on empty buffer -> EOF
    if (seq === "\x04") {
      if (buf.isEmpty()) {
        if (oneShot) {
          render({ clearPreviewOnly: true, finalize: true });
          deliverResult({ text: "", images: [], eof: true });
          return;
        }
        if (turnActive) {
          return;
        }
        options.onEof?.();
        deliverResult({ text: "", images: [], eof: true });
        return;
      }
      if (buf.deleteForward()) await refreshAndRender();
      return;
    }

    // Ctrl+V (\x16) or Ctrl+Y (\x19) -> attach image (or text fallback) from clipboard
    if (seq === "\x16" || seq === "\x19") {
      await handleClipboardPasteKey();
      return;
    }

    // Enter (\r or \n)
    if (seq === "\r" || seq === "\n") {
      const { text, images } = buf.buildPayload();
      if (oneShot) {
        render({ clearPreviewOnly: true, finalize: true });
        deliverResult({ text, images });
        return;
      }
      if (!text.trim() && images.length === 0) {
        return;
      }
      if (turnActive) {
        resetDraft();
        const queuedResult: PromptResult = { text, images, queued: true };
        queued.push(queuedResult);
        render();
        options.onQueue?.(queuedResult, queued.length);
        return;
      }
      // Idle submit: print the submitted prompt above, reset draft, and keep
      // the empty input pinned at the bottom.
      const cols = Math.max(20, output.columns ?? 80);
      const finalized = buildFinalizedPrompt(cols);
      resetDraft();
      redrawWithOutput(finalized);
      deliverResult({ text, images });
      return;
    }

    // Alt+Enter / Shift+Enter common escape sequences -> insert literal newline
    if (seq === "\x1b\r" || seq === "\x1b\n" || seq === "\x1b[13;2u" || seq === "\x1b[27;2;13~") {
      buf.insertText("\n");
      await refreshAndRender();
      return;
    }

    // Tab
    if (seq === "\t") {
      await handleTab();
      return;
    }

    // Backspace / DEL
    if (seq === "\x7f" || seq === "\x08") {
      if (buf.backspace()) await refreshAndRender();
      return;
    }

    // Ctrl+W or Alt+Backspace -> delete previous word / token
    if (seq === "\x17" || seq === "\x1b\x7f" || seq === "\x1b\x08") {
      if (buf.deleteWordBack()) await refreshAndRender();
      return;
    }

    // Ctrl+U -> clear to start
    if (seq === "\x15") {
      buf.killToStart();
      await refreshAndRender();
      return;
    }

    // Ctrl+K -> clear to end
    if (seq === "\x0b") {
      buf.killToEnd();
      await refreshAndRender();
      return;
    }

    // Ctrl+A / Home
    if (seq === "\x01" || seq === "\x1b[H" || seq === "\x1bOH" || seq === "\x1b[1~") {
      buf.moveHome();
      await refreshAndRender();
      return;
    }

    // Ctrl+E / End
    if (seq === "\x05" || seq === "\x1b[F" || seq === "\x1bOF" || seq === "\x1b[4~") {
      buf.moveEnd();
      await refreshAndRender();
      return;
    }

    // Delete forward
    if (seq === "\x1b[3~") {
      if (buf.deleteForward()) await refreshAndRender();
      return;
    }

    // Word left / right (Option+Arrow, Ctrl+Arrow, Meta+b/f)
    if (
      seq === "\x1bb" ||
      seq === "\x1b[1;3D" ||
      seq === "\x1b[1;5D" ||
      seq === "\x1b[1;9D" ||
      seq === "\x1b\x1b[D"
    ) {
      if (buf.moveWordLeft()) await refreshAndRender();
      return;
    }
    if (
      seq === "\x1bf" ||
      seq === "\x1b[1;3C" ||
      seq === "\x1b[1;5C" ||
      seq === "\x1b[1;9C" ||
      seq === "\x1b\x1b[C"
    ) {
      if (buf.moveWordRight()) await refreshAndRender();
      return;
    }

    // Left / Right arrows
    if (seq === "\x1b[D") {
      if (buf.moveLeft()) await refreshAndRender();
      return;
    }
    if (seq === "\x1b[C") {
      if (buf.moveRight()) await refreshAndRender();
      return;
    }

    // Up / Down arrows -> cycle live autocomplete preview when open, otherwise history
    if (seq === "\x1b[A") {
      if (!previewHidden && activeSuggestions.items.length > 0) {
        selectedSuggestion =
          (selectedSuggestion - 1 + activeSuggestions.items.length) %
          activeSuggestions.items.length;
        render();
        return;
      }
      if (history.length > 0 && historyIdx > 0) {
        if (draftBeforeHistory === null) {
          draftBeforeHistory = buf.buildPayload().text;
        }
        historyIdx--;
        buf.clear();
        buf.insertText(history[historyIdx]);
        await refreshAndRender();
      }
      return;
    }
    if (seq === "\x1b[B") {
      if (!previewHidden && activeSuggestions.items.length > 0) {
        selectedSuggestion =
          (selectedSuggestion + 1) % activeSuggestions.items.length;
        render();
        return;
      }
      if (historyIdx < history.length) {
        historyIdx++;
        buf.clear();
        if (historyIdx === history.length) {
          if (draftBeforeHistory) buf.insertText(draftBeforeHistory);
          draftBeforeHistory = null;
        } else {
          buf.insertText(history[historyIdx]);
        }
        await refreshAndRender();
      }
      return;
    }

    // CSI u / kitty / modifyOtherKeys Enter & Paste helpers:
    // Ctrl+V as CSI u (`\x1b[118;5u`)
    if (seq === "\x1b[118;5u") {
      await handleClipboardPasteKey();
      return;
    }

    // Ignore unhandled escape sequences
    if (seq.startsWith("\x1b")) {
      return;
    }

    // Printable text
    const printable = [...seq].filter((ch) => ch >= " " || ch === "\n").join("");
    if (printable) {
      buf.insertText(printable);
      await refreshAndRender();
    }
  };

  const splitAndEnqueueKeys = (raw: string, flush = false) => {
    const combined = keyEscapeBuf + raw;
    keyEscapeBuf = "";
    if (escTimer) {
      clearTimeout(escTimer);
      escTimer = null;
    }

    let i = 0;
    const tokens: string[] = [];
    while (i < combined.length) {
      if (combined[i] === "\x1b") {
        const rest = combined.slice(i);
        // Match CSI sequence \x1b[...<final> or SS3 \x1bO<char>
        const altCsi = rest.match(/^\x1b\x1b\[[0-9;]*[A-Za-z~]/);
        if (altCsi) {
          tokens.push(altCsi[0]);
          i += altCsi[0].length;
          continue;
        }
        const csi = rest.match(/^\x1b\[[0-9;]*[A-Za-z~]/);
        if (csi) {
          tokens.push(csi[0]);
          i += csi[0].length;
          continue;
        }
        const ss3 = rest.match(/^\x1bO[A-Za-z]/);
        if (ss3) {
          tokens.push(ss3[0]);
          i += ss3[0].length;
          continue;
        }
        if (
          rest.length >= 2 &&
          (rest[1] === "\r" ||
            rest[1] === "\n" ||
            rest[1] === "\x7f" ||
            rest[1] === "\x08" ||
            rest[1] === "b" ||
            rest[1] === "f")
        ) {
          tokens.push(rest.slice(0, 2));
          i += 2;
          continue;
        }
        // Could be an incomplete escape sequence at the end of chunk
        if (
          !flush &&
          (i === combined.length - 1 ||
            /^\x1b\[[0-9;]*$/.test(rest) ||
            /^\x1b\x1b(?:\[[0-9;]*)?$/.test(rest))
        ) {
          keyEscapeBuf = rest;
          escTimer = setTimeout(() => {
            const lone = keyEscapeBuf;
            keyEscapeBuf = "";
            if (lone) {
              enqueue(() => processKeySequence(lone));
            }
          }, 25);
          break;
        }
        tokens.push(combined[i]);
        i += 1;
      } else {
        // Group consecutive regular printable chars, keep control chars individual
        const ch = combined[i];
        if (ch < " " || ch === "\x7f") {
          tokens.push(ch);
          i += 1;
        } else {
          let j = i + 1;
          while (j < combined.length && combined[j] >= " " && combined[j] !== "\x7f") {
            j++;
          }
          tokens.push(combined.slice(i, j));
          i = j;
        }
      }
    }

    for (const tok of tokens) {
      enqueue(() => processKeySequence(tok));
    }
  };

  const onData = (chunk: Buffer | string) => {
    const str = typeof chunk === "string" ? chunk : chunk.toString("utf8");
    if (pastePrefixTimer) {
      clearTimeout(pastePrefixTimer);
      pastePrefixTimer = null;
    }
    const events = parser.feed(str);

    for (const ev of events) {
      if (ev.type === "paste") {
        pasteAccumulator += ev.data;
        if (!parser.isInPaste()) {
          const fullPaste = pasteAccumulator;
          pasteAccumulator = "";
          enqueue(() => handleCompletePaste(fullPaste));
        }
      } else {
        splitAndEnqueueKeys(ev.data);
      }
    }

    // If the parser is holding a partial bracketed-paste prefix (e.g. a
    // standalone ESC keypress `\x1b`), flush it as normal key input if no
    // continuation arrives shortly so Esc still dismisses autocomplete.
    if (parser.hasPendingPrefix()) {
      pastePrefixTimer = setTimeout(() => {
        pastePrefixTimer = null;
        for (const ev of parser.flush()) {
          if (ev.type === "key") {
            splitAndEnqueueKeys(ev.data, true);
          }
        }
      }, 25);
    }
  };

  const onEnd = () => {
    for (const ev of parser.flush()) {
      if (ev.type === "paste") {
        pasteAccumulator += ev.data;
      }
    }
    if (pasteAccumulator) {
      const payload = pasteAccumulator;
      pasteAccumulator = "";
      enqueue(async () => {
        await handleCompletePaste(payload);
        const { text, images } = buf.buildPayload();
        options.onEof?.();
        deliverResult({ text, images, eof: true });
      });
    } else {
      enqueue(() => {
        const { text, images } = buf.buildPayload();
        options.onEof?.();
        deliverResult({ text, images, eof: true });
      });
    }
  };

  const controller: InteractivePrompt = {
    start() {
      if (started || stopped) return;
      started = true;
      wasRaw = typeof input.isRaw === "boolean" ? input.isRaw : false;
      attachListeners();
      render();
    },

    stop() {
      if (stopped) return;
      stopped = true;
      if (started && suspendDepth === 0) {
        if (!oneShot && (rendered || transientRows > 0)) {
          output.write(buildEraseAll());
        }
        detachListeners();
      }
      started = false;
      liveStatus = null;
      partialLine = "";
      queued.length = 0;
      const waiter = readWaiter;
      readWaiter = null;
      waiter?.({ text: "", images: [], eof: true });
    },

    read(): Promise<PromptResult> {
      const next = queued.shift();
      if (next) return Promise.resolve(next);
      if (stopped) return Promise.resolve({ text: "", images: [], eof: true });
      if (!started) controller.start();
      if (readWaiter) {
        return Promise.reject(new Error("A prompt read is already pending"));
      }
      return new Promise<PromptResult>((resolve) => {
        readWaiter = resolve;
      });
    },

    setTurnActive(active: boolean) {
      if (turnActive === active) return;
      turnActive = active;
      if (isVisible()) render();
    },

    get queueLength(): number {
      return queued.length;
    },

    clearQueued() {
      queued.length = 0;
      if (isVisible()) render();
    },

    write(text: string) {
      if (!text) return;
      liveStatus = null;
      if (!isVisible()) {
        output.write(text);
        return;
      }
      partialLine += text;
      const lastNewline = partialLine.lastIndexOf("\n");
      let committed = "";
      if (lastNewline !== -1) {
        committed = partialLine.slice(0, lastNewline + 1);
        partialLine = partialLine.slice(lastNewline + 1);
      }
      redrawWithOutput(committed);
    },

    writeAbove(text: string) {
      const normalized = text.endsWith("\n") ? text : `${text}\n`;
      if (!isVisible()) {
        if (partialLine) {
          output.write(`${partialLine}\n`);
          partialLine = "";
        }
        output.write(normalized);
        return;
      }
      let committed = "";
      if (partialLine) {
        committed += `${partialLine}\n`;
        partialLine = "";
      }
      committed += normalized;
      redrawWithOutput(committed);
    },

    writeStatus(text: string) {
      const normalized = text.replace(/\r\x1b\[2K/g, "").replace(/\r/g, "");
      if (!normalized) {
        controller.clearStatus();
        return;
      }
      liveStatus = normalized;
      if (!isVisible()) return;
      let committed = "";
      if (partialLine) {
        committed = `${partialLine}\n`;
        partialLine = "";
      }
      redrawWithOutput(committed);
    },

    clearStatus() {
      if (liveStatus === null) return;
      liveStatus = null;
      if (!isVisible()) return;
      redrawWithOutput("");
    },

    flush() {
      if (!partialLine) return;
      const committed = `${partialLine}\n`;
      partialLine = "";
      redrawWithOutput(committed);
    },

    refresh() {
      if (isVisible()) render();
    },

    clearScreen() {
      controller.flush();
      if (!isVisible()) {
        output.write("\x1b[2J\x1b[3J\x1b[H");
        return;
      }
      rendered = false;
      cursorRowFromTop = 0;
      transientRows = 0;
      output.write("\x1b[2J\x1b[3J\x1b[H");
      redrawWithOutput("");
    },

    suspend() {
      if (stopped) return;
      if (suspendDepth === 0 && started) {
        controller.flush();
        if (rendered || transientRows > 0) {
          output.write(buildEraseAll());
        }
        detachListeners();
      }
      suspendDepth++;
    },

    resume() {
      if (stopped || suspendDepth === 0) return;
      suspendDepth--;
      if (suspendDepth === 0 && started) {
        attachListeners();
        redrawWithOutput("");
      }
    },
  };

  return { controller, oneShotPromise };
}

function longestCommonPrefix(strings: string[]): string {
  if (strings.length === 0) return "";
  let prefix = strings[0];
  for (let i = 1; i < strings.length; i++) {
    while (!strings[i].startsWith(prefix)) {
      prefix = prefix.slice(0, -1);
      if (!prefix) return "";
    }
  }
  return prefix;
}
