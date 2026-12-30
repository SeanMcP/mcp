import type { SlashCommand } from "./registry.ts";

export const toolsCommand: SlashCommand = {
  name: "tools",
  description: "List registered tools (built-in, custom, and MCP-server)",
  run(_args, ctx) {
    const tools = ctx.agent.tools.list();
    const lines = tools.map(
      (t) => `  ${t.name} [${t.source ?? "builtin"}] — ${t.description.slice(0, 80)}`,
    );
    ctx.write([`Tools (${tools.length}):`, ...lines].join("\n"));
  },
};

export const skillsCommand: SlashCommand = {
  name: "skills",
  description: "List discovered skills from ~/.agents/skills and .agents/skills",
  run(_args, ctx) {
    const { skills } = ctx.agent.context;
    if (skills.length === 0) {
      ctx.write("No skills loaded.");
      return;
    }
    const lines = skills.map(
      (s) => `  ${s.name} (${s.source}) — ${s.description || "(no description)"}`,
    );
    ctx.write([`Skills (${skills.length}):`, ...lines].join("\n"));
  },
};

export const mcpCommand: SlashCommand = {
  name: "mcp",
  usage: "[tools [server]|reload]",
  description: "Show connected MCP servers, list tools, or reload servers",
  subcommands: [
    { name: "tools", description: "List tools from MCP servers (optional: server name)" },
    { name: "reload", description: "Re-read mcp.json and reconnect MCP servers" },
  ],
  async run(args, ctx) {
    const parts = args.trim().split(/\s+/).filter(Boolean);
    const sub = (parts[0] ?? "").toLowerCase();
    const targetServer = parts[1];
    if (sub === "reload") {
      if (!ctx.reloadMcp) {
        ctx.write("MCP server reload is not available in this context.");
        return;
      }
      ctx.write("Reloading MCP servers...");
      const nextStatuses = await ctx.reloadMcp();
      if (nextStatuses.length === 0) {
        ctx.write("No MCP servers configured.");
        return;
      }
      const ok = nextStatuses.filter((s) => s.connected).length;
      const toolTotal = nextStatuses.reduce((sum, s) => sum + s.toolCount, 0);
      ctx.write(
        `Reloaded MCP servers: ${ok}/${nextStatuses.length} connected (${toolTotal} ${toolTotal === 1 ? "tool" : "tools"}).`,
      );
      return;
    }

    const statuses = ctx.getMcpStatuses?.() ?? [];
    if (statuses.length === 0) {
      ctx.write(
        "No MCP servers configured. Add servers to ~/.agents/mcp.json, .agents/mcp.json, or .mcp.json.",
      );
      return;
    }
    if (statuses.some((status) => status.connecting)) {
      ctx.write("MCP servers are still connecting. Try again shortly.");
      return;
    }
    const showTools = sub === "tools";
    const filteredStatuses =
      showTools && targetServer
        ? statuses.filter(
            (s) => s.name.toLowerCase() === targetServer.toLowerCase(),
          )
        : statuses;
    if (showTools && targetServer && filteredStatuses.length === 0) {
      ctx.write(`No MCP server named "${targetServer}".`);
      return;
    }
    const TOOL_PREVIEW_LIMIT = 10;
    const lines = ["MCP servers:"];
    for (const s of filteredStatuses) {
      if (s.connected) {
        lines.push(
          `  ✓ ${s.name} (${s.transport}) — ${s.toolCount} ${s.toolCount === 1 ? "tool" : "tools"}`,
        );
        if (showTools) {
          const toolsToShow = targetServer
            ? s.tools
            : s.tools.slice(0, TOOL_PREVIEW_LIMIT);
          for (const toolName of toolsToShow) {
            lines.push(`      • ${toolName}`);
          }
          const remaining = s.tools.length - toolsToShow.length;
          if (remaining > 0) {
            lines.push(
              `      … and ${remaining} more (run "/mcp tools ${s.name}" to see all)`,
            );
          }
        }
      } else {
        lines.push(
          `  ✗ ${s.name} (${s.transport}) — ${s.error ?? "disconnected"}`,
        );
      }
    }
    if (!showTools) {
      lines.push('Run "/mcp tools [server]" to list tools or "/mcp reload" to reconnect.');
    }
    ctx.write(lines.join("\n"));
  },
};
