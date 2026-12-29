import { readClipboardImage, tryLoadImageFromPastedPath } from "./clipboard.ts";
import type { ImageAttachment } from "../providers/types.ts";

export interface PromptSuggestion {
  label: string;
  insertText: string;
  description?: string;
}

export interface PromptSuggestionResult {
  items: PromptSuggestion[];
  substring: string;
}

export interface ReadPromptOptions {
  prompt: string;
  input?: NodeJS.ReadableStream & {
    isTTY?: boolean;
    setRawMode?: (mode: boolean) => void;
    resume?: () => void;
    pause?: () => void;
  };
  output?: NodeJS.WritableStream & { columns?: number; isTTY?: boolean };
  completer?: (line: string) => Promise<[string[], string]> | [string[], string];
  suggest?: (
    lineBeforeCursor: string,
  ) => PromptSuggestionResult | Promise<PromptSuggestionResult>;
  clipboardImageReader?: () => Promise<ImageAttachment | null>;
  imagePathLoader?: (rawText: string) => Promise<ImageAttachment | null>;
  history?: string[];
  color?: boolean;
  /** Draw a horizontal stroke above and below the prompt (visual only). */
  border?: boolean;
  /** Optional status line rendered immediately beneath the input area. */
  footer?: string;
}

export interface PromptResult {
  text: string;
  images: ImageAttachment[];
  hadContent?: boolean;
  cancelled?: boolean;
  eof?: boolean;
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

function stripAnsi(s: string): string {
  return s.replace(/\x1b\[[0-9;]*m/g, "");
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
  const input: NonNullable<ReadPromptOptions["input"]> = options.input ?? process.stdin;
  const output: NonNullable<ReadPromptOptions["output"]> = options.output ?? process.stdout;
  const clipboardReader = options.clipboardImageReader ?? readClipboardImage;
  const imagePathLoader = options.imagePathLoader ?? tryLoadImageFromPastedPath;
  const history = options.history ?? [];
  const useColor = options.color ?? Boolean(output.isTTY && !process.env.NO_COLOR);

  const buf = new PromptBuffer();
  const parser = new BracketedPasteStreamParser();
  let pasteAccumulator = "";
  let historyIdx = history.length;
  let draftBeforeHistory: string | null = null;
  let cursorRowFromTop = 0;
  let activeSuggestions: PromptSuggestionResult = { items: [], substring: "" };
  let selectedSuggestion = 0;
  let previewHidden = false;

  let lastCols = Math.max(20, output.columns ?? 80);

  const onResize = () => {
    const nextCols = Math.max(20, output.columns ?? 80);
    if (nextCols !== lastCols) {
      // Re-measure cursor row roughly against new width or just clear current line if shrunk
      cursorRowFromTop = Math.min(cursorRowFromTop, 100);
      lastCols = nextCols;
      render();
    }
  };

  const promptVisibleLen = stripAnsi(options.prompt).length;

  const countDisplayRows = (text: string, cols: number): number => {
    const lines = text.split("\n");
    return lines.reduce(
      (acc, line) =>
        acc + Math.max(1, Math.ceil(Math.max(1, stripAnsi(line).length) / cols)),
      0,
    );
  };

  const computeSuggestions = async (): Promise<PromptSuggestionResult> => {
    if (!options.suggest) return { items: [], substring: "" };
    const before = buf.getTextBeforeCursor();
    if (!before.startsWith("/") && !/^\s+\//.test(before)) {
      return { items: [], substring: "" };
    }
    return options.suggest(before);
  };

  const formatPreviewLines = (
    suggestions: PromptSuggestion[],
    selectedIdx: number,
    cols: number,
  ): string[] => {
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
            `\x1b[36m${pointer}\x1b[0m \x1b[1m\x1b[36m${paddedLabel}\x1b[0m${clippedDesc ? `\x1b[2m${clippedDesc}\x1b[0m` : ""}`,
          );
        } else {
          lines.push(
            `  \x1b[36m${paddedLabel}\x1b[0m${clippedDesc ? `\x1b[2m${clippedDesc}\x1b[0m` : ""}`,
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
      lines.push(useColor ? `\x1b[2m${more}\x1b[0m` : more);
    }
    return lines;
  };

  const render = (opts: { clearPreviewOnly?: boolean; finalize?: boolean } = {}) => {
    const cols = Math.max(20, output.columns ?? 80);
    const { display, cursorOffset } = buf.getDisplayInfo();
    const showBorder = Boolean(options.border);
    const stroke = showBorder
      ? useColor
        ? `\x1b[2m${"─".repeat(Math.max(1, cols - 1))}\x1b[0m`
        : "─".repeat(Math.max(1, cols - 1))
      : "";
    const footerLine = (() => {
      if (!options.footer || opts.finalize) return "";
      let text = options.footer;
      const visibleLen = stripAnsi(text).length;
      if (visibleLen > cols - 1) {
        const plain = stripAnsi(text);
        text = `${plain.slice(0, Math.max(1, cols - 2))}…`;
      }
      return useColor ? `\x1b[2m${text}\x1b[0m` : text;
    })();

    // Buffer the entire frame into a single write, wrapped in synchronized
    // output (DEC mode 2026) and cursor hide/show so terminals never paint
    // intermediate cursor positions while clearing/redrawing.
    let frame = "";
    if (!opts.finalize) {
      frame += "\x1b[?2026h\x1b[?25l";
    }

    // Move cursor back to the top row of our previous render, then clear down
    if (cursorRowFromTop > 0) {
      frame += `\x1b[${cursorRowFromTop}A`;
    }
    frame += "\r\x1b[J";

    // Highlight [Pasted text #N: ...] and [Image #N: ...] chips when color is enabled
    const styledDisplay = useColor
      ? display.replace(
          /\[(Pasted text #\d+: [^\]]+|Image #\d+: [^\]]+)\]/g,
          "\x1b[36m[$1]\x1b[0m",
        )
      : display;

    if (showBorder) {
      frame += `${stroke}\n`;
    }
    frame += `${options.prompt}${styledDisplay}`;
    if (showBorder) {
      frame += `\n${stroke}`;
    }

    if (opts.finalize) {
      frame += "\n";
      output.write(frame);
      cursorRowFromTop = 0;
      return;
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
        ? formatPreviewLines(activeSuggestions.items, selectedSuggestion, cols)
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

    frame += "\x1b[?25h\x1b[?2026l";
    output.write(frame);

    cursorRowFromTop = targetRow;
  };

  const refreshAndRender = async () => {
    const prevKey = activeSuggestions.items.map((i) => i.label).join("\0");
    activeSuggestions = await computeSuggestions();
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

  return new Promise<PromptResult>((resolve) => {
    let settled = false;
    let keyEscapeBuf = "";
    let escTimer: ReturnType<typeof setTimeout> | null = null;
    // Serialize async handlers so pasted chunks & keystrokes execute in strict order
    let queue = Promise.resolve();

    const wasRaw =
      typeof (input as { isRaw?: boolean }).isRaw === "boolean"
        ? (input as { isRaw?: boolean }).isRaw
        : false;

    const cleanup = () => {
      if (escTimer) {
        clearTimeout(escTimer);
        escTimer = null;
      }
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

    const finish = (result: PromptResult) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(result);
    };

    const handleCompletePaste = async (rawPaste: string) => {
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
      if (imgFromPath) {
        buf.insertImage(imgFromPath);
        render();
        return;
      }

      buf.insertPaste(rawPaste);
      render();
    };

    const handleTab = async () => {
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
      render({ clearPreviewOnly: true, finalize: true });
      output.write(`${candidates.join("  ")}\n`);
      await refreshAndRender();
    };

    const processKeySequence = async (seq: string) => {
      if (settled) return;

      // Ctrl+C
      if (seq === "\x03") {
        render({ clearPreviewOnly: true, finalize: true });
        finish({
          text: "",
          images: [],
          hadContent: !buf.isEmpty(),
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
          render({ clearPreviewOnly: true, finalize: true });
          finish({ text: "", images: [], eof: true });
          return;
        }
        if (buf.deleteForward()) await refreshAndRender();
        return;
      }

      // Ctrl+V (\x16) or Ctrl+Y (\x19) -> attach image from clipboard
      if (seq === "\x16" || seq === "\x19") {
        const attached = await attachClipboardImage();
        if (!attached) {
          render({ clearPreviewOnly: true, finalize: true });
          output.write("[no image found in clipboard]\n");
          render();
        }
        return;
      }

      // Enter (\r or \n)
      if (seq === "\r" || seq === "\n") {
        render({ clearPreviewOnly: true, finalize: true });
        const { text, images } = buf.buildPayload();
        finish({ text, images });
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
        const attached = await attachClipboardImage();
        if (!attached) {
          output.write("\n[no image found in clipboard]\n");
          cursorRowFromTop = 0;
          render();
        }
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

    const splitAndEnqueueKeys = (raw: string) => {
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
            i === combined.length - 1 ||
            /^\x1b\[[0-9;]*$/.test(rest) ||
            /^\x1b\x1b(?:\[[0-9;]*)?$/.test(rest)
          ) {
            keyEscapeBuf = rest;
            escTimer = setTimeout(() => {
              const lone = keyEscapeBuf;
              keyEscapeBuf = "";
              if (lone) {
                queue = queue.then(() => processKeySequence(lone));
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
        queue = queue.then(() => processKeySequence(tok));
      }
    };

    const onData = (chunk: Buffer | string) => {
      const str = typeof chunk === "string" ? chunk : chunk.toString("utf8");
      // Handle a standalone Escape keypress cleanly (so Esc dismisses autocomplete preview)
      if (str === "\x1b" && !parser.isInPaste()) {
        if (keyEscapeBuf) {
          splitAndEnqueueKeys("");
        }
        keyEscapeBuf = "\x1b";
        escTimer = setTimeout(() => {
          const lone = keyEscapeBuf;
          keyEscapeBuf = "";
          if (lone) {
            queue = queue.then(() => processKeySequence(lone));
          }
        }, 25);
        return;
      }
      const events = parser.feed(str);

      for (const ev of events) {
        if (ev.type === "paste") {
          pasteAccumulator += ev.data;
          if (!parser.isInPaste()) {
            const fullPaste = pasteAccumulator;
            pasteAccumulator = "";
            queue = queue.then(() => handleCompletePaste(fullPaste));
          }
        } else {
          splitAndEnqueueKeys(ev.data);
        }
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
        queue = queue.then(async () => {
          await handleCompletePaste(payload);
          const { text, images } = buf.buildPayload();
          finish({ text, images, eof: true });
        });
      } else {
        queue = queue.then(() => {
          const { text, images } = buf.buildPayload();
          finish({ text, images, eof: true });
        });
      }
    };

    if (input.isTTY) {
      input.setRawMode?.(true);
      output.write(BRACKETED_PASTE_ON);
    }
    input.resume?.();
    render();
    input.on("data", onData);
    input.on("end", onEnd);
    output.on("resize", onResize);
  });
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

export interface TurnInputQueueOptions {
  input?: NodeJS.ReadableStream & {
    isTTY?: boolean;
    isRaw?: boolean;
    setRawMode?: (mode: boolean) => void;
    resume?: () => void;
    pause?: () => void;
  };
  onEnqueue?: (message: string, queueLength: number) => void;
  onCancel?: () => void;
}

/**
 * Captures user keystrokes in raw mode while the agent is actively working so
 * the user can type and press Enter to queue follow-up messages. Can be paused
 * cleanly whenever an interactive approval or memory-scope prompt needs stdin.
 */
export class TurnInputQueue {
  private readonly input: NonNullable<TurnInputQueueOptions["input"]>;
  private readonly onEnqueue?: (message: string, queueLength: number) => void;
  private readonly onCancel?: () => void;
  private readonly parser = new BracketedPasteStreamParser();
  private readonly pending: string[] = [];
  private draft = "";
  private active = false;
  private paused = false;
  private wasRaw = false;

  constructor(options: TurnInputQueueOptions = {}) {
    this.input = options.input ?? process.stdin;
    this.onEnqueue = options.onEnqueue;
    this.onCancel = options.onCancel;
  }

  get length(): number {
    return this.pending.length;
  }

  getDraft(): string {
    return this.draft;
  }

  shift(): string | undefined {
    return this.pending.shift();
  }

  clear(): void {
    this.pending.length = 0;
    this.draft = "";
  }

  start(): void {
    if (this.active) return;
    this.active = true;
    this.paused = false;
    this.wasRaw = Boolean(this.input.isRaw);
    if (this.input.isTTY) {
      this.input.setRawMode?.(true);
    }
    this.input.resume?.();
    this.input.on("data", this.onData);
  }

  pause(): void {
    if (!this.active || this.paused) return;
    this.paused = true;
    this.input.off("data", this.onData);
    if (this.input.isTTY && !this.wasRaw) {
      this.input.setRawMode?.(false);
    }
  }

  resume(): void {
    if (!this.active || !this.paused) return;
    this.paused = false;
    if (this.input.isTTY) {
      this.input.setRawMode?.(true);
    }
    this.input.resume?.();
    this.input.on("data", this.onData);
  }

  stop(): void {
    if (!this.active) return;
    this.active = false;
    this.paused = false;
    this.input.off("data", this.onData);
    if (this.input.isTTY && !this.wasRaw) {
      this.input.setRawMode?.(false);
    }
    this.input.pause?.();
  }

  private readonly onData = (chunk: Buffer | string): void => {
    const str = typeof chunk === "string" ? chunk : chunk.toString("utf8");
    const events = this.parser.feed(str);

    for (const ev of events) {
      if (ev.type === "paste") {
        this.draft += normalizePastedText(ev.data);
        continue;
      }

      const data = ev.data;
      let i = 0;
      while (i < data.length) {
        const ch = data[i];
        if (ch === "\x03") {
          this.draft = "";
          this.onCancel?.();
          i++;
          continue;
        }
        if (ch === "\r" || ch === "\n") {
          const msg = this.draft.trim();
          this.draft = "";
          if (msg) {
            this.pending.push(msg);
            this.onEnqueue?.(msg, this.pending.length);
          }
          i++;
          continue;
        }
        if (ch === "\x7f" || ch === "\x08") {
          if (this.draft.length > 0) {
            const chars = [...this.draft];
            chars.pop();
            this.draft = chars.join("");
          }
          i++;
          continue;
        }
        if (ch === "\x15") {
          this.draft = "";
          i++;
          continue;
        }
        if (ch === "\x1b") {
          const rest = data.slice(i);
          const csi = rest.match(/^\x1b\x1b?\[[0-9;]*[A-Za-z~]/);
          if (csi) {
            i += csi[0].length;
            continue;
          }
          const ss3 = rest.match(/^\x1bO[A-Za-z]/);
          if (ss3) {
            i += ss3[0].length;
            continue;
          }
          i += rest.length >= 2 ? 2 : 1;
          continue;
        }
        if (ch >= " ") {
          this.draft += ch;
        }
        i++;
      }
    }
  };
}
