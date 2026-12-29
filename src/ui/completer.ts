import { readdir } from "node:fs/promises";
import { isAbsolute, relative, resolve } from "node:path";
import type { SlashCommand, SlashCommandRegistry } from "../commands/index.ts";

const IGNORED_DIRS = new Set([
  ".git",
  "node_modules",
  "dist",
  "build",
  ".next",
  ".turbo",
  "coverage",
]);

export interface CompletionItem {
  label: string;
  insertText: string;
  description?: string;
}

export interface SlashCompletionResult {
  items: CompletionItem[];
  substring: string;
}

function findMatchingCommand(
  commands: SlashCommand[],
  token: string,
): SlashCommand | undefined {
  const lower = token.toLowerCase();
  return commands.find(
    (c) =>
      c.name === lower || (c.aliases ?? []).some((a) => a.toLowerCase() === lower),
  );
}

/**
 * Compute matching `/` commands (and subcommands like `/safety on`, `/memory list`,
 * `/resume latest`) for live preview and Tab completion.
 */
export function getSlashCompletions(
  registry: SlashCommandRegistry,
  lineBeforeCursor: string,
): SlashCompletionResult {
  // Slash commands only trigger at the beginning of the prompt (optional leading spaces)
  const match = lineBeforeCursor.match(/^\s*(\/[^\n]*)$/);
  if (!match) return { items: [], substring: "" };

  const slashPart = match[1]; // starts with "/"
  const body = slashPart.slice(1);
  const commands = registry.list();

  const spaceIdx = body.search(/\s/);
  if (spaceIdx === -1) {
    // Still typing command name: "/..."
    const prefix = body.toLowerCase();
    const items: CompletionItem[] = [];

    for (const cmd of commands) {
      const nameMatch = cmd.name.startsWith(prefix);
      const aliasMatch =
        prefix.length > 0 &&
        (cmd.aliases ?? []).some((a) => a.toLowerCase().startsWith(prefix));
      if (!nameMatch && !aliasMatch) continue;

      const usage = cmd.usage ? ` ${cmd.usage}` : "";
      const hasTrailingSpace = Boolean(cmd.usage || (cmd.subcommands?.length ?? 0) > 0);
      items.push({
        label: `/${cmd.name}${usage}`,
        insertText: `/${cmd.name}${hasTrailingSpace ? " " : ""}`,
        description: cmd.description,
      });
    }

    return { items, substring: slashPart };
  }

  // After command name: "/cmd <sub...>"
  const cmdToken = body.slice(0, spaceIdx);
  const afterCmd = body.slice(spaceIdx + 1);
  const cmd = findMatchingCommand(commands, cmdToken);
  if (!cmd || !cmd.subcommands || cmd.subcommands.length === 0) {
    return { items: [], substring: "" };
  }

  // Only complete the first argument token
  if (/\s/.test(afterCmd)) {
    return { items: [], substring: "" };
  }

  const subPrefix = afterCmd.toLowerCase();
  const items: CompletionItem[] = [];
  for (const sub of cmd.subcommands) {
    if (!sub.name.startsWith(subPrefix)) continue;
    const usage = sub.usage ? ` ${sub.usage}` : "";
    items.push({
      label: `/${cmd.name} ${sub.name}${usage}`,
      insertText: `${sub.name}${sub.expectsArgs ? " " : ""}`,
      description: sub.description,
    });
  }

  return { items, substring: afterCmd };
}

/**
 * Create a readline-compatible `completer` function supporting both:
 * - `/command` (and subcommand) completion via `commands`
 * - `@path` file/directory completion relative to `cwd`
 */
export function createAtCompleter(
  cwd: string,
  commands?: SlashCommandRegistry,
): (line: string) => Promise<[string[], string]> {
  const rootDir = resolve(cwd);

  return async (line: string): Promise<[string[], string]> => {
    if (commands && /^\s*\//.test(line) && !/(?:^|\s)@[^\s]*$/.test(line)) {
      const { items, substring } = getSlashCompletions(commands, line);
      if (items.length > 0) {
        return [items.map((item) => item.insertText), substring];
      }
      return [[], line];
    }

    const match = line.match(/(?:^|\s)@([^\s]*)$/);
    if (!match) return [[], line];

    const token = match[1];
    const substring = `@${token}`;

    const slashIdx = token.lastIndexOf("/");
    const dirPart = slashIdx === -1 ? "" : token.slice(0, slashIdx + 1);
    const namePrefix = slashIdx === -1 ? token : token.slice(slashIdx + 1);

    if (isAbsolute(token)) {
      return [[], substring];
    }

    const relDir = dirPart.replace(/^\.\//, "");
    const targetDir = relDir ? resolve(rootDir, relDir) : rootDir;
    const relFromRoot = relative(rootDir, targetDir);
    if (relFromRoot.startsWith("..") || isAbsolute(relFromRoot)) {
      return [[], substring];
    }

    let entries;
    try {
      entries = await readdir(targetDir, { withFileTypes: true });
    } catch {
      return [[], substring];
    }

    const showHidden = namePrefix.startsWith(".");
    const candidates: { label: string; isDir: boolean }[] = [];

    for (const entry of entries) {
      if (!showHidden && entry.name.startsWith(".")) continue;
      if (entry.isDirectory() && IGNORED_DIRS.has(entry.name)) continue;
      if (!entry.name.startsWith(namePrefix)) continue;

      const isDir = entry.isDirectory();
      const suffix = isDir ? "/" : "";
      candidates.push({
        label: `@${dirPart}${entry.name}${suffix}`,
        isDir,
      });
    }

    candidates.sort((a, b) => {
      if (a.isDir !== b.isDir) return a.isDir ? -1 : 1;
      return a.label.localeCompare(b.label);
    });

    if (candidates.length === 1 && !candidates[0].isDir) {
      return [[`${candidates[0].label} `], substring];
    }

    return [candidates.map((c) => c.label), substring];
  };
}
