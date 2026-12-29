import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createDefaultCommandRegistry } from "../src/commands/index.ts";
import { DEFAULT_SETTINGS } from "../src/config/agents-dir.ts";
import { Agent } from "../src/core/agent.ts";
import {
  loadRoutingConfig,
  ModelRouter,
  parseRouteTier,
  saveRoutingConfig,
  type RoutingConfig,
} from "../src/core/router.ts";
import { SafetyEvaluator } from "../src/core/safety.ts";
import { SessionStore } from "../src/core/session.ts";
import type {
  CompletionRequest,
  CompletionResponse,
  ModelInfo,
  Provider,
} from "../src/providers/types.ts";
import { ToolRegistry } from "../src/tools/registry.ts";

function createFakeProvider(responses: string[]): {
  provider: Provider;
  requests: CompletionRequest[];
} {
  const requests: CompletionRequest[] = [];
  let idx = 0;
  const provider: Provider = {
    name: "fake",
    async complete(req: CompletionRequest): Promise<CompletionResponse> {
      requests.push(req);
      const content = responses[idx++] ?? '{"tier":"balanced"}';
      return { content, toolCalls: [] };
    },
  };
  return { provider, requests };
}

const SAMPLE_CONFIG: RoutingConfig = {
  enabled: true,
  provider: "google",
  routerModel: "google/flash-lite",
  tiers: {
    google: {
      fast: "google/flash-lite",
      balanced: "google/flash",
      heavy: "google/pro",
    },
  },
};

test("parseRouteTier handles JSON, fenced JSON, and fallback", () => {
  assert.deepEqual(parseRouteTier('{"tier":"fast","reason":"quick q"}'), {
    tier: "fast",
    reason: "quick q",
  });
  assert.deepEqual(
    parseRouteTier('```json\n{"tier":"heavy","reason":"race condition"}\n```'),
    { tier: "heavy", reason: "race condition" },
  );
  assert.equal(parseRouteTier("unknown garbage").tier, "balanced");
});

test("ModelRouter ratchets upward only and skips calls once at heavy", async () => {
  const { provider, requests } = createFakeProvider([
    '{"tier":"fast","reason":"simple"}',
    '{"tier":"balanced","reason":"multi-file"}',
    '{"tier":"fast","reason":"simple follow-up"}',
    '{"tier":"heavy","reason":"hard bug"}',
  ]);
  const router = new ModelRouter({
    providerClient: provider,
    routerModel: "google/flash-lite",
    config: SAMPLE_CONFIG,
  });

  const d1 = await router.route("what is git status?");
  assert.equal(d1?.tier, "fast");
  assert.equal(d1?.model, "google/flash-lite");
  assert.equal(d1?.changed, true);

  const d2 = await router.route("refactor auth across 3 files", {
    conversationLength: 2,
  });
  assert.equal(d2?.tier, "balanced");
  assert.equal(d2?.model, "google/flash");
  assert.equal(d2?.changed, true);

  // Should NOT downgrade back to fast
  const d3 = await router.route("thanks, what does flag -v do?", {
    conversationLength: 4,
  });
  assert.equal(d3?.tier, "balanced");
  assert.equal(d3?.changed, false);

  const d4 = await router.route("debug deadlock", { conversationLength: 6 });
  assert.equal(d4?.tier, "heavy");
  assert.equal(d4?.model, "google/pro");
  assert.equal(requests.length, 4);

  // Already at heavy -> skips router call completely
  const d5 = await router.route("one more thing", { conversationLength: 8 });
  assert.equal(d5?.tier, "heavy");
  assert.equal(d5?.skipped, true);
  assert.equal(d5?.changed, false);
  assert.equal(requests.length, 4);

  // fork() has fresh ratchet
  const child = router.fork();
  assert.equal(child.getCurrentTier(), null);
});

test("loadRoutingConfig and saveRoutingConfig round-trip in mcpDir", async () => {
  const dir = await mkdtemp(join(tmpdir(), "mcp-router-test-"));
  try {
    const empty = await loadRoutingConfig({ mcpDir: dir });
    assert.equal(empty.enabled, false);
    assert.deepEqual(empty.tiers, {});

    await saveRoutingConfig(SAMPLE_CONFIG, { mcpDir: dir });
    const loaded = await loadRoutingConfig({ mcpDir: dir });
    assert.deepEqual(loaded, SAMPLE_CONFIG);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("/route setup, set, and model verify selected models against provider.listModels()", async () => {
  const dir = await mkdtemp(join(tmpdir(), "mcp-route-cmd-test-"));
  const prevMcpHome = process.env.MCP_HOME;
  process.env.MCP_HOME = dir;
  try {
    const validModels: ModelInfo[] = [
      { id: "google/gemini-2.5-flash-lite" },
      { id: "google/gemini-2.5-flash" },
      { id: "google/gemini-2.5-pro" },
    ];
    const provider: Provider = {
      name: "openrouter",
      async complete(): Promise<CompletionResponse> {
        return { content: "{}", toolCalls: [] };
      },
      async listModels(): Promise<ModelInfo[]> {
        return validModels;
      },
    };
    const router = new ModelRouter({
      providerClient: provider,
      routerModel: "google/gemini-2.5-flash-lite",
      config: { enabled: false, provider: "", tiers: {} },
    });
    const agent = new Agent({
      provider,
      model: "google/gemini-2.5-flash",
      context: {
        agentsDir: dir,
        cwd: dir,
        settings: DEFAULT_SETTINGS,
        instructions: [],
        skills: [],
        mcpServers: {},
        customToolPaths: [],
      },
      tools: new ToolRegistry(),
      safety: new SafetyEvaluator({
        provider,
        model: "s",
        confidenceThreshold: 0.8,
        enabled: false,
      }),
      router,
    });
    const sessionStore = new SessionStore({ mcpDir: dir });
    let session = sessionStore.create({
      cwd: dir,
      provider: "openrouter",
      model: agent.model,
    });
    const commands = createDefaultCommandRegistry([]);
    const outputs: string[] = [];

    // Setup rejects invalid model ID and re-prompts until a valid model is chosen
    const answers = [
      "google/gemini-neon", // invalid -> should be rejected and re-prompted
      "1", // valid: google/gemini-2.5-flash
      "2", // valid: google/gemini-2.5-flash-lite
      "3", // valid: google/gemini-2.5-pro
    ];
    let answerIdx = 0;

    const ctx = {
      agent,
      sessionStore,
      getSession: () => session,
      setSession: (next: typeof session) => {
        session = next;
      },
      write: (msg: string) => outputs.push(msg),
      clearScreen: () => {},
      ask: async () => answers[answerIdx++] ?? "",
      exit: () => {},
    };

    await commands.dispatch("/route setup google", ctx);
    assert.ok(
      outputs.some((o) => /not found|not a valid model/i.test(o)),
      `Expected invalid model warning, got: ${JSON.stringify(outputs)}`,
    );
    assert.equal(router.tiers.google?.fast, "google/gemini-2.5-flash");
    assert.equal(router.tiers.google?.balanced, "google/gemini-2.5-flash-lite");
    assert.equal(router.tiers.google?.heavy, "google/gemini-2.5-pro");

    // /route set rejects unknown model
    outputs.length = 0;
    await commands.dispatch("/route set fast google/gemini-neon", ctx);
    assert.ok(outputs.some((o) => /not found|not a valid model/i.test(o)));
    assert.equal(router.tiers.google?.fast, "google/gemini-2.5-flash");

    // /route model rejects unknown model
    outputs.length = 0;
    await commands.dispatch("/route model google/gemini-neon", ctx);
    assert.ok(outputs.some((o) => /not found|not a valid model/i.test(o)));
    assert.equal(router.routerModel, "google/gemini-2.5-flash-lite");
  } finally {
    if (prevMcpHome === undefined) delete process.env.MCP_HOME;
    else process.env.MCP_HOME = prevMcpHome;
    await rm(dir, { recursive: true, force: true });
  }
});
