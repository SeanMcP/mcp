import { execFile } from "node:child_process";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

export interface GitSummary {
  branch: string;
  ahead: number;
  behind: number;
  staged: number;
  unstaged: number;
  untracked: number;
}

/**
 * Parse `git status --porcelain=v1 -b` output into a compact summary.
 */
export function parseGitStatusPorcelain(output: string): GitSummary | null {
  const lines = output.split(/\r?\n/).filter((l) => l.length > 0);
  if (lines.length === 0 || !lines[0]!.startsWith("## ")) {
    return null;
  }

  const header = lines[0]!.slice(3).trim();
  let branch = "HEAD";
  let ahead = 0;
  let behind = 0;

  if (header.startsWith("No commits yet on ")) {
    branch = header.slice("No commits yet on ".length).trim();
  } else if (header.startsWith("Initial commit on ")) {
    branch = header.slice("Initial commit on ".length).trim();
  } else if (header.startsWith("HEAD (no branch)")) {
    branch = "detached";
  } else {
    const bracketMatch = header.match(/\[(.+)\]$/);
    if (bracketMatch) {
      const aheadMatch = bracketMatch[1]!.match(/ahead (\d+)/);
      const behindMatch = bracketMatch[1]!.match(/behind (\d+)/);
      if (aheadMatch) ahead = Number(aheadMatch[1]);
      if (behindMatch) behind = Number(behindMatch[1]);
    }
    const withoutBrackets = header.replace(/\s*\[.+\]$/, "");
    branch = withoutBrackets.split("...")[0]!.trim() || "HEAD";
  }

  let staged = 0;
  let unstaged = 0;
  let untracked = 0;

  for (let i = 1; i < lines.length; i++) {
    const line = lines[i]!;
    if (line.length < 2) continue;
    const x = line[0]!;
    const y = line[1]!;
    if (x === "?" && y === "?") {
      untracked++;
    } else {
      if (x !== " ") staged++;
      if (y !== " ") unstaged++;
    }
  }

  return { branch, ahead, behind, staged, unstaged, untracked };
}

/**
 * Format a GitSummary into a compact footer badge, e.g. `(main)` or `(main*)`.
 */
export function formatGitSummary(summary: GitSummary): string {
  const dirty = summary.staged > 0 || summary.unstaged > 0 || summary.untracked > 0;
  return `(${summary.branch}${dirty ? "*" : ""})`;
}

/**
 * Inspect git status for `cwd` and return a compact summary string, or null
 * if `cwd` is not inside a git work tree or git is unavailable.
 */
export async function getGitFooterSummary(cwd: string): Promise<string | null> {
  try {
    const { stdout } = await execFileAsync(
      "git",
      ["status", "--porcelain=v1", "-b"],
      { cwd, timeout: 1000, maxBuffer: 1024 * 1024 },
    );
    const parsed = parseGitStatusPorcelain(stdout);
    return parsed ? formatGitSummary(parsed) : null;
  } catch {
    return null;
  }
}
