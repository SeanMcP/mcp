const ANSI = {
  reset: "\x1b[0m",
  boldOn: "\x1b[1m",
  boldOff: "\x1b[22m",
  dimOn: "\x1b[2m",
  dimOff: "\x1b[22m",
  italicOn: "\x1b[3m",
  italicOff: "\x1b[23m",
  underlineOn: "\x1b[4m",
  underlineOff: "\x1b[24m",
  strikeOn: "\x1b[9m",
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

const ANSI_REGEX = /\x1b(?:\[[0-9;]*m|\][^\x07\x1b]*(?:\x07|\x1b\\))/g;

export function stripAnsi(text: string): string {
  return text.replace(ANSI_REGEX, "");
}

function wrapOsc8Link(text: string, url: string, color: boolean): string {
  if (!color || !url) return text;
  const safeUrl = url.replace(/[\x00-\x1f\x7f]/g, "");
  if (!safeUrl) return text;
  return `\x1b]8;;${safeUrl}\x07${text}\x1b]8;;\x07`;
}

function wrapStyle(text: string, on: string, off: string, color: boolean): string {
  return color ? `${on}${text}${off}` : text;
}

function isWordChar(ch: string | undefined): boolean {
  return ch !== undefined && /[A-Za-z0-9_]/.test(ch);
}

function findClosingDelimiter(
  text: string,
  start: number,
  delim: string,
  allowIntraword: boolean,
): number {
  let idx = start;
  while (idx <= text.length - delim.length) {
    if (text[idx] === "\\") {
      idx += 2;
      continue;
    }
    if (text[idx] === "`") {
      // Skip over inline code spans when searching for closing emphasis
      let ticks = 0;
      while (text[idx + ticks] === "`") ticks++;
      const closeTicks = text.indexOf("`".repeat(ticks), idx + ticks);
      if (closeTicks !== -1) {
        idx = closeTicks + ticks;
        continue;
      }
    }
    if (text.startsWith(delim, idx)) {
      const prev = text[idx - 1];
      const next = text[idx + delim.length];
      const hasContent = idx > start;
      const validSpace = prev !== undefined && !/\s/.test(prev);
      const validBoundary = allowIntraword || !isWordChar(next);
      // Avoid matching "**" when searching for single "*"
      const exactDelim =
        delim.length === 1 && text[idx + 1] === delim[0] ? false : true;
      if (hasContent && validSpace && validBoundary && exactDelim) {
        return idx;
      }
    }
    idx++;
  }
  return -1;
}

export function renderInlineMarkdown(text: string, color = true): string {
  let out = "";
  let i = 0;

  while (i < text.length) {
    const ch = text[i];

    // Backslash escape
    if (ch === "\\" && i + 1 < text.length && /[\\`*_{}[\]()#+\-.!~|>]/.test(text[i + 1])) {
      out += text[i + 1];
      i += 2;
      continue;
    }

    // Inline code span (`...` or ``...``)
    if (ch === "`") {
      let ticks = 0;
      while (text[i + ticks] === "`") ticks++;
      const fence = "`".repeat(ticks);
      const close = text.indexOf(fence, i + ticks);
      if (close !== -1) {
        let code = text.slice(i + ticks, close);
        if (code.length >= 2 && code.startsWith(" ") && code.endsWith(" ") && code.trim().length > 0) {
          code = code.slice(1, -1);
        }
        out += wrapStyle(code, ANSI.cyan, ANSI.fgReset, color);
        i = close + ticks;
        continue;
      }
    }

    // Image ![alt](url) or Link [label](url)
    if ((ch === "!" && text[i + 1] === "[") || ch === "[") {
      const isImage = ch === "!";
      const labelStart = isImage ? i + 2 : i + 1;
      const labelEnd = text.indexOf("]", labelStart);
      if (labelEnd !== -1 && text[labelEnd + 1] === "(") {
        const urlEnd = text.indexOf(")", labelEnd + 2);
        if (urlEnd !== -1) {
          const rawLabel = text.slice(labelStart, labelEnd);
          const url = text.slice(labelEnd + 2, urlEnd).trim();
          const styledLabel = wrapOsc8Link(
            wrapStyle(
              renderInlineMarkdown(rawLabel, color),
              ANSI.underlineOn + ANSI.blue,
              ANSI.fgReset + ANSI.underlineOff,
              color,
            ),
            url,
            color,
          );
          if (rawLabel === url || !url) {
            out += styledLabel;
          } else {
            out += `${styledLabel} ${wrapStyle(`(${wrapOsc8Link(url, url, color)})`, ANSI.dimOn, ANSI.dimOff, color)}`;
          }
          i = urlEnd + 1;
          continue;
        }
      }
    }

    // Strikethrough ~~...~~
    if (text.startsWith("~~", i) && text[i + 2] && !/\s/.test(text[i + 2])) {
      const close = findClosingDelimiter(text, i + 2, "~~", true);
      if (close !== -1) {
        const inner = renderInlineMarkdown(text.slice(i + 2, close), color);
        out += wrapStyle(inner, ANSI.strikeOn, ANSI.strikeOff, color);
        i = close + 2;
        continue;
      }
    }

    // Bold **...** or __...__
    if (
      (text.startsWith("**", i) ||
        (text.startsWith("__", i) && !isWordChar(text[i - 1]))) &&
      text[i + 2] !== undefined &&
      !/\s/.test(text[i + 2])
    ) {
      const delim = text.slice(i, i + 2);
      const close = findClosingDelimiter(text, i + 2, delim, delim === "**");
      if (close !== -1) {
        const inner = renderInlineMarkdown(text.slice(i + 2, close), color);
        out += wrapStyle(inner, ANSI.boldOn, ANSI.boldOff, color);
        i = close + 2;
        continue;
      }
    }

    // Italic *...* or _..._
    if (
      (ch === "*" || (ch === "_" && !isWordChar(text[i - 1]))) &&
      text[i + 1] !== undefined &&
      !/\s/.test(text[i + 1]) &&
      text[i + 1] !== ch
    ) {
      const close = findClosingDelimiter(text, i + 1, ch, ch === "*");
      if (close !== -1) {
        const inner = renderInlineMarkdown(text.slice(i + 1, close), color);
        out += wrapStyle(inner, ANSI.italicOn, ANSI.italicOff, color);
        i = close + 1;
        continue;
      }
    }

    out += ch;
    i++;
  }

  return out;
}

const CODE_KEYWORDS = new Set([
  "async",
  "await",
  "break",
  "case",
  "catch",
  "class",
  "const",
  "continue",
  "default",
  "delete",
  "do",
  "else",
  "export",
  "extends",
  "false",
  "finally",
  "for",
  "from",
  "function",
  "if",
  "import",
  "in",
  "instanceof",
  "interface",
  "let",
  "new",
  "null",
  "of",
  "return",
  "static",
  "switch",
  "throw",
  "true",
  "try",
  "type",
  "typeof",
  "undefined",
  "var",
  "void",
  "while",
  "yield",
  "def",
  "elif",
  "except",
  "lambda",
  "pass",
  "raise",
  "with",
  "None",
  "True",
  "False",
  "fn",
  "impl",
  "match",
  "mut",
  "pub",
  "struct",
  "enum",
  "use",
  "local",
  "then",
  "fi",
  "done",
  "esac",
]);

function highlightCodeLine(line: string, lang: string, color: boolean): string {
  if (!color || !line) return line;
  const normalized = lang.toLowerCase();
  const supportsHashComment = new Set([
    "sh",
    "bash",
    "zsh",
    "shell",
    "py",
    "python",
    "yaml",
    "yml",
    "toml",
    "ruby",
    "rb",
  ]).has(normalized);

  let out = "";
  let i = 0;

  while (i < line.length) {
    // Line comments // or #
    if (
      (line[i] === "/" && line[i + 1] === "/") ||
      (supportsHashComment && line[i] === "#")
    ) {
      out += wrapStyle(line.slice(i), ANSI.gray, ANSI.fgReset, color);
      break;
    }

    // String literals
    if (line[i] === '"' || line[i] === "'" || line[i] === "`") {
      const quote = line[i];
      let j = i + 1;
      while (j < line.length) {
        if (line[j] === "\\") {
          j += 2;
          continue;
        }
        if (line[j] === quote) {
          j++;
          break;
        }
        j++;
      }
      out += wrapStyle(line.slice(i, j), ANSI.green, ANSI.fgReset, color);
      i = j;
      continue;
    }

    // Numbers
    if (/[0-9]/.test(line[i]) && !/[A-Za-z_]/.test(line[i - 1] ?? "")) {
      let j = i + 1;
      while (j < line.length && /[0-9a-fA-FxXbB_.]/.test(line[j])) j++;
      out += wrapStyle(line.slice(i, j), ANSI.yellow, ANSI.fgReset, color);
      i = j;
      continue;
    }

    // Identifiers / keywords
    if (/[A-Za-z_$]/.test(line[i])) {
      let j = i + 1;
      while (j < line.length && /[A-Za-z0-9_$]/.test(line[j])) j++;
      const word = line.slice(i, j);
      if (CODE_KEYWORDS.has(word)) {
        out += wrapStyle(word, ANSI.magenta, ANSI.fgReset, color);
      } else {
        out += word;
      }
      i = j;
      continue;
    }

    out += line[i];
    i++;
  }

  return out;
}

type Alignment = "left" | "center" | "right";

function splitTableRow(line: string): string[] {
  let trimmed = line.trim();
  if (trimmed.startsWith("|")) trimmed = trimmed.slice(1);
  if (trimmed.endsWith("|") && !trimmed.endsWith("\\|")) {
    trimmed = trimmed.slice(0, -1);
  }

  const cells: string[] = [];
  let current = "";
  for (let i = 0; i < trimmed.length; i++) {
    if (trimmed[i] === "\\" && trimmed[i + 1] === "|") {
      current += "|";
      i++;
    } else if (trimmed[i] === "|") {
      cells.push(current.trim());
      current = "";
    } else {
      current += trimmed[i];
    }
  }
  cells.push(current.trim());
  return cells;
}

function isTableSeparatorRow(line: string): boolean {
  if (!line.includes("|") && !/^\s*:?-{3,}:?\s*$/.test(line)) return false;
  const cells = splitTableRow(line);
  if (cells.length === 0) return false;
  return cells.every((cell) => /^:?-{1,}:?$/.test(cell));
}

function parseAlignments(line: string): Alignment[] {
  return splitTableRow(line).map((cell) => {
    const left = cell.startsWith(":");
    const right = cell.endsWith(":");
    if (left && right) return "center";
    if (right) return "right";
    return "left";
  });
}

function padVisible(text: string, width: number, align: Alignment): string {
  const len = stripAnsi(text).length;
  const pad = Math.max(0, width - len);
  if (pad === 0) return text;
  if (align === "right") return `${" ".repeat(pad)}${text}`;
  if (align === "center") {
    const left = Math.floor(pad / 2);
    const right = pad - left;
    return `${" ".repeat(left)}${text}${" ".repeat(right)}`;
  }
  return `${text}${" ".repeat(pad)}`;
}

function renderTable(lines: string[], color: boolean): string[] {
  const headerRaw = splitTableRow(lines[0]);
  const alignments = parseAlignments(lines[1]);
  const bodyRowsRaw = lines.slice(2).map(splitTableRow);

  const colCount = Math.max(
    headerRaw.length,
    alignments.length,
    ...bodyRowsRaw.map((r) => r.length),
  );

  const normalizeRow = (cells: string[]): string[] => {
    const out: string[] = [];
    for (let c = 0; c < colCount; c++) {
      out.push(renderInlineMarkdown(cells[c] ?? "", color));
    }
    return out;
  };

  const header = normalizeRow(headerRaw);
  const body = bodyRowsRaw.map(normalizeRow);
  const widths = Array.from({ length: colCount }, (_, c) => {
    const all = [header[c], ...body.map((r) => r[c])];
    return Math.max(3, ...all.map((cell) => stripAnsi(cell).length));
  });

  const dim = (s: string) => wrapStyle(s, ANSI.dimOn, ANSI.dimOff, color);
  const makeBorder = (left: string, mid: string, right: string) =>
    dim(`${left}${widths.map((w) => "─".repeat(w + 2)).join(mid)}${right}`);

  const formatRow = (cells: string[], isHeader = false) => {
    const rendered = cells.map((cell, c) => {
      const aligned = padVisible(cell, widths[c], alignments[c] ?? "left");
      return isHeader
        ? wrapStyle(aligned, ANSI.boldOn + ANSI.cyan, ANSI.fgReset + ANSI.boldOff, color)
        : aligned;
    });
    const sep = dim("│");
    return `${sep} ${rendered.join(` ${sep} `)} ${sep}`;
  };

  const out: string[] = [
    makeBorder("┌", "┬", "┐"),
    formatRow(header, true),
    makeBorder("├", "┼", "┤"),
    ...body.map((row) => formatRow(row, false)),
    makeBorder("└", "┴", "┘"),
  ];
  return out;
}

export interface StreamingMarkdownOptions {
  write: (text: string) => void;
  color?: boolean;
  columns?: number;
  enabled?: boolean;
}

export class StreamingMarkdownRenderer {
  private readonly write: (text: string) => void;
  private readonly color: boolean;
  private readonly columns: number;
  private readonly enabled: boolean;

  private lineBuffer = "";
  private fence: { char: string; length: number; lang: string } | null = null;
  private pendingTableHeader: string | null = null;
  private tableLines: string[] = [];

  hasOutput = false;
  endedWithNewline = true;

  constructor(options: StreamingMarkdownOptions) {
    this.write = options.write;
    this.color = options.color ?? true;
    this.columns = Math.max(20, options.columns ?? 80);
    this.enabled = options.enabled ?? true;
  }

  private emit(text: string): void {
    if (!text) return;
    this.hasOutput = true;
    this.endedWithNewline = text.endsWith("\n");
    this.write(text);
  }

  private emitLine(line: string): void {
    this.emit(`${line}\n`);
  }

  push(delta: string): void {
    if (!delta) return;
    if (!this.enabled) {
      this.emit(delta);
      return;
    }

    this.lineBuffer += delta.replace(/\r\n/g, "\n");
    let nl = this.lineBuffer.indexOf("\n");
    while (nl !== -1) {
      const line = this.lineBuffer.slice(0, nl);
      this.lineBuffer = this.lineBuffer.slice(nl + 1);
      this.processLine(line);
      nl = this.lineBuffer.indexOf("\n");
    }
  }

  flush(): void {
    if (!this.enabled) return;

    if (this.lineBuffer.length > 0) {
      const remaining = this.lineBuffer;
      this.lineBuffer = "";
      this.processLine(remaining, false);
    }

    this.flushPendingTable();

    if (this.fence) {
      if (!this.endedWithNewline) this.emit("\n");
      this.emitLine(this.renderFenceBottom());
      this.fence = null;
    }
  }

  reset(): void {
    this.lineBuffer = "";
    this.fence = null;
    this.pendingTableHeader = null;
    this.tableLines = [];
    if (this.enabled && this.color && this.hasOutput) {
      this.write(ANSI.reset);
    }
  }

  private renderFenceTop(lang: string): string {
    const label = lang ? ` ${lang} ` : "";
    const barLen = Math.max(4, Math.min(this.columns, 40) - label.length - 3);
    const bar = `───${label}${"─".repeat(barLen)}`;
    return wrapStyle(bar, ANSI.dimOn, ANSI.dimOff, this.color);
  }

  private renderFenceBottom(): string {
    const bar = "─".repeat(Math.min(this.columns, 40));
    return wrapStyle(bar, ANSI.dimOn, ANSI.dimOff, this.color);
  }

  private flushPendingTable(): void {
    if (this.tableLines.length > 0) {
      for (const row of renderTable(this.tableLines, this.color)) {
        this.emitLine(row);
      }
      this.tableLines = [];
    }
    if (this.pendingTableHeader !== null) {
      const header = this.pendingTableHeader;
      this.pendingTableHeader = null;
      this.emitLine(this.renderStandardLine(header));
    }
  }

  private processLine(line: string, trailingNewline = true): void {
    // 1. Inside fenced code block
    if (this.fence) {
      const closeMatch = line.match(/^\s{0,3}(`{3,}|~{3,})\s*$/);
      if (
        closeMatch &&
        closeMatch[1][0] === this.fence.char &&
        closeMatch[1].length >= this.fence.length
      ) {
        this.emitLine(this.renderFenceBottom());
        this.fence = null;
        return;
      }
      const highlighted = highlightCodeLine(line, this.fence.lang, this.color);
      if (trailingNewline) this.emitLine(highlighted);
      else this.emit(highlighted);
      return;
    }

    // 2. Pending table header awaiting separator row
    if (this.pendingTableHeader !== null) {
      if (isTableSeparatorRow(line)) {
        this.tableLines = [this.pendingTableHeader, line];
        this.pendingTableHeader = null;
        return;
      }
      const prev = this.pendingTableHeader;
      this.pendingTableHeader = null;
      this.emitLine(this.renderStandardLine(prev));
    }

    // 3. Actively collecting table rows
    if (this.tableLines.length > 0) {
      if (
        line.trim().length > 0 &&
        line.includes("|") &&
        !/^\s{0,3}(#{1,6}\s|>|```|~~~)/.test(line)
      ) {
        this.tableLines.push(line);
        return;
      }
      this.flushPendingTable();
    }

    // 4. Opening code fence
    const openMatch = line.match(/^\s{0,3}(`{3,}|~{3,})(.*)$/);
    if (openMatch) {
      const marker = openMatch[1];
      const lang = openMatch[2].trim().split(/\s+/)[0] ?? "";
      this.fence = { char: marker[0], length: marker.length, lang };
      this.emitLine(this.renderFenceTop(lang));
      return;
    }

    // 5. Potential table header row
    if (
      trailingNewline &&
      line.includes("|") &&
      !/^\s{0,3}(#{1,6}\s|>)/.test(line)
    ) {
      this.pendingTableHeader = line;
      return;
    }

    // 6. Standard Markdown line
    const rendered = this.renderStandardLine(line);
    if (trailingNewline) this.emitLine(rendered);
    else this.emit(rendered);
  }

  private renderStandardLine(line: string): string {
    // Blank line
    if (line.trim().length === 0) return "";

    // Horizontal rule
    if (/^\s{0,3}(?:(?:-\s*){3,}|(?:\*\s*){3,}|(?:_\s*){3,})$/.test(line)) {
      const rule = "─".repeat(Math.min(this.columns, 60));
      return wrapStyle(rule, ANSI.dimOn, ANSI.dimOff, this.color);
    }

    // Headings (# .. ######)
    const headingMatch = line.match(/^\s{0,3}(#{1,6})\s+(.+?)\s*#*$/);
    if (headingMatch) {
      const level = headingMatch[1].length;
      const content = renderInlineMarkdown(headingMatch[2], this.color);
      if (level === 1) {
        return wrapStyle(
          content,
          ANSI.boldOn + ANSI.cyan + ANSI.underlineOn,
          ANSI.underlineOff + ANSI.fgReset + ANSI.boldOff,
          this.color,
        );
      }
      if (level === 2) {
        return wrapStyle(
          content,
          ANSI.boldOn + ANSI.cyan,
          ANSI.fgReset + ANSI.boldOff,
          this.color,
        );
      }
      return wrapStyle(
        content,
        ANSI.boldOn + ANSI.magenta,
        ANSI.fgReset + ANSI.boldOff,
        this.color,
      );
    }

    // Blockquote (> ...)
    const quoteMatch = line.match(/^\s{0,3}((?:>\s?)+)(.*)$/);
    if (quoteMatch) {
      const depth = (quoteMatch[1].match(/>/g) ?? []).length;
      const bar = wrapStyle("│ ".repeat(depth), ANSI.dimOn, ANSI.dimOff, this.color);
      const body = wrapStyle(
        renderInlineMarkdown(quoteMatch[2], this.color),
        ANSI.italicOn + ANSI.dimOn,
        ANSI.dimOff + ANSI.italicOff,
        this.color,
      );
      return `${bar}${body}`;
    }

    // Task list (- [ ] / - [x])
    const taskMatch = line.match(/^(\s*)[-*+]\s+\[( |x|X)\]\s+(.*)$/);
    if (taskMatch) {
      const indent = taskMatch[1];
      const checked = taskMatch[2].toLowerCase() === "x";
      const box = checked
        ? wrapStyle("[✓]", ANSI.green, ANSI.fgReset, this.color)
        : wrapStyle("[ ]", ANSI.dimOn, ANSI.dimOff, this.color);
      return `${indent}${box} ${renderInlineMarkdown(taskMatch[3], this.color)}`;
    }

    // Unordered list (- / * / +)
    const ulMatch = line.match(/^(\s*)[-*+]\s+(.*)$/);
    if (ulMatch) {
      const bullet = wrapStyle("•", ANSI.cyan, ANSI.fgReset, this.color);
      return `${ulMatch[1]}${bullet} ${renderInlineMarkdown(ulMatch[2], this.color)}`;
    }

    // Ordered list (1. ...)
    const olMatch = line.match(/^(\s*)(\d+)\.\s+(.*)$/);
    if (olMatch) {
      const num = wrapStyle(`${olMatch[2]}.`, ANSI.cyan, ANSI.fgReset, this.color);
      return `${olMatch[1]}${num} ${renderInlineMarkdown(olMatch[3], this.color)}`;
    }

    return renderInlineMarkdown(line, this.color);
  }
}

export function renderMarkdown(
  markdown: string,
  options: Omit<StreamingMarkdownOptions, "write"> = {},
): string {
  let out = "";
  const renderer = new StreamingMarkdownRenderer({
    ...options,
    write: (chunk) => {
      out += chunk;
    },
  });
  renderer.push(markdown);
  renderer.flush();
  return out;
}
