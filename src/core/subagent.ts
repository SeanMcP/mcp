import { ToolRegistry } from "../tools/registry.ts";
import type { Tool, ToolResult } from "../tools/types.ts";
import { Agent, type AgentHooks } from "./agent.ts";

const READONLY_TOOLS = new Set(["read", "glob", "grep", "load_skill"]);

export interface SubagentToolOptions {
  parent: Agent;
  depth?: number;
  maxDepth?: number;
  maxToolIterations?: number;
  onApprovalRequest?: AgentHooks["onApprovalRequest"];
}

export function createSubagentTool(options: SubagentToolOptions): Tool {
  const depth = options.depth ?? 0;
  const maxDepth = options.maxDepth ?? 2;
  const maxToolIterations = options.maxToolIterations ?? 15;

  return {
    name: "subagent",
    source: "builtin",
    description:
      "Delegate a focused subtask to an isolated child agent with its own context window and return its final answer. Use mode='readonly' (default) for codebase exploration/research (multiple readonly subagents can run in parallel). Use mode='full' only when the subagent needs to edit files or run commands.",
    parameters: {
      type: "object",
      properties: {
        task: {
          type: "string",
          description:
            "Clear task description for the subagent, including what information or result to return.",
        },
        role: {
          type: "string",
          description:
            "Short 2-4 word role label (e.g. 'Codebase Explorer', 'Test Debugger').",
        },
        mode: {
          type: "string",
          enum: ["readonly", "full"],
          description:
            "Tool access mode: 'readonly' (default, read/glob/grep/load_skill) or 'full' (all parent tools).",
        },
        model: {
          type: "string",
          description:
            "Optional model override for this subagent (defaults to the parent agent's active model).",
        },
      },
      required: ["task"],
    },
    requiresSafetyCheck: false,
    allowParallel: (args) => args.mode !== "full",
    summarizeArgs: (args) => {
      const role = String(args.role ?? "Subagent");
      const mode = args.mode === "full" ? "full" : "readonly";
      const task = String(args.task ?? "").replace(/\s+/g, " ").trim();
      const snippet = task.length > 72 ? `${task.slice(0, 71)}…` : task;
      return `[${role} · ${mode}] ${snippet}`;
    },
    async execute(args, ctx): Promise<ToolResult> {
      const task = String(args.task ?? "").trim();
      if (!task) {
        return { output: "Error: 'task' is required.", isError: true };
      }

      if (depth >= maxDepth) {
        return {
          output: `Error: maximum subagent nesting depth (${maxDepth}) reached.`,
          isError: true,
        };
      }

      const role = String(args.role ?? "Subagent").trim() || "Subagent";
      const mode = args.mode === "full" ? "full" : "readonly";
      const explicitModel =
        typeof args.model === "string" && args.model.trim()
          ? args.model.trim()
          : null;
      const model = explicitModel ?? options.parent.model;

      const childTools = new ToolRegistry();
      for (const tool of options.parent.tools.list()) {
        if (tool.name === "subagent") continue;
        if (mode === "readonly" && !READONLY_TOOLS.has(tool.name)) continue;
        childTools.register(tool);
      }

      const child = new Agent({
        provider: options.parent.provider,
        model,
        context: options.parent.context,
        tools: childTools,
        safety: options.parent.safety,
        profiles:
          !explicitModel && options.parent.profiles?.activeProfileName
            ? options.parent.profiles.fork()
            : undefined,
        memoryStore: mode === "full" ? options.parent.memoryStore : undefined,
        reasoningEffort: options.parent.reasoningEffort,
        maxToolIterations,
        getDirectUserPrompts: () => options.parent.getRecentDirectUserPrompts(3),
        approvals: options.parent.approvals,
      });

      const parentMemories = options.parent.getLoadedMemories();
      if (parentMemories.length > 0) {
        child.loadMemories(parentMemories);
      }

      if (mode === "full" && depth + 1 < maxDepth) {
        childTools.register(
          createSubagentTool({
            parent: child,
            depth: depth + 1,
            maxDepth,
            maxToolIterations,
            onApprovalRequest:
              options.onApprovalRequest ?? ctx.requestApproval,
          }),
        );
      }

      let toolCallsCount = 0;
      const framedPrompt = [
        `Role: ${role} (${mode} subagent)`,
        "Complete the task below concisely and return only the findings or result the parent agent needs.",
        "",
        task,
      ].join("\n");

      try {
        const reply = await child.runTurn(
          framedPrompt,
          {
            onToolStart({ name, summary }) {
              toolCallsCount++;
              ctx.onSubagentProgress?.({
                role,
                message: `${name} ${summary}`,
              });
            },
            onApprovalRequest:
              options.onApprovalRequest ?? ctx.requestApproval,
            onMemoryScopeRequest:
              mode === "full" ? ctx.requestMemoryScope : undefined,
          },
          ctx.signal,
        );

        const usage = child.getUsage();
        const stats = [
          `${toolCallsCount} tool call${toolCallsCount === 1 ? "" : "s"}`,
          ...(usage.totalTokens > 0
            ? [`${usage.totalTokens.toLocaleString()} tokens`]
            : []),
        ].join(", ");

        return {
          output: `[${role} · ${stats}]\n${reply.trim() || "(no response)"}`,
        };
      } catch (err) {
        return {
          output: `Subagent "${role}" failed: ${(err as Error).message}`,
          isError: true,
        };
      } finally {
        options.parent.addUsage(child.getUsage());
      }
    },
  };
}
