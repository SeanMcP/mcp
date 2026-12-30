import { stat } from "node:fs/promises";
import { homedir } from "node:os";
import { resolve } from "node:path";
import { formatSessionLine } from "../core/session.ts";
import { formatPath } from "../ui/path.ts";
import { pickByNumber, type SlashCommand } from "./registry.ts";

export const cdCommand: SlashCommand = {
  name: "cd",
  usage: "[path]",
  description: "Change the working directory for this session (defaults to ~)",
  async run(args, ctx) {
    const raw = args.trim();
    const home = homedir();
    let target: string;
    if (!raw || raw === "~") {
      target = home;
    } else if (raw.startsWith("~/")) {
      target = resolve(home, raw.slice(2));
    } else {
      target = resolve(ctx.agent.context.cwd, raw);
    }

    try {
      const info = await stat(target);
      if (!info.isDirectory()) {
        ctx.write(`Not a directory: ${formatPath(target)}`);
        return;
      }
    } catch (err) {
      ctx.write(
        `Cannot cd to ${formatPath(target)}: ${(err as Error).message}`,
      );
      return;
    }

    process.chdir(target);
    ctx.agent.setCwd(target);
    const session = ctx.getSession();
    session.cwd = target;
    if (ctx.agent.memoryStore && ctx.agent.getLoadedMemories().length > 0) {
      const inherited = await ctx.agent.memoryStore.listInherited(target);
      ctx.agent.loadMemories(inherited);
    }
    ctx.write(`Changed directory to ${formatPath(target)}`);
  },
};

export const compactCommand: SlashCommand = {
  name: "compact",
  usage: "[focus]",
  description: "Summarize earlier turns to shrink conversation context",
  async run(args, ctx) {
    if (ctx.agent.getConversationMessages().length === 0) {
      ctx.write("Nothing to compact yet.");
      return;
    }
    ctx.write("Compacting conversation context...");
    try {
      const result = await ctx.agent.compact(args || undefined);
      ctx.write(
        `Compacted ${result.beforeMessages} messages → ${result.afterMessages} (~${result.beforeEstTokens.toLocaleString()} → ~${result.afterEstTokens.toLocaleString()} est. tokens).`,
      );
    } catch (err) {
      ctx.write(`Compaction failed: ${(err as Error).message}`);
    }
  },
};

export const usageCommand: SlashCommand = {
  name: "usage",
  description: "Show token usage and estimated context size for this session",
  run(_args, ctx) {
    const u = ctx.agent.getUsage();
    const estCtx = ctx.agent.estimateContextTokens();
    const msgs = ctx.agent.getConversationMessages().length;
    const lines = [
      `Session usage (${u.requests} request${u.requests === 1 ? "" : "s"}):`,
      `  prompt tokens:     ${u.promptTokens.toLocaleString()}`,
      `  completion tokens: ${u.completionTokens.toLocaleString()}`,
      `  total tokens:      ${u.totalTokens.toLocaleString()}`,
      ...(u.lastPromptTokens > 0
        ? [`  last prompt size:  ${u.lastPromptTokens.toLocaleString()} tokens`]
        : []),
      `  current context:   ~${estCtx.toLocaleString()} est. tokens (${msgs} messages)`,
      ...(u.cost > 0 ? [`  estimated cost:    $${u.cost.toFixed(4)}`] : []),
    ];
    ctx.write(lines.join("\n"));
  },
};

export const sessionsCommand: SlashCommand = {
  name: "sessions",
  description: "List recent saved sessions from ~/.mcp/sessions",
  async run(_args, ctx) {
    const recent = await ctx.sessionStore.listRecent(10);
    if (recent.length === 0) {
      ctx.write("No saved sessions yet.");
      return;
    }
    const activeId = ctx.getSession().id;
    const lines = recent.map((s) => {
      const marker = s.id === activeId ? "*" : " ";
      return `${marker} ${formatSessionLine(s)}`;
    });
    ctx.write([`Recent sessions (${recent.length}):`, ...lines].join("\n"));
  },
};

export const resumeCommand: SlashCommand = {
  name: "resume",
  usage: "<id|latest|recent>",
  description: "Resume a saved session by ID, 'latest', or pick from 'recent'",
  subcommands: [
    {
      name: "latest",
      description: "Resume the most recent saved session",
    },
    {
      name: "recent",
      description: "Pick from the five most recent saved sessions",
    },
  ],
  async run(args, ctx) {
    let sessionRef = args;
    if (!args || args === "recent") {
      const recent = await ctx.sessionStore.listRecent(5);
      if (recent.length === 0) {
        ctx.write("No saved sessions to resume.");
        return;
      }
      const lines = recent.map((s, i) => `  [${i + 1}] ${formatSessionLine(s)}`);
      if (args !== "recent" || !ctx.ask) {
        ctx.write(["Usage: /resume <id|latest|recent>", ...lines].join("\n"));
        return;
      }
      ctx.write(`Recent sessions (${recent.length}):\n${lines.join("\n")}`);
      const answer = (
        await ctx.ask("Select a session by number or ID (leave blank to cancel): ")
      ).trim();
      if (!answer) {
        ctx.write("Resume cancelled.");
        return;
      }
      sessionRef = pickByNumber(answer, recent.map((s) => s.id));
    }
    const loaded = await ctx.sessionStore.load(sessionRef);
    if (!loaded) {
      ctx.write(`Session "${sessionRef}" not found (or ambiguous prefix).`);
      return;
    }
    if (loaded.profile && ctx.agent.profiles) {
      const restored = ctx.agent.profiles.restoreSession(
        loaded.profile,
        loaded.model,
      );
      if (restored) {
        ctx.agent.model = loaded.model || restored.default.model;
      } else if (loaded.model) {
        ctx.agent.profiles.clearActiveProfile();
        ctx.agent.model = loaded.model;
      }
    } else if (loaded.model) {
      ctx.agent.profiles?.clearActiveProfile();
      ctx.agent.model = loaded.model;
    }
    ctx.agent.loadMessages(loaded.messages);
    ctx.setSession(loaded);
    ctx.write(
      `Resumed session ${loaded.id} ("${loaded.title}", ${loaded.messages.length} messages).`,
    );
  },
};

export const newSessionCommand: SlashCommand = {
  name: "new",
  description: "Start a new session (keeps the current one saved)",
  async run(_args, ctx) {
    const fresh = ctx.sessionStore.create({
      cwd: ctx.agent.context.cwd,
      provider: ctx.agent.provider.name,
      model: ctx.agent.model,
      profile: ctx.agent.profiles?.activeProfileName ?? undefined,
    });
    ctx.agent.clear();
    if (ctx.agent.memoryStore) {
      const inherited = await ctx.agent.memoryStore.listInherited(
        ctx.agent.context.cwd,
      );
      ctx.agent.loadMemories(inherited);
    }
    ctx.setSession(fresh);
    ctx.write(`Started new session ${fresh.id}.`);
  },
};

export const privateSessionCommand: SlashCommand = {
  name: "private",
  description: "Start a new session without any loaded memories",
  run(_args, ctx) {
    const fresh = ctx.sessionStore.create({
      cwd: ctx.agent.context.cwd,
      provider: ctx.agent.provider.name,
      model: ctx.agent.model,
      profile: ctx.agent.profiles?.activeProfileName ?? undefined,
    });
    ctx.agent.clear();
    ctx.agent.clearMemories();
    ctx.setSession(fresh);
    ctx.write(`Started new private session ${fresh.id} (no memories loaded).`);
  },
};

export const clearCommand: SlashCommand = {
  name: "clear",
  description: "Clear the terminal and reset conversation history in the current session",
  run(_args, ctx) {
    ctx.agent.clear();
    ctx.getSession().messages = [];
    ctx.clearScreen?.();
    ctx.write("Conversation cleared.");
  },
};

export const reloadCommand: SlashCommand = {
  name: "reload",
  aliases: ["r"],
  description: "Reload mcp and resume the current session with updated code & config",
  async run(_args, ctx) {
    if (!ctx.reload) {
      ctx.write("Reload is only supported in interactive CLI sessions.");
      return;
    }
    await ctx.reload();
  },
};

export const exitCommand: SlashCommand = {
  name: "exit",
  aliases: ["quit", "q"],
  description: "Exit mcp",
  run(_args, ctx) {
    ctx.exit();
  },
};
