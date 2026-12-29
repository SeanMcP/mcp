import { readdir } from "node:fs/promises";
import { isAbsolute, relative, resolve } from "node:path";
import type { SlashCommand, SlashCommandRegistry } from "../commands/registry.ts";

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

export interface CompleterOptions {
  /** Return available model IDs (e.g. from OpenRouter) for /route and /model completion. */
  getModels?: () => Promise<string[]> | string[];
}

const ROUTING_TIER_NAMES = ["fast", "balanced", "heavy"];

async function resolveModels(options: CompleterOptions): Promise<string[]> {
  if (!options.getModels) return [];
  try {
    return await options.getModels();
  } catch {
    return [];
  }
}

async function getDynamicSlashCompletions(
  line: string,
  options: CompleterOptions,
): Promise<SlashCompletionResult | null> {
  const match = line.match(/^\s*\/([^\n]*)$/);
  if (!match) return null;

  const body = match[1];
  const trailingSpace = /\s$/.test(body);
  const tokens = body.trim().split(/\s+/).filter(Boolean);
  if (tokens.length === 0) return null;

  const cmd = tokens[0].toLowerCase();
  const current = trailingSpace ? "" : tokens[tokens.length - 1];
  const argCount = trailingSpace ? tokens.length : tokens.length - 1;

  // /route set <tier> [<model-id>]
  if (cmd === "route" && tokens[1]?.toLowerCase() === "set") {
    if (argCount === 2) {
      const prefix = current.toLowerCase();
      const items = ROUTING_TIER_NAMES.filter((t) => t.startsWith(prefix)).map(
        (t) => ({
          label: t,
          insertText: `${t} `,
        }),
      );
      return { items, substring: current };
    }
    if (argCount === 3 && options.getModels) {
      const models = await resolveModels(options);
      const prefix = current.toLowerCase();
      const items = models
        .filter((m) => m.toLowerCase().startsWith(prefix))
        .map((m) => ({ label: m, insertText: m }));
      return { items, substring: current };
    }
  }

  // /route model <model-id>
  if (cmd === "route" && tokens[1]?.toLowerCase() === "model" && argCount === 2 && options.getModels) {
    const models = await resolveModels(options);
    const prefix = current.toLowerCase();
    const items = models
      .filter((m) => m.toLowerCase().startsWith(prefix))
      .map((m) => ({ label: m, insertText: m }));
    return { items, substring: current };
  }

  // /route setup <provider>
  if (cmd === "route" && tokens[1]?.toLowerCase() === "setup" && argCount === 2 && options.getModels) {
    const models = await resolveModels(options);
    const providers = [
      ...new Set(
        models
          .map((m) => m.split("/")[0]?.toLowerCase())
          .filter((p): p is string => Boolean(p)),
      ),
    ].sort();
    const prefix = current.toLowerCase();
    const items = providers
      .filter((p) => p.startsWith(prefix))
      .map((p) => ({ label: p, insertText: p }));
    return { items, substring: current };
  }

  // /model <model-id> (when not matching a subcommand prefix or when containing "/")
  if ((cmd === "model" || cmd === "m") && argCount === 1 && options.getModels) {
    const models = await resolveModels(options);
    const prefix = current.toLowerCase();
    const items = models
      .filter((m) => m.toLowerCase().startsWith(prefix))
      .map((m) => ({ label: m, insertText: m }));
    if (items.length > 0) {
      return { items, substring: current };
    }
  }

  return null;
}

/**
 * Create a readline-compatible `completer` function supporting both:
 * - `/command` (and subcommand / model ID) completion via `commands`
 * - `@path` file/directory completion relative to `cwd`
 */
export function createAtCompleter(
  cwd: string,
  commands?: SlashCommandRegistry,
  options: CompleterOptions = {},
): (line: string) => Promise<[string[], string]> {
  const rootDir = resolve(cwd);

  return async (line: string): Promise<[string[], string]> => {
    if (commands && /^\s*\//.test(line) && !/(?:^|\s)@[^\s]*$/.test(line)) {
      const { items, substring } = getSlashCompletions(commands, line);
      if (items.length > 0) {
        return [items.map((item) => item.insertText), substring];
      }
      const dynamic = await getDynamicSlashCompletions(line, options);
      if (dynamic && dynamic.items.length > 0) {
        return [dynamic.items.map((item) => item.insertText), dynamic.substring];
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
