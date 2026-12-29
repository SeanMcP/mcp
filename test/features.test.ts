import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { createDefaultCommandRegistry } from "../src/commands/index.ts";
import { DEFAULT_SETTINGS } from "../src/config/agents-dir.ts";
import { Agent } from "../src/core/agent.ts";
import { SafetyEvaluator } from "../src/core/safety.ts";
import { SessionStore } from "../src/core/session.ts";
import {
  fetchWithRetry,
  OpenAICompatibleProvider,
  parseOpenAISseStream,
} from "../src/providers/openrouter.ts";
import type { CompletionRequest, Provider } from "../src/providers/types.ts";
import { editTool, writeTool } from "../src/tools/builtins.ts";
import { ToolRegistry } from "../src/tools/registry.ts";
import { computeUnifiedDiff, formatUnifiedDiff } from "../src/ui/diff.ts";
import { runShellEscape } from "../src/ui/terminal.ts";

function streamFromChunks(chunks: string[]): ReadableStream<Uint8Array> {
  const encoder = new TextEncoder();
  return new ReadableStream({
    start(controller) {
      for (const c of chunks) controller.enqueue(encoder.encode(c));
      controller.close();
    },
  });
}

describe("retries & reasoning support", () => {
  it("retries transient 429/503 responses and stops on 400", async () => {
    let calls = 0;
    const delays: number[] = [];
    const mockFetch: typeof fetch = async () => {
      calls++;
      if (calls === 1) {
        return new Response("rate limited", {
          status: 429,
          headers: { "retry-after": "1" },
        });
      }
      if (calls === 2) {
        return new Response("unavailable", { status: 503 });
      }
      return new Response("ok", { status: 200 });
    };

    const res = await fetchWithRetry(
      "https://example.test",
      { method: "POST" },
      {
        maxRetries: 3,
        baseDelayMs: 100,
        fetchImpl: mockFetch,
        sleepImpl: async (ms) => {
          delays.push(ms);
        },
      },
    );
    assert.equal(res.status, 200);
    assert.equal(calls, 3);
    assert.deepEqual(delays, [1000, 200]);

    let badReqCalls = 0;
    const badRes = await fetchWithRetry(
      "https://example.test",
      { method: "POST" },
      {
        maxRetries: 3,
        fetchImpl: async () => {
          badReqCalls++;
          return new Response("bad request", { status: 400 });
        },
        sleepImpl: async () => {},
      },
    );
    assert.equal(badRes.status, 400);
    assert.equal(badReqCalls, 1);
  });

  it("streams reasoning deltas and cost usage, and sends reasoningEffort", async () => {
    const sse = streamFromChunks([
      `data: {"choices":[{"delta":{"reasoning":"Step 1. "}}]}\n\n`,
      `data: {"choices":[{"delta":{"reasoning_content":"Step 2."}}]}\n\n`,
      `data: {"choices":[{"delta":{"content":"Answer."},"finish_reason":"stop"}]}\n\n`,
      `data: {"choices":[],"usage":{"prompt_tokens":100,"completion_tokens":25,"total_tokens":125,"cost":0.0012}}\n\n`,
      `data: [DONE]\n\n`,
    ]);

    let reasoningOut = "";
    let textOut = "";
    const parsed = await parseOpenAISseStream(sse, {
      onReasoningDelta: (d) => {
        reasoningOut += d;
      },
      onTextDelta: (d) => {
        textOut += d;
      },
    });
    assert.equal(reasoningOut, "Step 1. Step 2.");
    assert.equal(textOut, "Answer.");
    assert.equal(parsed.reasoning, "Step 1. Step 2.");
    assert.equal(parsed.usage?.cost, 0.0012);

    const bodies: Record<string, unknown>[] = [];
    const provider = new OpenAICompatibleProvider({
      apiKey: "test-key",
      baseUrl: "https://example.test/v1",
      fetchImpl: async (_url, init) => {
        bodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
        return new Response(
          JSON.stringify({
            choices: [{ message: { content: "hi" }, finish_reason: "stop" }],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      },
    });

    await provider.complete({
      model: "m",
      messages: [{ role: "user", content: "hi" }],
      reasoningEffort: "high",
    });
    await provider.complete({
      model: "m",
      messages: [{ role: "user", content: "hi" }],
      reasoningEffort: "off",
    });

    assert.deepEqual(bodies[0].reasoning, { effort: "high" });
    assert.deepEqual(bodies[1].reasoning, { effort: "none", exclude: true });
  });
});

describe("inline diffs for edit & write", () => {
  it("computes unified diffs for new and edited files", async () => {
    const newDiff = computeUnifiedDiff(null, "a\nb\n");
    assert.match(newDiff, /^@@ -0,0 \+1,2 @@\n\+a\n\+b$/);

    const modDiff = computeUnifiedDiff("a\nb\nc\n", "a\nB\nc\n");
    assert.match(modDiff, /-b\n\+B/);
    assert.ok(formatUnifiedDiff(modDiff, { color: false }).includes("    +B"));

    const cwd = await mkdtemp(join(tmpdir(), "mcp-diff-test-"));
    try {
      const writeRes = await writeTool.execute(
        { path: "demo.txt", content: "one\ntwo\nthree\n" },
        { cwd, skills: [] },
      );
      assert.ok(writeRes.diff);
      assert.match(writeRes.diff, /\+two/);

      const editRes = await editTool.execute(
        { path: "demo.txt", target: "two", replacement: "TWO" },
        { cwd, skills: [] },
      );
      assert.ok(editRes.diff);
      assert.match(editRes.diff, /-two\n\+TWO/);
    } finally {
      await rm(cwd, { recursive: true, force: true });
    }
  });
});

describe("compaction, usage tracking, /thinking, and !cmd escape", () => {
  it("tracks usage, compacts history, and handles /compact, /usage, /thinking", async () => {
    const dir = await mkdtemp(join(tmpdir(), "mcp-compact-test-"));
    try {
      const seenRequests: CompletionRequest[] = [];
      const provider: Provider = {
        name: "mock",
        async complete(req) {
          seenRequests.push(req);
          if (req.messages[0]?.content.includes("Summarize this coding session")) {
            return {
              content: "Goal: ship feature X. Edited src/app.ts.",
              toolCalls: [],
              usage: { promptTokens: 200, completionTokens: 30, totalTokens: 230, cost: 0.0005 },
            };
          }
          return {
            content: "Here is a detailed reply.",
            toolCalls: [],
            usage: { promptTokens: 500, completionTokens: 120, totalTokens: 620, cost: 0.002 },
          };
        },
      };

      const agent = new Agent({
        provider,
        model: "main-model",
        context: {
          agentsDir: dir,
          cwd: dir,
          settings: { ...DEFAULT_SETTINGS },
          instructions: [],
          skills: [],
          mcpServers: {},
          customToolPaths: [],
        },
        tools: new ToolRegistry(),
        safety: new SafetyEvaluator({
          provider,
          model: "safety",
          confidenceThreshold: 0.85,
          enabled: false,
        }),
      });

      const sessionStore = new SessionStore({ mcpDir: dir });
      let session = sessionStore.create({ cwd: dir, provider: "mock", model: "main-model" });
      const commands = createDefaultCommandRegistry();
      const output: string[] = [];
      const askAnswers = ["n", "y"];
      const askPrompts: string[] = [];
      const ctx = {
        agent,
        sessionStore,
        getSession: () => session,
        setSession: (s: typeof session) => {
          session = s;
        },
        write: (line: string) => output.push(line),
        ask: async (question: string) => {
          askPrompts.push(question);
          return askAnswers.shift() ?? "";
        },
        exit: () => {},
      };

      await writeFile(
        join(dir, "settings.json"),
        JSON.stringify({ defaultModel: "custom/model" }),
        "utf8",
      );

      // Decline making xhigh default -> applies to session only
      await commands.dispatch("/thinking xhigh", ctx);
      assert.equal(agent.reasoningEffort, "xhigh");
      assert.equal(askPrompts.length, 1);
      const afterDecline = JSON.parse(
        await readFile(join(dir, "settings.json"), "utf8"),
      ) as Record<string, unknown>;
      assert.equal(afterDecline.defaultThinking, undefined);

      // Accept making high default -> applies to session AND persists to settings.json
      await commands.dispatch("/thinking high", ctx);
      assert.equal(agent.reasoningEffort, "high");
      assert.equal(DEFAULT_SETTINGS.defaultThinking, "low");
      const afterAccept = JSON.parse(
        await readFile(join(dir, "settings.json"), "utf8"),
      ) as Record<string, unknown>;
      assert.equal(afterAccept.defaultThinking, "high");
      assert.equal(afterAccept.defaultModel, "custom/model");

      await agent.runTurn("Turn 1");
      await agent.runTurn("Turn 2");
      assert.equal(seenRequests[0].reasoningEffort, "high");
      assert.equal(agent.getConversationMessages().length, 4);

      await commands.dispatch("/usage", ctx);
      const usageOut = output[output.length - 1];
      assert.match(usageOut, /prompt tokens:\s+1,000/);
      assert.match(usageOut, /\$0\.0040/);

      await commands.dispatch("/compact focus on tests", ctx);
      assert.equal(agent.getConversationMessages().length, 2);
      assert.match(
        agent.getConversationMessages()[0].content,
        /Compacted conversation summary/,
      );
      assert.match(
        agent.getConversationMessages()[0].content,
        /Goal: ship feature X/,
      );

      await commands.dispatch("/thinking default", ctx);
      assert.equal(agent.reasoningEffort, undefined);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("executes !cmd shell escapes directly and returns exit code", async () => {
    const ok = await runShellEscape("true", process.cwd());
    assert.equal(ok, 0);
    const fail = await runShellEscape("exit 7", process.cwd());
    assert.equal(fail, 7);
  });

  it("/model switches session model and prompts whether to update defaultModel", async () => {
    const dir = await mkdtemp(join(tmpdir(), "mcp-model-cmd-test-"));
    try {
      const agentsDir = join(dir, ".agents");
      const provider: Provider = {
        name: "openrouter",
        async complete() {
          return { content: "ok", toolCalls: [] };
        },
      };
      const settings = { ...DEFAULT_SETTINGS };
      const agent = new Agent({
        provider,
        model: settings.defaultModel,
        context: {
          agentsDir,
          cwd: dir,
          settings,
          instructions: [],
          skills: [],
          mcpServers: {},
          customToolPaths: [],
        },
        tools: new ToolRegistry(),
        safety: new SafetyEvaluator({
          provider,
          model: "safety",
          confidenceThreshold: 0.85,
          enabled: false,
        }),
      });
      const sessionStore = new SessionStore({ mcpDir: dir });
      let session = sessionStore.create({
        cwd: dir,
        provider: "openrouter",
        model: settings.defaultModel,
      });
      const commands = createDefaultCommandRegistry();
      const output: string[] = [];
      const questions: string[] = [];
      const answers: string[] = [];

      const ctx = {
        agent,
        sessionStore,
        getSession: () => session,
        setSession: (s: typeof session) => {
          session = s;
        },
        write: (line: string) => output.push(line),
        ask: async (q: string) => {
          questions.push(q);
          return answers.shift() ?? "";
        },
        exit: () => {},
      };

      // 1. `/model <id>` with "n" keeps defaultModel untouched
      answers.push("n");
      await commands.dispatch("/model anthropic/claude-sonnet-4", ctx);
      assert.equal(agent.model, "anthropic/claude-sonnet-4");
      assert.equal(session.model, "anthropic/claude-sonnet-4");
      assert.equal(agent.context.settings.defaultModel, DEFAULT_SETTINGS.defaultModel);
      assert.match(questions[0], /Update default model for mcp/);

      // 2. `/model` with no args prompts for model ID, then prompts to update default ("y")
      await writeFile(
        join(dir, "existing-check.txt"),
        "ok",
      );
      questions.length = 0;
      answers.push("openai/gpt-5", "y");
      await commands.dispatch("/model", ctx);
      assert.equal(agent.model, "openai/gpt-5");
      assert.equal(session.model, "openai/gpt-5");
      assert.equal(agent.context.settings.defaultModel, "openai/gpt-5");
      assert.equal(questions.length, 2);
      assert.match(questions[0], /Enter new model ID/);
      assert.match(questions[1], /Update default model for mcp/);

      const savedSettings = JSON.parse(
        await readFile(join(agentsDir, "settings.json"), "utf8"),
      ) as { defaultModel?: string };
      assert.equal(savedSettings.defaultModel, "openai/gpt-5");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("/model providers and /model browse manage preferredModelProviders and select models", async () => {
    const dir = await mkdtemp(join(tmpdir(), "mcp-model-browse-test-"));
    try {
      const agentsDir = join(dir, ".agents");
      const provider: Provider = {
        name: "openrouter",
        async complete() {
          return { content: "ok", toolCalls: [] };
        },
        async listModels() {
          return [
            { id: "anthropic/claude-sonnet-4", contextLength: 200_000, created: 200 },
            { id: "anthropic/claude-haiku-3.5", contextLength: 200_000, created: 100 },
            { id: "openai/gpt-5", contextLength: 128_000, created: 300 },
            { id: "google/gemini-2.5-pro", contextLength: 1_000_000, created: 250 },
          ];
        },
      };
      const settings = { ...DEFAULT_SETTINGS, preferredModelProviders: [] };
      const agent = new Agent({
        provider,
        model: settings.defaultModel,
        context: {
          agentsDir,
          cwd: dir,
          settings,
          instructions: [],
          skills: [],
          mcpServers: {},
          customToolPaths: [],
        },
        tools: new ToolRegistry(),
        safety: new SafetyEvaluator({
          provider,
          model: "safety",
          confidenceThreshold: 0.85,
          enabled: false,
        }),
      });
      const sessionStore = new SessionStore({ mcpDir: dir });
      let session = sessionStore.create({
        cwd: dir,
        provider: "openrouter",
        model: settings.defaultModel,
      });
      const commands = createDefaultCommandRegistry();
      const output: string[] = [];
      const questions: string[] = [];
      const answers: string[] = [];

      const ctx = {
        agent,
        sessionStore,
        getSession: () => session,
        setSession: (s: typeof session) => {
          session = s;
        },
        write: (line: string) => output.push(line),
        ask: async (q: string) => {
          questions.push(q);
          return answers.shift() ?? "";
        },
        exit: () => {},
      };

      // Add preferred providers and verify persistence
      await commands.dispatch("/model providers add Anthropic openai", ctx);
      assert.deepEqual(agent.context.settings.preferredModelProviders, [
        "anthropic",
        "openai",
      ]);
      const saved = JSON.parse(
        await readFile(join(agentsDir, "settings.json"), "utf8"),
      ) as { preferredModelProviders?: string[] };
      assert.deepEqual(saved.preferredModelProviders, ["anthropic", "openai"]);

      // Browse with preferred provider picker -> pick #1 (anthropic) -> pick #1 (claude-sonnet-4) -> decline default
      answers.push("1", "1", "n");
      await commands.dispatch("/model browse", ctx);
      assert.match(questions[0], /Preferred model providers:/);
      assert.match(questions[1], /anthropic\/claude-sonnet-4 \(200k ctx\)/);
      assert.doesNotMatch(questions[1], /openai\/gpt-5/);
      assert.equal(agent.model, "anthropic/claude-sonnet-4");

      // Direct provider + filter browse: /model browse google pro
      questions.length = 0;
      answers.push("1", "n");
      await commands.dispatch("/model browse google pro", ctx);
      assert.match(questions[0], /google\/gemini-2\.5-pro \(1M ctx\)/);
      assert.equal(agent.model, "google/gemini-2.5-pro");

      // Remove a preferred provider
      await commands.dispatch("/model providers remove openai", ctx);
      assert.deepEqual(agent.context.settings.preferredModelProviders, ["anthropic"]);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
