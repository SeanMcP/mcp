import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";

export type MemoryScopeKind = "global" | "parent" | "current";

export interface MemoryEntry {
  name: string;
  fileName: string;
  filePath: string;
  scope: MemoryScopeKind;
  /** Absolute directory path this memory is tied to, or null for global. */
  dirPath: string | null;
  content: string;
}

export type MemoryTarget =
  | { scope: "global" }
  | { scope: "dir"; dirPath: string };

export function slugifyMemoryName(name: string): string {
  const withoutExt = name.trim().replace(/\.md$/i, "");
  const slug = withoutExt
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return slug || "memory";
}

export function encodeDirPath(dirPath: string): string {
  return encodeURIComponent(resolve(dirPath));
}

export function getAncestorDirs(cwd: string): string[] {
  const resolved = resolve(cwd);
  const ancestors: string[] = [];
  let current = resolved;
  while (true) {
    ancestors.push(current);
    const parent = dirname(current);
    if (parent === current) break;
    current = parent;
  }
  // Return broadest -> most specific (e.g. /, /Users, ..., cwd)
  return ancestors.reverse();
}

/**
 * Returns parent directories of `cwd` suitable for a save-scope picker,
 * ordered nearest-parent-first, stopping at `homeDir` (inclusive) when `cwd`
 * is inside `homeDir`, or capped at 4 levels otherwise.
 */
export function getParentDirChoices(
  cwd: string,
  homeDir = homedir(),
): string[] {
  const resolvedCwd = resolve(cwd);
  const resolvedHome = resolve(homeDir);
  const parents: string[] = [];
  let current = dirname(resolvedCwd);

  while (current !== resolvedCwd) {
    parents.push(current);
    if (current === resolvedHome) break;
    const next = dirname(current);
    if (next === current) break;
    if (!resolvedCwd.startsWith(resolvedHome) && parents.length >= 4) break;
    current = next;
  }

  return parents;
}

export class MemoryStore {
  readonly memoriesDir: string;
  readonly globalDir: string;
  readonly dirsRoot: string;

  constructor(options: { mcpDir?: string; homeDir?: string } = {}) {
    const base =
      options.mcpDir ??
      process.env.MCP_HOME ??
      join(options.homeDir ?? homedir(), ".mcp");
    this.memoriesDir = join(base, "memories");
    this.globalDir = join(this.memoriesDir, "global");
    this.dirsRoot = join(this.memoriesDir, "dirs");
  }

  scopeDir(target: MemoryTarget): string {
    if (target.scope === "global") return this.globalDir;
    return join(this.dirsRoot, encodeDirPath(target.dirPath));
  }

  async save(
    target: MemoryTarget,
    name: string,
    content: string,
  ): Promise<MemoryEntry> {
    const slug = slugifyMemoryName(name);
    const fileName = `${slug}.md`;
    const dir = this.scopeDir(target);
    const filePath = join(dir, fileName);

    await mkdir(dir, { recursive: true });
    const normalized = content.trimEnd() + "\n";
    await writeFile(filePath, normalized, "utf8");

    return {
      name: slug,
      fileName,
      filePath,
      scope: target.scope === "global" ? "global" : "current",
      dirPath: target.scope === "global" ? null : resolve(target.dirPath),
      content: normalized.trim(),
    };
  }

  private async readDirMemories(
    dirOnDisk: string,
    scope: MemoryScopeKind,
    mappedDirPath: string | null,
  ): Promise<MemoryEntry[]> {
    let entries;
    try {
      entries = await readdir(dirOnDisk, { withFileTypes: true });
    } catch {
      return [];
    }

    const memories: MemoryEntry[] = [];
    for (const entry of entries) {
      if (!entry.isFile() || !entry.name.endsWith(".md")) continue;
      const filePath = join(dirOnDisk, entry.name);
      try {
        const raw = await readFile(filePath, "utf8");
        if (!raw.trim()) continue;
        memories.push({
          name: entry.name.replace(/\.md$/i, ""),
          fileName: entry.name,
          filePath,
          scope,
          dirPath: mappedDirPath,
          content: raw.trim(),
        });
      } catch {
        continue;
      }
    }

    return memories.sort((a, b) => a.name.localeCompare(b.name));
  }

  async listInherited(cwd: string): Promise<MemoryEntry[]> {
    const resolvedCwd = resolve(cwd);
    const results: MemoryEntry[] = [];

    // 1. Global memories
    const globalMemories = await this.readDirMemories(
      this.globalDir,
      "global",
      null,
    );
    results.push(...globalMemories);

    // 2. Ancestor directories (broadest -> current)
    const ancestors = getAncestorDirs(resolvedCwd);
    for (const dirPath of ancestors) {
      const scope: MemoryScopeKind =
        dirPath === resolvedCwd ? "current" : "parent";
      const mapped = await this.readDirMemories(
        join(this.dirsRoot, encodeDirPath(dirPath)),
        scope,
        dirPath,
      );
      results.push(...mapped);
    }

    return results;
  }
}
