import { getParentDirChoices, slugifyMemoryName } from "../core/memory.ts";
import { formatPath } from "../ui/path.ts";
import type { SlashCommand } from "./registry.ts";

export const memoryCommand: SlashCommand = {
  name: "memory",
  aliases: ["mem"],
  usage: "[list|clear|modify <text>]",
  description:
    "Load, list, clear, or modify inherited memories",
  subcommands: [
    {
      name: "list",
      description: "List inherited memories without loading them",
    },
    {
      name: "clear",
      description: "Clear loaded memories from this conversation",
    },
    {
      name: "modify",
      usage: "<text>",
      description: "Update existing memories using natural language",
      expectsArgs: true,
    },
  ],
  async run(args, ctx) {
    const store = ctx.agent.memoryStore;
    if (!store) {
      ctx.write("Memory store is not configured.");
      return;
    }

    const trimmedArgs = args.trim();
    const firstSpace = trimmedArgs.indexOf(" ");
    const sub = (
      firstSpace === -1 ? trimmedArgs : trimmedArgs.slice(0, firstSpace)
    ).toLowerCase();
    const subArgs =
      firstSpace === -1 ? "" : trimmedArgs.slice(firstSpace + 1).trim();

    if (sub === "clear") {
      ctx.agent.clearMemories();
      ctx.write("Cleared loaded memories from this conversation.");
      return;
    }

    const inherited = await store.listInherited(ctx.agent.context.cwd);
    if (sub === "modify") {
      if (!subArgs) {
        ctx.write("Usage: /memory modify <text>");
        return;
      }
      if (inherited.length === 0) {
        ctx.write(
          `No memories found to modify for ${formatPath(ctx.agent.context.cwd)}. Use /remember <text> to create one.`,
        );
        return;
      }
      if (!ctx.runPrompt) {
        ctx.write("Interactive prompt execution is not available for /memory modify.");
        return;
      }
      const fileList = inherited
        .map((m) => {
          const origin = m.scope === "global" ? "global" : m.dirPath;
          return `### ${m.fileName} (${m.scope}: ${origin})\nPath: ${m.filePath}\n\n${m.content}`;
        })
        .join("\n\n---\n\n");
      const prompt = [
        `The user wants to modify their saved memories with the following instruction:`,
        `> ${subArgs}`,
        "",
        "Below are all currently inherited memory files and their exact paths on disk:",
        "",
        fileList,
        "",
        "Determine which memory file(s) need to be updated and how. Apply the changes directly to those file path(s) using `edit` or `write` (or remove a file if the user asked to delete/forget everything in it). Keep edits concise and well-structured, then briefly summarize which file(s) you updated.",
      ].join("\n");
      await ctx.runPrompt(prompt);
      const refreshed = await store.listInherited(ctx.agent.context.cwd);
      ctx.agent.loadMemories(refreshed);
      return;
    }

    if (inherited.length === 0) {
      ctx.write(
        `No memories found for ${formatPath(ctx.agent.context.cwd)} (checked global and parent directories).`,
      );
      return;
    }

    const formatEntry = (m: (typeof inherited)[number]) => {
      const origin =
        m.scope === "global" ? "global" : formatPath(m.dirPath ?? "");
      const firstLine = m.content.split("\n")[0]?.trim() ?? "";
      const preview =
        firstLine.length > 70 ? `${firstLine.slice(0, 69)}…` : firstLine;
      return `  ${m.fileName} [${m.scope}: ${origin}] — ${preview}`;
    };

    if (sub === "list") {
      const loadedCount = ctx.agent.getLoadedMemories().length;
      ctx.write(
        [
          `Inherited memories (${inherited.length}, ${loadedCount} currently loaded):`,
          ...inherited.map(formatEntry),
        ].join("\n"),
      );
      return;
    }

    if (sub && sub !== "load") {
      ctx.write("Usage: /memory [list|clear|modify <text>]");
      return;
    }

    ctx.agent.loadMemories(inherited);
    ctx.write(
      [
        `Loaded ${inherited.length} memor${inherited.length === 1 ? "y" : "ies"} into conversation context:`,
        ...inherited.map(formatEntry),
      ].join("\n"),
    );
  },
};

export const rememberCommand: SlashCommand = {
  name: "remember",
  usage: "<text>",
  description: "Save a note to memory (prompts for scope: current dir, parent dir, or global)",
  async run(args, ctx) {
    const store = ctx.agent.memoryStore;
    if (!store) {
      ctx.write("Memory store is not configured.");
      return;
    }
    const content = args.trim();
    if (!content) {
      ctx.write("Usage: /remember <text>");
      return;
    }
    if (!ctx.askMemoryScope) {
      ctx.write("Interactive memory scope prompt is not available.");
      return;
    }
    const words = content
      .replace(/[^a-zA-Z0-9\s-]/g, " ")
      .trim()
      .split(/\s+/)
      .filter(Boolean)
      .slice(0, 4)
      .join("-");
    const name = slugifyMemoryName(words || "note");
    const decision = await ctx.askMemoryScope({
      name,
      content,
      cwd: ctx.agent.context.cwd,
      parentDirs: getParentDirChoices(ctx.agent.context.cwd),
    });
    if (decision.scope === "skip") {
      ctx.write("Memory not saved (skipped).");
      return;
    }
    const saved = await store.save(decision, name, content);
    const inherited = await store.listInherited(ctx.agent.context.cwd);
    ctx.agent.loadMemories(inherited);
    const scopeLabel =
      decision.scope === "global" ? "global" : formatPath(decision.dirPath);
    ctx.write(
      `Saved memory "${saved.fileName}" to ${scopeLabel} (${formatPath(saved.filePath)}).`,
    );
  },
};
