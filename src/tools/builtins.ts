import { execFile, spawn } from "node:child_process";
import { lstatSync, readlinkSync, realpathSync } from "node:fs";
import { mkdir, readdir, readFile, stat, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import { promisify } from "node:util";
import { getParentDirChoices, slugifyMemoryName } from "../core/memory.ts";
import { SENSITIVE_PATH_PATTERN } from "../core/safety.ts";
import { computeUnifiedDiff } from "../ui/diff.ts";
import { formatPath } from "../ui/path.ts";
import type {
  MemoryScopeDecision,
  Tool,
  ToolContext,
  ToolResult,
} from "./types.ts";

const execFileAsync = promisify(execFile);

const MAX_OUTPUT_CHARS = 30_000;
export const IGNORED_DIRS = new Set([
  ".git",
  "node_modules",
  "dist",
  "build",
  ".next",
  ".turbo",
  "coverage",
]);

function resolveWorkspacePath(cwd: string, inputPath: string): string {
  if (inputPath === "~" || inputPath.startsWith("~/")) {
    return join(homedir(), inputPath.slice(1));
  }
  return isAbsolute(inputPath) ? inputPath : resolve(cwd, inputPath);
}

/**
 * Resolve symlinks the way the OS will when the path is opened. The path may
 * not exist yet, so resolve its nearest existing ancestor and keep the rest.
 * Dangling symlinks are followed to their target.
 */
function realTargetPath(path: string): string {
  let current = path;
  let rest = "";
  for (let hops = 0; hops < 40; hops++) {
    try {
      return join(realpathSync(current), rest);
    } catch {
      try {
        if (lstatSync(current).isSymbolicLink()) {
          current = resolve(dirname(current), readlinkSync(current));
          continue;
        }
      } catch {
        // Does not exist: try the parent
      }
      if (dirname(current) === current) break;
      rest = join(basename(current), rest);
      current = dirname(current);
    }
  }
  return join(current, rest);
}

function isOutsideWorkspace(cwd: string, targetPath: string): boolean {
  const target = realTargetPath(resolveWorkspacePath(cwd, targetPath));
  const rel = relative(realTargetPath(cwd), target);
  return rel.startsWith("..") || isAbsolute(rel);
}

function isSensitivePath(cwd: string, targetPath: string): boolean {
  const resolved = resolveWorkspacePath(cwd, targetPath);
  return (
    SENSITIVE_PATH_PATTERN.test(resolved) ||
    SENSITIVE_PATH_PATTERN.test(realTargetPath(resolved))
  );
}

function truncateOutput(text: string, limit = MAX_OUTPUT_CHARS): string {
  if (text.length <= limit) return text;
  const half = Math.floor(limit / 2);
  return `${text.slice(0, half)}\n\n... [truncated ${text.length - limit} chars] ...\n\n${text.slice(-half)}`;
}

/** Keeps the first and last `limit / 2` chars of a stream, so memory stays bounded. */
class HeadTailBuffer {
  private head = "";
  private tail = "";
  private dropped = 0;
  private readonly half: number;

  constructor(limit: number) {
    this.half = Math.floor(limit / 2);
  }

  append(text: string): void {
    if (this.head.length < this.half) {
      const room = this.half - this.head.length;
      this.head += text.slice(0, room);
      text = text.slice(room);
    }
    this.tail += text;
    if (this.tail.length > this.half) {
      this.dropped += this.tail.length - this.half;
      this.tail = this.tail.slice(-this.half);
    }
  }

  toString(): string {
    if (this.dropped === 0) return this.head + this.tail;
    return `${this.head}\n\n... [truncated ${this.dropped} chars] ...\n\n${this.tail}`;
  }
}

function globToRegExp(pattern: string): RegExp {
  let regex = "^";
  let i = 0;
  while (i < pattern.length) {
    const ch = pattern[i];
    if (ch === "*") {
      if (pattern[i + 1] === "*") {
        regex += ".*";
        i += 2;
        if (pattern[i] === "/") i += 1;
      } else {
        regex += "[^/]*";
        i += 1;
      }
    } else if (ch === "?") {
      regex += "[^/]";
      i += 1;
    } else if ("\\^$+?.()|[]{}".includes(ch)) {
      regex += `\\${ch}`;
      i += 1;
    } else {
      regex += ch;
      i += 1;
    }
  }
  regex += "$";
  return new RegExp(regex);
}

const MAX_FILES = 20_000;
const MAX_GLOB_MATCHES = 500;
const MAX_GREP_HITS = 200;

interface FileList {
  /** Sorted paths, relative to the listed directory. */
  files: string[];
  truncated: boolean;
}

/**
 * Lists files under `dir`, respecting .gitignore when `dir` is in a git repo.
 * Walks the directory when git lists nothing, e.g. for an ignored directory.
 */
async function listFiles(dir: string): Promise<FileList> {
  const gitFiles = await listGitFiles(dir);
  const files = gitFiles?.length ? gitFiles : await walkFiles(dir);
  files.sort();
  return {
    files: files.slice(0, MAX_FILES),
    truncated: files.length > MAX_FILES,
  };
}

async function listGitFiles(dir: string): Promise<string[] | null> {
  const lsFiles = (...flags: string[]) =>
    execFileAsync("git", ["ls-files", "-z", ...flags], {
      cwd: dir,
      maxBuffer: 256 * 1024 * 1024,
    }).then(({ stdout }) => stdout.split("\0").filter(Boolean));
  try {
    const [listed, deleted] = await Promise.all([
      lsFiles("--cached", "--others", "--exclude-standard"),
      lsFiles("--deleted"),
    ]);
    const gone = new Set(deleted);
    return [...new Set(listed)].filter((f) => !gone.has(f));
  } catch {
    return null;
  }
}

async function walkFiles(dir: string): Promise<string[]> {
  const results: string[] = [];
  const walk = async (current: string): Promise<void> => {
    if (results.length > MAX_FILES) return;
    let entries;
    try {
      entries = await readdir(current, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (results.length > MAX_FILES) return;
      const fullPath = resolve(current, entry.name);
      if (entry.isDirectory()) {
        if (!IGNORED_DIRS.has(entry.name)) await walk(fullPath);
      } else if (entry.isFile()) {
        results.push(relative(dir, fullPath));
      }
    }
  };
  await walk(dir);
  return results;
}

function limitNote(what: string): string {
  return `\n[stopped early: ${what}]`;
}

export const readTool: Tool = {
  name: "read",
  source: "builtin",
  description:
    "Read a text file with line numbers. Supports optional startLine and endLine (1-indexed, inclusive).",
  parameters: {
    type: "object",
    properties: {
      path: { type: "string", description: "File path (relative to cwd or absolute)." },
      startLine: { type: "integer", description: "First line to read (1-indexed)." },
      endLine: { type: "integer", description: "Last line to read (1-indexed, inclusive)." },
    },
    required: ["path"],
  },
  requiresSafetyCheck: (args, ctx) => isSensitivePath(ctx.cwd, String(args.path ?? "")),
  summarizeArgs: (args) => String(args.path ?? ""),
  async execute(args, ctx): Promise<ToolResult> {
    const filePath = resolveWorkspacePath(ctx.cwd, String(args.path ?? ""));
    try {
      const content = await readFile(filePath, "utf8");
      const lines = content.split("\n");
      const start = Math.max(1, Number(args.startLine ?? 1));
      const end = Math.min(
        lines.length,
        args.endLine !== undefined ? Number(args.endLine) : start + 499,
      );
      const slice = lines
        .slice(start - 1, end)
        .map((line, idx) => `${start + idx}: ${line}`)
        .join("\n");
      const header = `File: ${filePath} (lines ${start}-${end} of ${lines.length})\n`;
      return { output: truncateOutput(header + slice) };
    } catch (err) {
      return {
        output: `Error reading ${filePath}: ${(err as Error).message}`,
        isError: true,
      };
    }
  },
};

export const writeTool: Tool = {
  name: "write",
  source: "builtin",
  description:
    "Create or overwrite a file with the given content. Parent directories are created automatically.",
  parameters: {
    type: "object",
    properties: {
      path: { type: "string", description: "File path (relative to cwd or absolute)." },
      content: { type: "string", description: "Full content to write to the file." },
    },
    required: ["path", "content"],
  },
  requiresSafetyCheck: (args, ctx) =>
    isOutsideWorkspace(ctx.cwd, String(args.path ?? "")),
  summarizeArgs: (args) => String(args.path ?? ""),
  async previewDiff(args, ctx): Promise<string | undefined> {
    const filePath = resolveWorkspacePath(ctx.cwd, String(args.path ?? ""));
    const content = String(args.content ?? "");
    let before: string | null = null;
    try {
      before = await readFile(filePath, "utf8");
    } catch {
      before = null;
    }
    return computeUnifiedDiff(before, content) || undefined;
  },
  async execute(args, ctx): Promise<ToolResult> {
    const filePath = resolveWorkspacePath(ctx.cwd, String(args.path ?? ""));
    const content = String(args.content ?? "");
    try {
      let before: string | null = null;
      try {
        before = await readFile(filePath, "utf8");
      } catch {
        before = null;
      }
      await mkdir(dirname(filePath), { recursive: true });
      await writeFile(filePath, content, "utf8");
      const diff = computeUnifiedDiff(before, content);
      return {
        output: `Wrote ${content.length} bytes to ${filePath}`,
        ...(diff ? { diff } : {}),
      };
    } catch (err) {
      return {
        output: `Error writing ${filePath}: ${(err as Error).message}`,
        isError: true,
      };
    }
  },
};

export const editTool: Tool = {
  name: "edit",
  source: "builtin",
  description:
    "Edit an existing file by replacing an exact target string with a replacement string.",
  parameters: {
    type: "object",
    properties: {
      path: { type: "string", description: "File path (relative to cwd or absolute)." },
      target: { type: "string", description: "Exact existing text to replace." },
      replacement: { type: "string", description: "Replacement text." },
      replaceAll: {
        type: "boolean",
        description: "Replace all occurrences instead of requiring a unique match.",
      },
    },
    required: ["path", "target", "replacement"],
  },
  requiresSafetyCheck: (args, ctx) =>
    isOutsideWorkspace(ctx.cwd, String(args.path ?? "")),
  summarizeArgs: (args) => String(args.path ?? ""),
  async previewDiff(args, ctx): Promise<string | undefined> {
    const filePath = resolveWorkspacePath(ctx.cwd, String(args.path ?? ""));
    const target = String(args.target ?? "");
    const replacement = String(args.replacement ?? "");
    const replaceAll = Boolean(args.replaceAll);
    if (!target) return undefined;
    try {
      const content = await readFile(filePath, "utf8");
      const occurrences = content.split(target).length - 1;
      if (occurrences === 0 || (occurrences > 1 && !replaceAll)) {
        return undefined;
      }
      const updated = replaceAll
        ? content.split(target).join(replacement)
        : content.replace(target, replacement);
      return computeUnifiedDiff(content, updated) || undefined;
    } catch {
      return undefined;
    }
  },
  async execute(args, ctx): Promise<ToolResult> {
    const filePath = resolveWorkspacePath(ctx.cwd, String(args.path ?? ""));
    const target = String(args.target ?? "");
    const replacement = String(args.replacement ?? "");
    const replaceAll = Boolean(args.replaceAll);

    if (!target) {
      return { output: "Error: target string must not be empty.", isError: true };
    }

    try {
      const content = await readFile(filePath, "utf8");
      const occurrences = content.split(target).length - 1;
      if (occurrences === 0) {
        return {
          output: `Error: target text not found in ${filePath}.`,
          isError: true,
        };
      }
      if (occurrences > 1 && !replaceAll) {
        return {
          output: `Error: target text matched ${occurrences} times in ${filePath}. Provide more surrounding context or set replaceAll: true.`,
          isError: true,
        };
      }

      const updated = replaceAll
        ? content.split(target).join(replacement)
        : content.replace(target, replacement);
      await writeFile(filePath, updated, "utf8");
      const diff = computeUnifiedDiff(content, updated);
      return {
        output: `Updated ${filePath} (${replaceAll ? occurrences : 1} replacement${occurrences === 1 ? "" : "s"}).`,
        ...(diff ? { diff } : {}),
      };
    } catch (err) {
      return {
        output: `Error editing ${filePath}: ${(err as Error).message}`,
        isError: true,
      };
    }
  },
};

export const bashTool: Tool = {
  name: "bash",
  source: "builtin",
  description:
    "Execute a shell command in the workspace directory. Returns exit code, stdout, and stderr.",
  parameters: {
    type: "object",
    properties: {
      command: { type: "string", description: "Shell command to execute." },
      timeoutMs: {
        type: "integer",
        description: "Optional timeout in milliseconds (default 60000).",
      },
    },
    required: ["command"],
  },
  requiresSafetyCheck: true,
  summarizeArgs: (args) => String(args.command ?? ""),
  async execute(args, ctx): Promise<ToolResult> {
    const command = String(args.command ?? "");
    const timeoutMs = Math.max(1000, Number(args.timeoutMs ?? 60_000));

    return new Promise((resolvePromise) => {
      // Own process group, so a kill reaches every process the command started
      const child = spawn(command, {
        cwd: ctx.cwd,
        shell: true,
        env: process.env,
        detached: true,
      });

      const stdout = new HeadTailBuffer(MAX_OUTPUT_CHARS);
      const stderr = new HeadTailBuffer(MAX_OUTPUT_CHARS);
      let timedOut = false;
      let forceKillTimer: NodeJS.Timeout | undefined;

      const killGroup = (signal: NodeJS.Signals) => {
        try {
          if (child.pid) process.kill(-child.pid, signal);
        } catch {
          // Already exited
        }
      };
      const stop = () => {
        killGroup("SIGTERM");
        forceKillTimer ??= setTimeout(() => killGroup("SIGKILL"), 2000);
      };

      const timer = setTimeout(() => {
        timedOut = true;
        stop();
      }, timeoutMs);
      ctx.signal?.addEventListener("abort", stop, { once: true });

      const finish = (result: ToolResult) => {
        clearTimeout(timer);
        clearTimeout(forceKillTimer);
        ctx.signal?.removeEventListener("abort", stop);
        resolvePromise(result);
      };

      child.stdout.on("data", (chunk: Buffer) => stdout.append(chunk.toString("utf8")));
      child.stderr.on("data", (chunk: Buffer) => stderr.append(chunk.toString("utf8")));

      child.on("error", (err) => {
        finish({ output: `Failed to run command: ${err.message}`, isError: true });
      });

      child.on("close", (code, signal) => {
        const out = stdout.toString();
        const err = stderr.toString();
        const parts: string[] = [];
        if (timedOut) parts.push(`[timed out after ${timeoutMs}ms]`);
        if (out.trim()) parts.push(out.trimEnd());
        if (err.trim()) parts.push(`[stderr]\n${err.trimEnd()}`);
        parts.push(signal ? `[stopped by ${signal}]` : `[exit code: ${code}]`);
        finish({
          output: truncateOutput(parts.join("\n")),
          isError: timedOut || signal !== null || code !== 0,
        });
      });
    });
  },
};

export const globTool: Tool = {
  name: "glob",
  source: "builtin",
  description:
    "Find files in the workspace matching a glob pattern (e.g. 'src/**/*.ts', '*.json').",
  parameters: {
    type: "object",
    properties: {
      pattern: { type: "string", description: "Glob pattern to match." },
      dir: {
        type: "string",
        description: "Optional subdirectory to search (defaults to cwd).",
      },
    },
    required: ["pattern"],
  },
  requiresSafetyCheck: false,
  summarizeArgs: (args) => String(args.pattern ?? ""),
  async execute(args, ctx): Promise<ToolResult> {
    const pattern = String(args.pattern ?? "**/*");
    const searchDir = args.dir
      ? resolveWorkspacePath(ctx.cwd, String(args.dir))
      : ctx.cwd;
    const { files, truncated } = await listFiles(searchDir);
    const regex = globToRegExp(pattern);
    const matches = files.filter((f) => regex.test(f));
    const notes =
      (truncated ? limitNote(`only the first ${MAX_FILES} files were searched`) : "") +
      (matches.length > MAX_GLOB_MATCHES
        ? limitNote(`showing ${MAX_GLOB_MATCHES} of ${matches.length} matches`)
        : "");
    if (matches.length === 0) {
      return { output: `No files matched "${pattern}".${notes}` };
    }
    return {
      output: truncateOutput(matches.slice(0, MAX_GLOB_MATCHES).join("\n")) + notes,
    };
  },
};

export const grepTool: Tool = {
  name: "grep",
  source: "builtin",
  description:
    "Search for a text or regular expression pattern across files in the workspace.",
  parameters: {
    type: "object",
    properties: {
      pattern: { type: "string", description: "Regex or text pattern to search for." },
      dir: { type: "string", description: "Optional directory or file to search." },
      caseSensitive: { type: "boolean", description: "Case-sensitive search (default false)." },
    },
    required: ["pattern"],
  },
  requiresSafetyCheck: (args, ctx) =>
    args.dir !== undefined && isSensitivePath(ctx.cwd, String(args.dir)),
  summarizeArgs: (args) => String(args.pattern ?? ""),
  async execute(args, ctx): Promise<ToolResult> {
    const rawPattern = String(args.pattern ?? "");
    if (!rawPattern) {
      return { output: "Error: pattern is required.", isError: true };
    }
    let regex: RegExp;
    try {
      regex = new RegExp(rawPattern, args.caseSensitive ? "" : "i");
    } catch (err) {
      return {
        output: `Invalid regex "${rawPattern}": ${(err as Error).message}`,
        isError: true,
      };
    }

    const target = args.dir
      ? resolveWorkspacePath(ctx.cwd, String(args.dir))
      : ctx.cwd;
    let files: string[];
    let truncated = false;
    try {
      const targetStat = await stat(target);
      if (targetStat.isFile()) {
        files = [relative(ctx.cwd, target)];
      } else {
        const listed = await listFiles(target);
        files = listed.files.map((f) => relative(ctx.cwd, resolve(target, f)));
        truncated = listed.truncated;
      }
    } catch (err) {
      return {
        output: `Error accessing ${target}: ${(err as Error).message}`,
        isError: true,
      };
    }

    const hits: string[] = [];
    for (const relPath of files) {
      if (hits.length >= MAX_GREP_HITS) break;
      const fullPath = resolve(ctx.cwd, relPath);
      try {
        const info = await stat(fullPath);
        if (info.size > 512_000) continue; // skip large/binary files
        const content = await readFile(fullPath, "utf8");
        if (content.includes("\0")) continue;
        const lines = content.split("\n");
        for (let i = 0; i < lines.length; i++) {
          if (regex.test(lines[i])) {
            hits.push(`${relPath}:${i + 1}: ${lines[i].trim()}`);
            if (hits.length >= MAX_GREP_HITS) break;
          }
        }
      } catch {
        continue;
      }
    }

    const notes =
      (truncated ? limitNote(`only the first ${MAX_FILES} files were searched`) : "") +
      (hits.length >= MAX_GREP_HITS ? limitNote(`showing the first ${MAX_GREP_HITS} matches`) : "");
    if (hits.length === 0) {
      return { output: `No matches for "${rawPattern}".${notes}` };
    }
    return { output: truncateOutput(hits.join("\n")) + notes };
  },
};

export const loadSkillTool: Tool = {
  name: "load_skill",
  source: "builtin",
  description:
    "Load the full instructions of an available skill by name (from ~/.agents/skills or .agents/skills).",
  parameters: {
    type: "object",
    properties: {
      name: { type: "string", description: "Skill name to load." },
    },
    required: ["name"],
  },
  requiresSafetyCheck: false,
  summarizeArgs: (args) => String(args.name ?? ""),
  async execute(args, ctx): Promise<ToolResult> {
    const name = String(args.name ?? "");
    const skill = ctx.skills.find((s) => s.name === name);
    if (!skill) {
      const available = ctx.skills.map((s) => s.name).join(", ") || "(none)";
      return {
        output: `Skill "${name}" not found. Available skills: ${available}`,
        isError: true,
      };
    }
    try {
      const content = await readFile(skill.filePath, "utf8");
      return { output: truncateOutput(content) };
    } catch (err) {
      return {
        output: `Error reading skill "${name}": ${(err as Error).message}`,
        isError: true,
      };
    }
  },
};

export const saveMemoryTool: Tool = {
  name: "save_memory",
  source: "builtin",
  description:
    "Save a durable memory (user preference, project convention, or recurring fact) to a Markdown file under ~/.mcp/memories/. Choose scope 'current' for information specific to the current project and 'global' only for preferences or facts that apply across all projects. If the appropriate directory is ambiguous, omit scope and the user will be prompted to choose the current directory, a parent directory, global, or skip.",
  parameters: {
    type: "object",
    properties: {
      name: {
        type: "string",
        description:
          "Short topic name for the memory file (e.g. 'conventions', 'testing', 'deploy').",
      },
      content: {
        type: "string",
        description: "Concise Markdown content to save as the memory.",
      },
      reason: {
        type: "string",
        description: "Optional brief note on why this is worth remembering.",
      },
      scope: {
        type: "string",
        enum: ["current", "global"],
        description:
          "Use 'current' for project-specific information or 'global' for cross-project preferences and facts. Omit when the appropriate directory is ambiguous.",
      },
    },
    required: ["name", "content"],
  },
  requiresSafetyCheck: false,
  summarizeArgs: (args) => `${slugifyMemoryName(String(args.name ?? "memory"))}.md`,
  async execute(args, ctx): Promise<ToolResult> {
    if (!ctx.memoryStore) {
      return { output: "Memory store is not configured.", isError: true };
    }
    const name = String(args.name ?? "").trim();
    const content = String(args.content ?? "").trim();
    const reason = args.reason ? String(args.reason).trim() : undefined;
    const requestedScope = args.scope === "current" || args.scope === "global"
      ? args.scope
      : undefined;

    if (!name || !content) {
      return {
        output: "Error: both 'name' and 'content' are required.",
        isError: true,
      };
    }

    let decision: MemoryScopeDecision;
    if (requestedScope === "global") {
      decision = { scope: "global" };
    } else if (requestedScope === "current") {
      decision = { scope: "dir", dirPath: ctx.cwd };
    } else {
      const requestMemoryScope = ctx.requestMemoryScope;
      if (!requestMemoryScope) {
        return {
          output: "Memory not saved (no interactive scope prompt available).",
        };
      }
      decision = await requestMemoryScope({
        name: slugifyMemoryName(name),
        content,
        reason,
        cwd: ctx.cwd,
        parentDirs: getParentDirChoices(ctx.cwd),
      });
    }

    if (decision.scope === "skip") {
      return { output: "Memory not saved (skipped by user)." };
    }

    const saved = await ctx.memoryStore.save(decision, name, content);
    const scopeLabel =
      decision.scope === "global" ? "global" : formatPath(decision.dirPath);
    return {
      output: `Saved memory "${saved.fileName}" to ${scopeLabel} (${formatPath(saved.filePath)}).`,
    };
  },
};

export function createBuiltinTools(): Tool[] {
  return [
    readTool,
    writeTool,
    editTool,
    bashTool,
    globTool,
    grepTool,
    loadSkillTool,
    saveMemoryTool,
  ];
}

export function shouldCheckSafety(
  tool: Tool,
  args: Record<string, unknown>,
  ctx: ToolContext,
): boolean {
  if (typeof tool.requiresSafetyCheck === "function") {
    return tool.requiresSafetyCheck(args, ctx);
  }
  return Boolean(tool.requiresSafetyCheck);
}
