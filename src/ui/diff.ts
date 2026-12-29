interface DiffOp {
  type: "equal" | "del" | "add";
  line: string;
  oldLine?: number;
  newLine?: number;
}

const ANSI = {
  reset: "\x1b[0m",
  dim: "\x1b[2m",
  cyan: "\x1b[36m",
  green: "\x1b[32m",
  red: "\x1b[31m",
};

function splitLines(text: string): string[] {
  if (text.length === 0) return [];
  const lines = text.split("\n");
  if (lines.length > 0 && lines[lines.length - 1] === "") {
    lines.pop();
  }
  return lines;
}

function lcsDiff(oldLines: string[], newLines: string[]): DiffOp[] {
  // Trim common prefix and suffix first so large files with small edits stay fast
  let prefix = 0;
  const minLen = Math.min(oldLines.length, newLines.length);
  while (prefix < minLen && oldLines[prefix] === newLines[prefix]) {
    prefix++;
  }

  let suffix = 0;
  while (
    suffix < minLen - prefix &&
    oldLines[oldLines.length - 1 - suffix] ===
      newLines[newLines.length - 1 - suffix]
  ) {
    suffix++;
  }

  const midOld = oldLines.slice(prefix, oldLines.length - suffix);
  const midNew = newLines.slice(prefix, newLines.length - suffix);

  const ops: DiffOp[] = [];
  for (let i = 0; i < prefix; i++) {
    ops.push({ type: "equal", line: oldLines[i], oldLine: i + 1, newLine: i + 1 });
  }

  // Fallback for huge middle hunks to avoid O(N*M) memory blowup
  if (midOld.length * midNew.length > 400_000) {
    for (let i = 0; i < midOld.length; i++) {
      ops.push({ type: "del", line: midOld[i], oldLine: prefix + i + 1 });
    }
    for (let j = 0; j < midNew.length; j++) {
      ops.push({ type: "add", line: midNew[j], newLine: prefix + j + 1 });
    }
  } else {
    const m = midOld.length;
    const n = midNew.length;
    const dp = new Uint32Array((m + 1) * (n + 1));
    const cols = n + 1;

    for (let i = m - 1; i >= 0; i--) {
      for (let j = n - 1; j >= 0; j--) {
        if (midOld[i] === midNew[j]) {
          dp[i * cols + j] = dp[(i + 1) * cols + (j + 1)] + 1;
        } else {
          const down = dp[(i + 1) * cols + j];
          const right = dp[i * cols + (j + 1)];
          dp[i * cols + j] = down >= right ? down : right;
        }
      }
    }

    let i = 0;
    let j = 0;
    while (i < m && j < n) {
      if (midOld[i] === midNew[j]) {
        ops.push({
          type: "equal",
          line: midOld[i],
          oldLine: prefix + i + 1,
          newLine: prefix + j + 1,
        });
        i++;
        j++;
      } else if (dp[(i + 1) * cols + j] >= dp[i * cols + (j + 1)]) {
        ops.push({ type: "del", line: midOld[i], oldLine: prefix + i + 1 });
        i++;
      } else {
        ops.push({ type: "add", line: midNew[j], newLine: prefix + j + 1 });
        j++;
      }
    }
    while (i < m) {
      ops.push({ type: "del", line: midOld[i], oldLine: prefix + i + 1 });
      i++;
    }
    while (j < n) {
      ops.push({ type: "add", line: midNew[j], newLine: prefix + j + 1 });
      j++;
    }
  }

  for (let k = 0; k < suffix; k++) {
    const oldIdx = oldLines.length - suffix + k;
    const newIdx = newLines.length - suffix + k;
    ops.push({
      type: "equal",
      line: oldLines[oldIdx],
      oldLine: oldIdx + 1,
      newLine: newIdx + 1,
    });
  }

  return ops;
}

export function computeUnifiedDiff(
  before: string | null,
  after: string,
  options: { contextLines?: number; maxLines?: number } = {},
): string {
  const contextLines = options.contextLines ?? 2;
  const maxLines = options.maxLines ?? 40;

  if (before === null) {
    const lines = splitLines(after);
    if (lines.length === 0) return "";
    const out = [`@@ -0,0 +1,${lines.length} @@`];
    for (const line of lines.slice(0, maxLines - 1)) {
      out.push(`+${line}`);
    }
    if (lines.length > maxLines - 1) {
      out.push(`... (+${lines.length - (maxLines - 1)} more lines)`);
    }
    return out.join("\n");
  }

  if (before === after) return "";

  const ops = lcsDiff(splitLines(before), splitLines(after));
  const changedIndices: number[] = [];
  for (let i = 0; i < ops.length; i++) {
    if (ops[i].type !== "equal") changedIndices.push(i);
  }
  if (changedIndices.length === 0) return "";

  // Group changed indices into hunks with surrounding context
  const hunks: Array<[number, number]> = [];
  for (const idx of changedIndices) {
    const start = Math.max(0, idx - contextLines);
    const end = Math.min(ops.length - 1, idx + contextLines);
    const prev = hunks[hunks.length - 1];
    if (prev && start <= prev[1] + 1) {
      prev[1] = Math.max(prev[1], end);
    } else {
      hunks.push([start, end]);
    }
  }

  const outputLines: string[] = [];
  let truncated = 0;

  for (const [start, end] of hunks) {
    const slice = ops.slice(start, end + 1);
    const oldStart =
      slice.find((o) => o.oldLine !== undefined)?.oldLine ?? 1;
    const newStart =
      slice.find((o) => o.newLine !== undefined)?.newLine ?? 1;
    const oldCount = slice.filter((o) => o.type !== "add").length;
    const newCount = slice.filter((o) => o.type !== "del").length;

    const hunkLines = [
      `@@ -${oldStart},${oldCount} +${newStart},${newCount} @@`,
      ...slice.map((op) => {
        const prefix = op.type === "add" ? "+" : op.type === "del" ? "-" : " ";
        return `${prefix}${op.line}`;
      }),
    ];

    for (const line of hunkLines) {
      if (outputLines.length < maxLines) {
        outputLines.push(line);
      } else {
        truncated++;
      }
    }
  }

  if (truncated > 0) {
    outputLines.push(`... (${truncated} more diff lines omitted)`);
  }

  return outputLines.join("\n");
}

export function formatUnifiedDiff(
  diff: string,
  options: { color?: boolean; indent?: string } = {},
): string {
  if (!diff.trim()) return "";
  const color = options.color ?? false;
  const indent = options.indent ?? "    ";
  const paint = (code: string, text: string) =>
    color ? `${code}${text}${ANSI.reset}` : text;

  return diff
    .split("\n")
    .map((line) => {
      if (line.startsWith("@@")) return `${indent}${paint(ANSI.cyan, line)}`;
      if (line.startsWith("+")) return `${indent}${paint(ANSI.green, line)}`;
      if (line.startsWith("-")) return `${indent}${paint(ANSI.red, line)}`;
      return `${indent}${paint(ANSI.dim, line)}`;
    })
    .join("\n");
}
