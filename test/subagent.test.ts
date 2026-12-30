import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { describe, it } from "node:test";
import { DEFAULT_SETTINGS } from "../src/config/agents-dir.ts";
import { Agent } from "../src/core/agent.ts";
import { ProfileManager } from "../src/core/profiles.ts";
import { SafetyEvaluator } from "../src/core/safety.ts";
import { createSubagentTool } from "../src/core/subagent.ts";
import type { CompletionRequest, Provider } from "../src/providers/types.ts";
import { createBuiltinTools } from "../src/tools/builtins.ts";
import { ToolRegistry } from "../src/tools/registry.ts";
import { createInteractivePrompt, type PromptInput, type PromptOutput } from "../src/ui/input.ts";
import { createTurnHooks } from "../src/ui/terminal.ts";

describe("subagent tool", () => {
  it("runs a readonly subagent with restricted tools, progress, and usage rollup", async () => {
    const cwd = await mkdtemp(join(tmpdir(), "mcp-subagent-test-"));
    try {
      await writeFile(join(cwd, "note.txt"), "hello from note\n", "utf8");

      const seenToolSets: string[][] = [];
      let childStep = 0;

      const provider: Provider = {
        name: "mock",
        async complete(req: CompletionRequest) {
          seenToolSets.push((req.tools ?? []).map((t) => t.name).sort());

          const isSubagent = req.messages.some(
            (m) => m.role === "user" && m.content.includes("Role: Explorer"),
          );

          if (!isSubagent) {
            // Parent turn
            const hasToolResult = req.messages.some((m) => m.role === "tool");
            if (!hasToolResult) {
              return {
                content: "",
                toolCalls: [
                  {
                    id: "call_sub_1",
                    name: "subagent",
                    arguments: JSON.stringify({
                      role: "Explorer",
                      task: "Read note.txt and report its contents.",
                    }),
                  },
                ],
                usage: { promptTokens: 100, completionTokens: 20, totalTokens: 120, cost: 0.001 },
              };
            }
            return {
              content: "Done via subagent.",
              toolCalls: [],
              usage: { promptTokens: 150, completionTokens: 15, totalTokens: 165, cost: 0.001 },
            };
          }

          // Subagent turns
          childStep++;
          if (childStep === 1) {
            return {
              content: "",
              toolCalls: [
                {
                  id: "child_read_1",
                  name: "read",
                  arguments: JSON.stringify({ path: "note.txt" }),
                },
              ],
              usage: { promptTokens: 50, completionTokens: 10, totalTokens: 60, cost: 0.0005 },
            };
          }
          return {
            content: "note.txt says: hello from note",
            toolCalls: [],
            usage: { promptTokens: 70, completionTokens: 15, totalTokens: 85, cost: 0.0005 },
          };
        },
      };

      const tools = new ToolRegistry();
      tools.registerAll(createBuiltinTools());

      const agent = new Agent({
        provider,
        model: "main-model",
        context: {
          agentsDir: cwd,
          cwd,
          settings: DEFAULT_SETTINGS,
          instructions: [],
          skills: [],
          mcpServers: {},
          customToolPaths: [],
        },
        tools,
        safety: new SafetyEvaluator({
          provider,
          model: "safety",
          confidenceThreshold: 0.85,
          enabled: false,
        }),
      });
      tools.register(createSubagentTool({ parent: agent }));

      const progress: Array<{ role: string; message: string }> = [];
      const reply = await agent.runTurn("check note.txt", {
        onSubagentProgress: (info) => progress.push(info),
      });

      assert.equal(reply, "Done via subagent.");
      assert.equal(progress.length, 1);
      assert.equal(progress[0].role, "Explorer");
      assert.match(progress[0].message, /read note\.txt/);

      // Child tool set should only contain readonly tools
      assert.deepEqual(seenToolSets[1], ["glob", "grep", "load_skill", "read"]);

      // Usage should include both parent (120 + 165) and child (60 + 85) = 430
      const usage = agent.getUsage();
      assert.equal(usage.totalTokens, 430);
      assert.ok(Math.abs(usage.cost - 0.003) < 1e-9);

      // Parent received subagent summary in tool result
      const toolMsg = agent
        .getMessages()
        .find((m) => m.role === "tool" && m.toolCallId === "call_sub_1");
      assert.ok(toolMsg && toolMsg.role === "tool");
      assert.match(toolMsg.content, /note\.txt says: hello from note/);
    } finally {
      await rm(cwd, { recursive: true, force: true });
    }
  });

  it("executes multiple readonly subagent calls in parallel and inherits memories", async () => {
    const cwd = await mkdtemp(join(tmpdir(), "mcp-subagent-par-test-"));
    try {
      let inFlight = 0;
      let maxConcurrent = 0;
      const childSystemPrompts: string[] = [];

      const provider: Provider = {
        name: "mock",
        async complete(req: CompletionRequest) {
          const isChild = req.messages.some(
            (m) => m.role === "user" && m.content.includes("readonly subagent"),
          );

          if (!isChild) {
            if (!req.messages.some((m) => m.role === "tool")) {
              return {
                content: "",
                toolCalls: [
                  {
                    id: "sub_a",
                    name: "subagent",
                    arguments: JSON.stringify({ role: "A", task: "Task A" }),
                  },
                  {
                    id: "sub_b",
                    name: "subagent",
                    arguments: JSON.stringify({ role: "B", task: "Task B" }),
                  },
                ],
              };
            }
            return { content: "Both done.", toolCalls: [] };
          }

          childSystemPrompts.push(req.messages[0]?.content ?? "");
          inFlight++;
          maxConcurrent = Math.max(maxConcurrent, inFlight);
          await new Promise((r) => setTimeout(r, 30));
          inFlight--;
          return { content: "finished", toolCalls: [] };
        },
      };

      const tools = new ToolRegistry();
      tools.registerAll(createBuiltinTools());

      const profiles = new ProfileManager({
        providerClient: provider,
        routerModel: "model/router",
        config: {
          defaultProfile: "planning",
          profiles: {
            planning: {
              default: { model: "main-model" },
              instructions: "Return a concise implementation plan.",
            },
          },
        },
      });
      const agent = new Agent({
        provider,
        model: "main-model",
        context: {
          agentsDir: cwd,
          cwd,
          settings: DEFAULT_SETTINGS,
          instructions: [],
          skills: [],
          mcpServers: {},
          customToolPaths: [],
        },
        tools,
        safety: new SafetyEvaluator({
          provider,
          model: "safety",
          confidenceThreshold: 0.85,
          enabled: false,
        }),
        profiles,
      });
      agent.loadMemories([
        {
          name: "rules",
          fileName: "rules.md",
          filePath: join(cwd, "rules.md"),
          scope: "current",
          dirPath: cwd,
          content: "Always use pnpm.",
        },
      ]);
      tools.register(createSubagentTool({ parent: agent }));

      const reply = await agent.runTurn("do both");
      assert.equal(reply, "Both done.");
      assert.equal(maxConcurrent, 2);
      assert.equal(childSystemPrompts.length, 2);
      for (const sys of childSystemPrompts) {
        assert.match(sys, /Always use pnpm\./);
        assert.match(sys, /## Profile Instructions\n\nReturn a concise implementation plan\./);
      }
    } finally {
      await rm(cwd, { recursive: true, force: true });
    }
  });

  it("enforces maxDepth on nested subagents", async () => {
    const cwd = await mkdtemp(join(tmpdir(), "mcp-subagent-depth-test-"));
    try {
      const provider: Provider = {
        name: "mock",
        async complete() {
          return { content: "ok", toolCalls: [] };
        },
      };
      const tools = new ToolRegistry();
      const agent = new Agent({
        provider,
        model: "m",
        context: {
          agentsDir: cwd,
          cwd,
          settings: DEFAULT_SETTINGS,
          instructions: [],
          skills: [],
          mcpServers: {},
          customToolPaths: [],
        },
        tools,
        safety: new SafetyEvaluator({
          provider,
          model: "s",
          confidenceThreshold: 0.85,
          enabled: false,
        }),
      });

      const subTool = createSubagentTool({
        parent: agent,
        depth: 2,
        maxDepth: 2,
      });
      const res = await subTool.execute(
        { task: "nested" },
        { cwd, skills: [] },
      );
      assert.equal(res.isError, true);
      assert.match(res.output, /maximum subagent nesting depth/);
    } finally {
      await rm(cwd, { recursive: true, force: true });
    }
  });

  it("shortens home directory paths to ~/ in verbose subagent progress output", () => {
    const input = new PassThrough() as PassThrough & PromptInput;
    const chunks: string[] = [];
    const output = new PassThrough() as PassThrough & PromptOutput;
    output.on("data", (c) => chunks.push(c.toString("utf8")));

    const prompt = createInteractivePrompt({
      prompt: "› ",
      input,
      output,
      color: false,
    });
    const { hooks } = createTurnHooks(async () => "deny", undefined, {
      renderMarkdown: false,
      showSpinner: false,
      verbose: true,
      output: prompt,
    });

    const rawPath = join(homedir(), "project", "src", "foo.ts");
    hooks.onSubagentProgress?.({
      role: "Explorer",
      message: `read ${rawPath}`,
    });

    const rendered = chunks.join("");
    assert.ok(
      rendered.includes("↳ [Explorer] read ~/project/src/foo.ts"),
      `Expected ~/ path in subagent progress, got: ${JSON.stringify(rendered)}`,
    );
    assert.ok(!rendered.includes(rawPath));
  });
});
