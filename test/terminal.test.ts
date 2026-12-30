import assert from "node:assert/strict";
import { describe, it, mock } from "node:test";
import { PassThrough } from "node:stream";
import { DEFAULT_SETTINGS } from "../src/config/agents-dir.ts";
import { Agent, type AgentHooks } from "../src/core/agent.ts";
import { ProfileManager } from "../src/core/profiles.ts";
import { SafetyEvaluator } from "../src/core/safety.ts";
import type { SessionData } from "../src/core/session.ts";
import { ToolRegistry } from "../src/tools/registry.ts";
import type { Provider } from "../src/providers/types.ts";
import { stripAnsi } from "../src/ui/ansi.ts";
import { createInteractivePrompt, type PromptInput, type PromptOutput } from "../src/ui/input.ts";
import { createTurnHooks, printBanner } from "../src/ui/terminal.ts";

function renderHooks(
  run: (
    hooks: AgentHooks,
    finish: () => void,
    reset: () => void,
  ) => void | Promise<void>,
  options: { verbose?: boolean; showSpinner?: boolean } = {},
): Promise<string> {
  const input = new PassThrough() as PassThrough & PromptInput;
  const output = new PassThrough() as PassThrough & PromptOutput;
  const chunks: string[] = [];
  output.on("data", (chunk) => chunks.push(chunk.toString("utf8")));
  const prompt = createInteractivePrompt({
    prompt: "> ",
    input,
    output,
    color: false,
  });
  const { hooks, finishStreamLine, resetStream } = createTurnHooks(
    async () => "deny",
    undefined,
    {
      renderMarkdown: false,
      showSpinner: options.showSpinner ?? false,
      verbose: options.verbose,
      output: prompt,
    },
  );

  return Promise.resolve(run(hooks, finishStreamLine, resetStream)).then(() => {
    prompt.stop();
    input.destroy();
    output.destroy();
    return stripAnsi(chunks.join(""));
  });
}

describe("start screen", () => {
  it("prints only the session details", () => {
    const provider: Provider = {
      name: "openrouter",
      complete: async () => ({ content: "", toolCalls: [] }),
    };
    const profiles = new ProfileManager({
      providerClient: provider,
      routerModel: "router/model",
      config: {
        defaultProfile: "default",
        profiles: {
          default: { default: { model: "profile/model", thinking: "high" } },
        },
      },
    });
    const agent = new Agent({
      provider,
      model: "openai/model",
      context: {
        agentsDir: "/tmp/agents",
        cwd: "/tmp/project",
        settings: { ...DEFAULT_SETTINGS },
        instructions: [],
        skills: [],
        mcpServers: {},
        customToolPaths: [],
      },
      tools: new ToolRegistry(),
      safety: new SafetyEvaluator({
        provider,
        model: "safety/model",
        confidenceThreshold: 0.85,
        enabled: true,
      }),
      profiles,
      reasoningEffort: "medium",
    });
    const session: SessionData = {
      id: "session-123",
      title: "Old conversation",
      cwd: "/tmp/project",
      provider: "openrouter",
      model: "openai/model",
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
      messages: [{ role: "user", content: "Do not print this" }],
    };
    const output: string[] = [];
    const log = mock.method(console, "log", (line: string) => output.push(line));

    try {
      printBanner(agent, session, true);
      assert.deepEqual(output.map(stripAnsi), [
        "mcp",
        "session-123",
        "/tmp/project · default · model (high)",
      ]);

      profiles.clearActiveProfile();
      output.length = 0;
      printBanner(agent, session, true);
      assert.deepEqual(output.map(stripAnsi), [
        "mcp",
        "session-123",
        "/tmp/project · model (medium)",
      ]);
    } finally {
      log.mock.restore();
    }
  });
});

describe("compact terminal tool output", () => {
  it("groups routine successful reads instead of printing each call", async () => {
    const rendered = await renderHooks((hooks, finish) => {
      hooks.onToolStart?.({ name: "read", summary: "src/a.ts", args: {} });
      hooks.onToolEnd?.({
        name: "read",
        summary: "src/a.ts",
        result: { output: "File: src/a.ts\nconst a = 1;" },
      });
      hooks.onToolStart?.({ name: "grep", summary: "version", args: {} });
      hooks.onToolEnd?.({
        name: "grep",
        summary: "version",
        result: { output: "src/version.ts:1:VERSION" },
      });
      hooks.onTextDelta?.("Done.");
      finish();
    });

    assert.match(rendered, /✓ 2 calls · read 1 · grep 1/);
    assert.doesNotMatch(rendered, /const a = 1|src\/version\.ts:1/);
    assert.match(rendered, /Done\./);
    assert.ok(rendered.indexOf("✓ 2 calls") < rendered.indexOf("Done."));
  });

  it("keeps shell output, errors, and diffs visible", async () => {
    const rendered = await renderHooks((hooks, finish) => {
      hooks.onToolEnd?.({
        name: "bash",
        summary: "pnpm test",
        result: { output: "tests passed" },
      });
      hooks.onToolEnd?.({
        name: "read",
        summary: "missing.ts",
        result: { output: "Error reading missing.ts", isError: true },
      });
      hooks.onToolEnd?.({
        name: "edit",
        summary: "src/a.ts",
        result: {
          output: "Updated src/a.ts",
          diff: "diff --git a/src/a.ts b/src/a.ts\n--- a/src/a.ts\n+++ b/src/a.ts\n@@ -1 +1 @@\n-old\n+new",
        },
      });
      finish();
    });

    assert.match(rendered, /✓ bash pnpm test — tests passed/);
    assert.match(rendered, /✗ read missing\.ts — Error reading missing\.ts/);
    assert.match(rendered, /\+new/);
  });

  it("updates subagent progress without committing each child tool call", async () => {
    const rendered = await renderHooks((hooks, finish) => {
      hooks.onToolStart?.({
        name: "subagent",
        summary: "[Explorer · readonly] inspect code",
        args: {},
      });
      hooks.onSubagentProgress?.({ role: "Explorer", message: "read src/a.ts" });
      hooks.onSubagentProgress?.({ role: "Explorer", message: "grep version" });
      hooks.onToolEnd?.({
        name: "subagent",
        summary: "[Explorer · readonly] inspect code",
        result: { output: "[Explorer · 2 tool calls, 100 tokens]\nFound the answer." },
      });
      finish();
    });

    assert.doesNotMatch(rendered, /↳|read src\/a\.ts|grep version/);
    assert.match(rendered, /✓ subagent \[Explorer · readonly\] inspect code — Explorer · 2 tool calls, 100 tokens/);
    assert.match(rendered, /Found the answer\./);
  });

  it("uses each completion summary when routine tools finish in parallel", async () => {
    const rendered = await renderHooks((hooks, finish) => {
      hooks.onToolStart?.({ name: "read", summary: "first.ts", args: {} });
      hooks.onToolStart?.({ name: "read", summary: "second.ts", args: {} });
      hooks.onToolEnd?.({
        name: "read",
        summary: "second.ts",
        result: { output: "second" },
      });
      hooks.onToolEnd?.({
        name: "bash",
        summary: "pnpm typecheck",
        result: { output: "ok" },
      });
      finish();
    });

    assert.match(rendered, /✓ 1 call · read 1/);
    assert.match(rendered, /bash pnpm typecheck/);
    assert.doesNotMatch(rendered, /read first\.ts|read second\.ts/);
  });

  it("flushes earlier routine calls before a later command starts", async () => {
    const rendered = await renderHooks((hooks, finish) => {
      hooks.onToolEnd?.({
        name: "read",
        summary: "src/a.ts",
        result: { output: "contents" },
      });
      hooks.onToolStart?.({ name: "bash", summary: "pnpm test", args: {} });
      hooks.onToolEnd?.({
        name: "bash",
        summary: "pnpm test",
        result: { output: "passed" },
      });
      finish();
    });

    assert.ok(rendered.indexOf("✓ 1 call · read 1") < rendered.indexOf("▶ bash"));
  });

  it("flushes pending routine calls when resetting an interrupted turn", async () => {
    const rendered = await renderHooks((hooks, _finish, reset) => {
      hooks.onToolEnd?.({
        name: "read",
        summary: "src/a.ts",
        result: { output: "contents" },
      });
      reset();
    });

    assert.match(rendered, /✓ 1 call · read 1/);
  });

  it("prints detailed calls and child responses in verbose mode", async () => {
    const rendered = await renderHooks((hooks, finish) => {
      hooks.onToolStart?.({ name: "read", summary: "src/a.ts", args: {} });
      hooks.onSubagentProgress?.({ role: "Explorer", message: "read src/a.ts" });
      hooks.onToolEnd?.({
        name: "subagent",
        summary: "[Explorer · readonly] inspect code",
        result: { output: "[Explorer · 1 tool call]\nFound the answer." },
      });
      finish();
    }, { verbose: true });

    assert.match(rendered, /▶ read src\/a\.ts/);
    assert.match(rendered, /↳ \[Explorer\] read src\/a\.ts/);
    assert.match(rendered, /Found the answer\./);
  });
});
