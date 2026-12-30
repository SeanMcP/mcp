import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { DEFAULT_SETTINGS } from "../src/config/agents-dir.ts";
import { Agent } from "../src/core/agent.ts";
import { SafetyEvaluator } from "../src/core/safety.ts";
import {
  OpenAICompatibleProvider,
  parseOpenAISseStream,
} from "../src/providers/openrouter.ts";
import type {
  CompletionRequest,
  CompletionResponse,
  Provider,
  StreamCallbacks,
} from "../src/providers/types.ts";
import { createBuiltinTools } from "../src/tools/builtins.ts";
import { ToolRegistry } from "../src/tools/registry.ts";
import { ThinkingSpinner } from "../src/ui/spinner.ts";

function streamFromChunks(chunks: string[]): ReadableStream<Uint8Array> {
  const encoder = new TextEncoder();
  return new ReadableStream({
    start(controller) {
      for (const c of chunks) controller.enqueue(encoder.encode(c));
      controller.close();
    },
  });
}

describe("SSE stream parser & agent loop", () => {
  it("parses streamed text and tool call deltas", async () => {
    const sse = streamFromChunks([
      `data: {"choices":[{"delta":{"content":"Let me check. "}}]}\n\n`,
      `data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"call_1","function":{"name":"bash","arguments":"{\\"comm"}}]}}]}\n\n`,
      `data: {"choices":[{"delta":{"tool_calls":[{"index":0,"function":{"arguments":"and\\":\\"ls\\"}"}}]},"finish_reason":"tool_calls"}]}\n\n`,
      `data: [DONE]\n\n`,
    ]);

    let streamed = "";
    const res = await parseOpenAISseStream(sse, {
      onTextDelta: (d) => {
        streamed += d;
      },
    });

    assert.equal(streamed, "Let me check. ");
    assert.equal(res.content, "Let me check. ");
    assert.equal(res.toolCalls.length, 1);
    assert.equal(res.toolCalls[0].name, "bash");
    assert.equal(res.toolCalls[0].arguments, '{"command":"ls"}');
  });

  it("throws when the stream reports an error mid-response", async () => {
    const sse = streamFromChunks([
      `data: {"choices":[{"delta":{"content":"Partial "}}]}\n\n`,
      `data: {"error":{"code":502,"message":"Upstream provider disconnected"},"choices":[{"delta":{"content":""},"finish_reason":"error"}]}\n\n`,
    ]);

    await assert.rejects(
      parseOpenAISseStream(sse),
      /Upstream provider disconnected/,
    );
  });

  it("explains tool arguments cut off by the output token limit", async () => {
    const cwd = await mkdtemp(join(tmpdir(), "mcp-agent-test-"));
    try {
      let turn = 0;
      const provider: Provider = {
        name: "mock",
        async complete(): Promise<CompletionResponse> {
          turn++;
          if (turn === 1) {
            return {
              content: "",
              finishReason: "length",
              toolCalls: [{ id: "tc_1", name: "write", arguments: '{"path":"a.txt","content":"lo' }],
            };
          }
          return { content: "ok", toolCalls: [] };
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
        safety: new SafetyEvaluator({ provider, model: "s", confidenceThreshold: 0.85, enabled: false }),
      });

      await agent.runTurn("write it");
      const toolMsg = agent.getMessages().find((m) => m.role === "tool");
      assert.match(toolMsg?.content ?? "", /output token limit/);
    } finally {
      await rm(cwd, { recursive: true, force: true });
    }
  });

  it("waits for pending tool initialization before calling the model", async () => {
    const cwd = await mkdtemp(join(tmpdir(), "mcp-agent-test-"));
    let finishInitialization!: () => void;
    const initialization = new Promise<void>((resolve) => {
      finishInitialization = resolve;
    });
    let modelCalled = false;
    const provider: Provider = {
      name: "mock",
      async complete(req) {
        modelCalled = true;
        assert.ok(req.tools?.some((tool) => tool.name === "late-tool"));
        return { content: "ok", toolCalls: [] };
      },
    };
    const tools = new ToolRegistry();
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
      safety: new SafetyEvaluator({ provider, model: "s", confidenceThreshold: 0.85, enabled: false }),
      waitForTools: () => initialization.then(() => {
        tools.register({
          name: "late-tool",
          description: "Loaded in the background",
          parameters: { type: "object", properties: {} },
          execute: async () => ({ output: "ok", isError: false }),
        });
      }),
    });

    try {
      let turnFinished = false;
      const turn = agent.runTurn("hello").then(() => {
        turnFinished = true;
      });
      await new Promise((resolve) => setTimeout(resolve, 20));
      assert.equal(modelCalled, false);
      assert.equal(turnFinished, false);
      finishInitialization();
      await turn;
      assert.equal(modelCalled, true);
    } finally {
      finishInitialization();
      await rm(cwd, { recursive: true, force: true });
    }
  });

  it("cancels a turn waiting for tools when its signal aborts", async () => {
    const cwd = await mkdtemp(join(tmpdir(), "mcp-agent-test-"));
    const never = new Promise<void>(() => {});
    const provider: Provider = {
      name: "mock",
      async complete() {
        assert.fail("model should not be called after abort");
      },
    };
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
      tools: new ToolRegistry(),
      safety: new SafetyEvaluator({ provider, model: "s", confidenceThreshold: 0.85, enabled: false }),
      waitForTools: () => never,
    });

    try {
      const controller = new AbortController();
      const turn = agent.runTurn("hello", {}, controller.signal);
      await new Promise((resolve) => setTimeout(resolve, 10));
      controller.abort();
      await assert.rejects(turn, (err: unknown) => (err as Error).name === "AbortError");
    } finally {
      await rm(cwd, { recursive: true, force: true });
    }
  });

  it("gates risky bash commands with safety model and user approval", async () => {
    const cwd = await mkdtemp(join(tmpdir(), "mcp-agent-test-"));
    try {
      let agentTurn = 0;
      const provider: Provider = {
        name: "mock",
        async complete(
          req: CompletionRequest,
          cb?: StreamCallbacks,
        ): Promise<CompletionResponse> {
          // Safety model call
          if (req.model === "safety-model") {
            return {
              content:
                '{"risk":"risky","confidence":0.9,"reason":"Mock risky command."}',
              toolCalls: [],
            };
          }
          agentTurn++;
          if (agentTurn === 1) {
            return {
              content: "",
              toolCalls: [
                {
                  id: "tc_1",
                  name: "bash",
                  arguments: JSON.stringify({ command: "echo dangerous" }),
                },
              ],
            };
          }
          cb?.onTextDelta?.("Understood, skipped.");
          return { content: "Understood, skipped.", toolCalls: [] };
        },
      };

      const tools = new ToolRegistry();
      tools.registerAll(createBuiltinTools());

      const safety = new SafetyEvaluator({
        provider,
        model: "safety-model",
        confidenceThreshold: 0.85,
        enabled: true,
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
        safety,
      });

      let approvalAsked = false;
      let thinkingSteps: number[] = [];
      const reply = await agent.runTurn("run it", {
        onThinkingStart({ step }) {
          thinkingSteps.push(step);
        },
        async onApprovalRequest() {
          approvalAsked = true;
          return "deny";
        },
      });

      assert.deepEqual(thinkingSteps, [0, 1]);
      assert.equal(approvalAsked, true);
      assert.equal(reply, "Understood, skipped.");
      const toolMsg = agent
        .getMessages()
        .find((m) => m.role === "tool" && m.toolCallId === "tc_1");
      assert.ok(toolMsg && toolMsg.role === "tool");
      assert.match(toolMsg.content, /denied by user/i);
    } finally {
      await rm(cwd, { recursive: true, force: true });
    }
  });

  it("renders and clears ThinkingSpinner cleanly on TTY and stays silent on non-TTY", async () => {
    const ttyWrites: string[] = [];
    const spinner = new ThinkingSpinner({
      write: (text) => ttyWrites.push(text),
      isTTY: true,
      color: false,
      intervalMs: 15,
    });
    spinner.start("Thinking...");
    assert.equal(spinner.isActive(), true);
    await new Promise((r) => setTimeout(r, 35));
    spinner.stop();
    assert.equal(spinner.isActive(), false);
    assert.ok(ttyWrites.some((w) => w.includes("Thinking...")));
    assert.equal(ttyWrites[ttyWrites.length - 1], "\r\x1b[2K");

    const nonTtyWrites: string[] = [];
    const quiet = new ThinkingSpinner({
      write: (text) => nonTtyWrites.push(text),
      isTTY: false,
    });
    quiet.start("Thinking...");
    quiet.stop();
    assert.deepEqual(nonTtyWrites, []);
  });

  it("keeps ThinkingSpinner frames on one row in narrow terminals", () => {
    const writes: string[] = [];
    const spinner = new ThinkingSpinner({
      write: (text) => writes.push(text),
      isTTY: true,
      color: false,
      columns: 20,
      intervalMs: 1000,
    });

    spinner.start("bash a-very-long-command-summary-that-wraps");
    spinner.stop();

    const visibleFrame = writes[0].replace(/^\r\x1b\[2K/, "");
    assert.ok(
      visibleFrame.length < 20,
      `spinner frame wrapped at ${visibleFrame.length} columns: ${JSON.stringify(visibleFrame)}`,
    );
    assert.ok(visibleFrame.endsWith("…"));
  });

  it("formats provider JSON API errors cleanly with an actionable hint for invalid model IDs", async () => {
    const provider = new OpenAICompatibleProvider({
      name: "openrouter",
      apiKey: "test-key",
      fetchImpl: (async () =>
        new Response(
          JSON.stringify({
            error: {
              message: "google/gemini-neon is not a valid model ID",
              code: 400,
            },
            user_id: "org_123",
          }),
          { status: 400, statusText: "" },
        )) as typeof fetch,
    });

    await assert.rejects(
      () =>
        provider.complete({
          model: "google/gemini-neon",
          messages: [{ role: "user", content: "hi" }],
        }),
      (err: unknown) => {
        assert.ok(err instanceof Error);
        assert.match(err.message, /openrouter API error \(400\): google\/gemini-neon is not a valid model ID/);
        assert.match(err.message, /\/model/);
        assert.doesNotMatch(err.message, /user_id|org_123|\{"error"/);
        return true;
      },
    );
  });

  it("rolls back the user message when provider.complete fails before any assistant response", async () => {
    const cwd = await mkdtemp(join(tmpdir(), "mcp-agent-rollback-"));
    try {
      const provider: Provider = {
        name: "mock",
        async complete(): Promise<CompletionResponse> {
          throw new Error("openrouter API error (400): bad model");
        },
      };

      const agent = new Agent({
        provider,
        model: "bad/model",
        context: {
          agentsDir: cwd,
          cwd,
          settings: DEFAULT_SETTINGS,
          instructions: [],
          skills: [],
          mcpServers: {},
          customToolPaths: [],
        },
        tools: new ToolRegistry(),
        safety: new SafetyEvaluator({
          provider,
          model: "safety",
          confidenceThreshold: 0.8,
          enabled: false,
        }),
      });

      await assert.rejects(() => agent.runTurn("hello"), /bad model/);
      assert.deepEqual(agent.getConversationMessages(), []);
    } finally {
      await rm(cwd, { recursive: true, force: true });
    }
  });

  it("answers every tool call even when a tool throws", async () => {
    let calls = 0;
    const provider: Provider = {
      name: "mock",
      async complete(): Promise<CompletionResponse> {
        calls++;
        return calls === 1
          ? { content: "", toolCalls: [{ id: "c1", name: "boom", arguments: "{}" }] }
          : { content: "recovered", toolCalls: [] };
      },
    };
    const tools = new ToolRegistry();
    tools.register({
      name: "boom",
      description: "Always throws",
      parameters: { type: "object", properties: {} },
      source: "custom",
      // Not async: custom tools are untyped at runtime and may throw synchronously.
      execute() {
        throw new Error("kaboom");
      },
    });
    const agent = new Agent({
      provider,
      model: "m",
      context: {
        agentsDir: tmpdir(),
        cwd: tmpdir(),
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
        confidenceThreshold: 0.8,
        enabled: false,
      }),
    });

    assert.equal(await agent.runTurn("go"), "recovered");
    const toolReply = agent
      .getConversationMessages()
      .find((m) => m.role === "tool");
    assert.ok(toolReply);
    assert.match(toolReply.content, /kaboom/);
  });
});
