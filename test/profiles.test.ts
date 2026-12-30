import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createDefaultCommandRegistry } from "../src/commands/index.ts";
import { DEFAULT_SETTINGS } from "../src/config/agents-dir.ts";
import { Agent } from "../src/core/agent.ts";
import {
  buildRouterSystemPrompt,
  loadProfilesConfig,
  parseProfilesConfig,
  parseProfileTier,
  ProfileManager,
  saveProfilesConfig,
  type ProfilesConfig,
} from "../src/core/profiles.ts";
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
      const content = responses[idx++] ?? '{"tier":"default"}';
      return { content, toolCalls: [] };
    },
  };
  return { provider, requests };
}

const SAMPLE_CONFIG: ProfilesConfig = {
  defaultProfile: "hybrid",
  routerModel: "google/flash-lite",
  profiles: {
    default: {
      default: { model: "google/neon" },
    },
    hybrid: {
      fast: { model: "mistralai/mistral-5-flash", thinking: "low" },
      default: { model: "mistralai/mistral-large-4-0" },
      best: { model: "google/pro", thinking: "high" },
    },
    twoFastDefault: {
      fast: { model: "mistralai/mistral-5-flash" },
      default: { model: "mistralai/mistral-large-4-0" },
    },
    twoDefaultBest: {
      default: { model: "mistralai/mistral-large-4-0" },
      best: { model: "google/pro" },
    },
    duplicate: {
      fast: { model: "google/neon" },
      default: { model: "google/neon" },
    },
  },
};

test("parseProfileTier respects allowedTiers and falls back to default", () => {
  assert.deepEqual(
    parseProfileTier('{"tier":"fast","reason":"quick q"}', ["fast", "default", "best"]),
    { tier: "fast", reason: "quick q" },
  );
  assert.deepEqual(
    parseProfileTier('```json\n{"tier":"best","reason":"race condition"}\n```', [
      "default",
      "best",
    ]),
    { tier: "best", reason: "race condition" },
  );
  // Unconfigured tier falls back to default
  assert.equal(
    parseProfileTier('{"tier":"best"}', ["fast", "default"]).tier,
    "default",
  );
  assert.equal(
    parseProfileTier('{"tier":"fast"}', ["default", "best"]).tier,
    "default",
  );
  assert.equal(parseProfileTier("unknown garbage", ["fast", "default", "best"]).tier, "default");
});

test("ProfileManager skips classifier for default-only and duplicate-model profiles", async () => {
  const { provider, requests } = createFakeProvider(['{"tier":"best"}']);
  const manager = new ProfileManager({
    providerClient: provider,
    routerModel: "google/flash-lite",
    config: SAMPLE_CONFIG,
    activeProfile: "default",
  });

  const d1 = await manager.route("hello");
  assert.equal(d1?.tier, "default");
  assert.equal(d1?.model, "google/neon");
  assert.equal(d1?.skipped, true);
  assert.equal(requests.length, 0);

  manager.selectProfile("duplicate");
  const d2 = await manager.route("hello again");
  assert.equal(d2?.tier, "default");
  assert.equal(d2?.model, "google/neon");
  assert.equal(d2?.skipped, true);
  assert.equal(requests.length, 0);
});

test("ProfileManager routes same-model tiers with different thinking settings", async () => {
  const { provider, requests } = createFakeProvider([
    '{"tier":"fast"}',
    '{"tier":"best"}',
  ]);
  const manager = new ProfileManager({
    providerClient: provider,
    routerModel: "google/flash-lite",
    config: {
      defaultProfile: "thinking-only",
      profiles: {
        "thinking-only": {
          fast: { model: "google/neon", thinking: "low" },
          default: { model: "google/neon" },
          best: { model: "google/neon", thinking: "high" },
        },
      },
    },
  });

  const fast = await manager.route("simple question");
  assert.equal(fast?.tier, "fast");
  assert.equal(fast?.thinking, "low");

  const best = await manager.route("hard problem");
  assert.equal(best?.tier, "best");
  assert.equal(best?.thinking, "high");
  assert.equal(requests.length, 2);

  const ratcheted = await manager.route("follow-up");
  assert.equal(ratcheted?.tier, "best");
  assert.equal(ratcheted?.thinking, "high");
  assert.equal(ratcheted?.skipped, true);
  assert.equal(requests.length, 2);
});

test("effective thinking shows the default tier before the first routed turn", () => {
  const { provider } = createFakeProvider([]);
  const profiles = new ProfileManager({
    providerClient: provider,
    routerModel: "google/flash-lite",
    config: {
      defaultProfile: "mistral",
      profiles: {
        mistral: {
          fast: { model: "mistralai/mistral-5-nano" },
          default: {
            model: "mistralai/mistral-5-flash",
            thinking: "medium",
          },
          best: { model: "mistralai/mistral-large-4-0" },
        },
      },
    },
  });

  assert.equal(profiles.getCurrentTier(), null);
  const agent = new Agent({
    provider,
    model: "mistralai/mistral-5-flash",
    context: {
      agentsDir: "/tmp/mcp-profile-thinking-display",
      cwd: "/tmp/mcp-profile-thinking-display",
      settings: { ...DEFAULT_SETTINGS },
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
    profiles,
    reasoningEffort: "low",
  });

  assert.equal(agent.getEffectiveReasoningEffort(), "medium");

  profiles.reload(profiles.toConfig());
  assert.equal(profiles.getCurrentTier(), null);
  assert.equal(agent.getEffectiveReasoningEffort(), "medium");
});

test("ProfileManager handles 2-tier profiles with dynamic prompt and ratchet ceiling", async () => {
  const { provider, requests } = createFakeProvider([
    '{"tier":"fast","reason":"simple"}',
    '{"tier":"default","reason":"feature"}',
  ]);
  const manager = new ProfileManager({
    providerClient: provider,
    routerModel: "google/flash-lite",
    config: SAMPLE_CONFIG,
    activeProfile: "twoFastDefault",
  });

  const d1 = await manager.route("what is git status?");
  assert.equal(d1?.tier, "fast");
  assert.equal(d1?.model, "mistralai/mistral-5-flash");
  const sysPrompt = requests[0].messages[0].content;
  assert.ok(sysPrompt.includes('"fast"'));
  assert.ok(sysPrompt.includes('"default"'));
  assert.ok(!sysPrompt.includes('"best"'));

  const d2 = await manager.route("implement feature");
  assert.equal(d2?.tier, "default");
  assert.equal(d2?.model, "mistralai/mistral-large-4-0");

  // Already at highest configured tier ("default") -> skips classifier
  const d3 = await manager.route("another task");
  assert.equal(d3?.tier, "default");
  assert.equal(d3?.skipped, true);
  assert.equal(requests.length, 2);

  // Also test default+best 2-tier profile
  const promptDefaultBest = buildRouterSystemPrompt(["default", "best"]);
  assert.ok(!promptDefaultBest.includes('"fast"'));
  assert.ok(promptDefaultBest.includes('"default"|"best"'));
});

test("ProfileManager ratchets upward on 3-tier profile, skips at best, and handles reload defensively", async () => {
  const { provider, requests } = createFakeProvider([
    '{"tier":"fast","reason":"simple"}',
    '{"tier":"default","reason":"multi-file"}',
    '{"tier":"fast","reason":"simple follow-up"}',
    '{"tier":"best","reason":"hard bug"}',
  ]);
  const manager = new ProfileManager({
    providerClient: provider,
    routerModel: "google/flash-lite",
    config: SAMPLE_CONFIG,
    activeProfile: "hybrid",
  });

  const d1 = await manager.route("what is git status?");
  assert.equal(d1?.tier, "fast");
  assert.equal(d1?.model, "mistralai/mistral-5-flash");
  assert.equal(d1?.changed, true);

  const d2 = await manager.route("refactor auth across 3 files", {
    conversationLength: 2,
  });
  assert.equal(d2?.tier, "default");
  assert.equal(d2?.model, "mistralai/mistral-large-4-0");
  assert.equal(d2?.changed, true);

  // Should NOT downgrade back to fast
  const d3 = await manager.route("thanks, what does flag -v do?", {
    conversationLength: 4,
  });
  assert.equal(d3?.tier, "default");
  assert.equal(d3?.changed, false);

  const d4 = await manager.route("debug deadlock", { conversationLength: 6 });
  assert.equal(d4?.tier, "best");
  assert.equal(d4?.model, "google/pro");
  assert.equal(requests.length, 4);

  // Already at best -> skips router call completely
  const d5 = await manager.route("one more thing", { conversationLength: 8 });
  assert.equal(d5?.tier, "best");
  assert.equal(d5?.skipped, true);
  assert.equal(d5?.changed, false);
  assert.equal(requests.length, 4);

  // fork() has fresh ratchet
  const child = manager.fork();
  assert.equal(child.getCurrentTier(), null);

  // reload() resets ratchet and handles removed tiers cleanly
  manager.reload({
    defaultProfile: "hybrid",
    profiles: {
      hybrid: { default: { model: "google/neon" } },
    },
  });
  assert.equal(manager.getCurrentTier(), null);
  const d6 = await manager.route("after reload");
  assert.equal(d6?.model, "google/neon");
  assert.equal(d6?.skipped, true);
});

test("runTurn applies the routed tier's thinking with the session setting as fallback", async () => {
  const dir = await mkdtemp(join(tmpdir(), "mcp-profile-thinking-test-"));
  try {
    const requests: CompletionRequest[] = [];
    const tiers = ["fast", "default", "best"];
    const provider: Provider = {
      name: "fake",
      async complete(req: CompletionRequest): Promise<CompletionResponse> {
        requests.push(req);
        if (req.model === "google/flash-lite") {
          return { content: `{"tier":"${tiers.shift()}"}`, toolCalls: [] };
        }
        return { content: "done", toolCalls: [] };
      },
    };
    const profiles = new ProfileManager({
      providerClient: provider,
      routerModel: "google/flash-lite",
      config: SAMPLE_CONFIG,
      activeProfile: "hybrid",
    });
    const agent = new Agent({
      provider,
      model: "mistralai/mistral-large-4-0",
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
        model: "s",
        confidenceThreshold: 0.8,
        enabled: false,
      }),
      profiles,
      reasoningEffort: "medium",
    });

    await agent.runTurn("simple question");
    await agent.runTurn("standard task");
    await agent.runTurn("hard problem");
    await agent.runTurn("another hard problem");

    const completionRequests = requests.filter(
      (request) => request.model !== "google/flash-lite",
    );
    assert.deepEqual(
      completionRequests.map((request) => request.reasoningEffort),
      ["low", "medium", "high", "high"],
    );
    assert.equal(agent.reasoningEffort, "medium");
    assert.equal(agent.getEffectiveReasoningEffort(), "high");

    const sessionStore = new SessionStore({ mcpDir: dir });
    const session = sessionStore.create({
      cwd: dir,
      provider: "fake",
      model: agent.model,
      profile: "hybrid",
    });
    const output: string[] = [];
    await createDefaultCommandRegistry([]).dispatch("/thinking", {
      agent,
      sessionStore,
      getSession: () => session,
      setSession: () => {},
      write: (line) => output.push(line),
      exit: () => {},
    });
    assert.match(output[0], /Reasoning effort: high \(profile best; session fallback: medium\)/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("loadProfilesConfig seeds default profile, round-trips thinking, and parseProfilesConfig validates strictly", async () => {
  const dir = await mkdtemp(join(tmpdir(), "mcp-profiles-test-"));
  try {
    const initial = await loadProfilesConfig({
      mcpDir: dir,
      fallbackModel: "google/neon",
      routerModel: "google/flash-lite",
    });
    assert.equal(initial.existed, false);
    assert.equal(initial.config.defaultProfile, "default");
    assert.deepEqual(initial.config.profiles.default, {
      default: { model: "google/neon" },
    });

    const configToSave: ProfilesConfig = {
      defaultProfile: "hybrid",
      routerModel: "google/flash-lite",
      profiles: {
        default: { default: { model: "google/neon" } },
        hybrid: {
          fast: { model: "mistralai/mistral-5-flash", thinking: "low" },
          default: { model: "mistralai/mistral-large-4-0" },
          best: { model: "google/pro", thinking: "high" },
          instructions: "Plan before editing and verify every change.",
        },
      },
    };
    await saveProfilesConfig(configToSave, { mcpDir: dir });
    const loaded = await loadProfilesConfig({
      mcpDir: dir,
      fallbackModel: "google/neon",
    });
    assert.equal(loaded.existed, true);
    assert.deepEqual(loaded.config, configToSave);

    assert.throws(() => parseProfilesConfig("{ bad json"), /Invalid JSON/);
    assert.throws(
      () => parseProfilesConfig(JSON.stringify({ profiles: { broken: { fast: { model: "a" } } } })),
      /missing a valid "default"/,
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("profile instructions refresh the system prompt on switches, edits, and model overrides", async () => {
  const dir = await mkdtemp(join(tmpdir(), "mcp-profile-instructions-test-"));
  const prevMcpHome = process.env.MCP_HOME;
  process.env.MCP_HOME = dir;
  try {
    const { provider } = createFakeProvider([]);
    const initial: ProfilesConfig = {
      defaultProfile: "planning",
      profiles: {
        planning: {
          default: { model: "model/planning" },
          instructions: "Create a plan before making changes.",
        },
        triage: {
          default: { model: "model/triage" },
          instructions: "Classify the request and suggest next actions.",
        },
      },
    };
    await saveProfilesConfig(initial, { mcpDir: dir });
    const profiles = new ProfileManager({
      providerClient: provider,
      routerModel: "model/router",
      config: initial,
    });
    const agent = new Agent({
      provider,
      model: "model/planning",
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
        model: "model/router",
        confidenceThreshold: 0.8,
        enabled: false,
      }),
      profiles,
    });
    const session = new SessionStore({ mcpDir: dir }).create({
      cwd: dir,
      provider: "fake",
      model: agent.model,
      profile: "planning",
    });
    const ctx = {
      agent,
      sessionStore: new SessionStore({ mcpDir: dir }),
      getSession: () => session,
      setSession: () => {},
      write: () => {},
      exit: () => {},
    };
    const commands = createDefaultCommandRegistry([]);
    const systemPrompt = () => agent.getMessages()[0].content;

    assert.match(systemPrompt(), /## Profile Instructions\n\nCreate a plan before making changes\./);
    assert.equal(agent.getConversationMessages().length, 0);

    await commands.dispatch("/profile triage", ctx);
    assert.match(systemPrompt(), /Classify the request and suggest next actions\./);
    assert.doesNotMatch(systemPrompt(), /Create a plan before making changes\./);

    await saveProfilesConfig({
      ...initial,
      profiles: {
        ...initial.profiles,
        triage: {
          ...initial.profiles.triage,
          instructions: "Ask for impact and urgency before prioritizing.",
        },
      },
    }, { mcpDir: dir });
    await commands.dispatch("/profile triage", ctx);
    assert.match(systemPrompt(), /Ask for impact and urgency before prioritizing\./);
    assert.doesNotMatch(systemPrompt(), /Classify the request and suggest next actions\./);

    await commands.dispatch("/model model/manual", ctx);
    assert.doesNotMatch(systemPrompt(), /## Profile Instructions/);

    profiles.selectProfile("planning");
    agent.refreshProfileInstructions();
    agent.loadMessages([{ role: "user", content: "saved question" }]);
    assert.match(systemPrompt(), /Create a plan before making changes\./);
    assert.equal(agent.getConversationMessages().length, 1);

    agent.clear();
    assert.match(systemPrompt(), /Create a plan before making changes\./);
    assert.equal(agent.getConversationMessages().length, 0);
  } finally {
    if (prevMcpHome === undefined) delete process.env.MCP_HOME;
    else process.env.MCP_HOME = prevMcpHome;
    await rm(dir, { recursive: true, force: true });
  }
});

test("/profile setup preserves instructions", async () => {
  const dir = await mkdtemp(join(tmpdir(), "mcp-profile-setup-instructions-"));
  const prevMcpHome = process.env.MCP_HOME;
  process.env.MCP_HOME = dir;
  try {
    const { provider } = createFakeProvider([]);
    const profiles = new ProfileManager({
      providerClient: provider,
      routerModel: "model/router",
      config: {
        defaultProfile: "planning",
        profiles: {
          planning: {
            default: { model: "model/old" },
            instructions: "Keep this mode instruction.",
          },
        },
      },
    });
    const agent = new Agent({
      provider,
      model: "model/old",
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
        model: "model/router",
        confidenceThreshold: 0.8,
        enabled: false,
      }),
      profiles,
    });
    const session = new SessionStore({ mcpDir: dir }).create({
      cwd: dir,
      provider: "fake",
      model: agent.model,
      profile: "planning",
    });
    const answers = ["model/new", "", "", "n"];
    await createDefaultCommandRegistry([]).dispatch("/profile setup planning", {
      agent,
      sessionStore: new SessionStore({ mcpDir: dir }),
      getSession: () => session,
      setSession: () => {},
      write: () => {},
      ask: async () => answers.shift() ?? "",
      exit: () => {},
    });

    assert.equal(profiles.profiles.planning.instructions, "Keep this mode instruction.");
    assert.match(agent.getMessages()[0].content, /Keep this mode instruction\./);
  } finally {
    if (prevMcpHome === undefined) delete process.env.MCP_HOME;
    else process.env.MCP_HOME = prevMcpHome;
    await rm(dir, { recursive: true, force: true });
  }
});

test("/profile setup, switching with default prompt, and /model ephemeral override", async () => {
  const dir = await mkdtemp(join(tmpdir(), "mcp-profile-cmd-test-"));
  const prevMcpHome = process.env.MCP_HOME;
  process.env.MCP_HOME = dir;
  try {
    const validModels: ModelInfo[] = [
      { id: "google/gemini-2.5-flash-lite" },
      { id: "google/gemini-2.5-flash" },
      { id: "google/gemini-2.5-pro" },
      { id: "mistralai/mistral-5-flash" },
      { id: "mistralai/mistral-large-4-0" },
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
    const profiles = new ProfileManager({
      providerClient: provider,
      routerModel: "google/gemini-2.5-flash-lite",
      config: {
        defaultProfile: "default",
        routerModel: "google/gemini-2.5-flash-lite",
        profiles: {
          default: { default: { model: "google/gemini-2.5-flash" } },
        },
      },
    });
    const agent = new Agent({
      provider,
      model: "google/gemini-2.5-flash",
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
        model: "s",
        confidenceThreshold: 0.8,
        enabled: false,
      }),
      profiles,
    });
    const sessionStore = new SessionStore({ mcpDir: dir });
    let session = sessionStore.create({
      cwd: dir,
      provider: "openrouter",
      model: agent.model,
      profile: "default",
    });
    const commands = createDefaultCommandRegistry([]);
    const outputs: string[] = [];
    const questions: string[] = [];
    const answers: string[] = [];

    const ctx = {
      agent,
      sessionStore,
      getSession: () => session,
      setSession: (next: typeof session) => {
        session = next;
      },
      write: (msg: string) => outputs.push(msg),
      clearScreen: () => {},
      ask: async (q: string) => {
        questions.push(q);
        return answers.shift() ?? "";
      },
      exit: () => {},
    };

    // 1. /profile setup hybrid: rejects invalid model, configures default + optional best (skips fast), declines making default
    answers.push(
      "google/gemini-neon", // invalid -> rejected
      "mistralai/mistral-large-4-0", // default (required)
      "", // fast (skip)
      "google/gemini-2.5-pro", // best (optional)
      "n", // don't set as defaultProfile yet
    );
    await commands.dispatch("/profile setup hybrid", ctx);
    assert.ok(outputs.some((o) => /not found/i.test(o)));
    assert.equal(profiles.activeProfileName, "hybrid");
    assert.equal(profiles.defaultProfile, "default");
    assert.deepEqual(profiles.profiles.hybrid, {
      default: { model: "mistralai/mistral-large-4-0" },
      best: { model: "google/gemini-2.5-pro" },
    });
    assert.equal(agent.model, "mistralai/mistral-large-4-0");
    assert.equal(session.profile, "hybrid");

    // 2. /model overrides model for this session ONLY (detaches from profile, no save prompt)
    questions.length = 0;
    await commands.dispatch("/model google/gemini-2.5-flash", ctx);
    assert.equal(agent.model, "google/gemini-2.5-flash");
    assert.equal(profiles.activeProfileName, null);
    assert.equal(session.profile, undefined);
    assert.equal(questions.length, 0);

    // 3. /profile hybrid switches back and accepts setting as defaultProfile
    questions.length = 0;
    answers.push("y");
    await commands.dispatch("/profile hybrid", ctx);
    assert.equal(profiles.activeProfileName, "hybrid");
    assert.equal(profiles.defaultProfile, "hybrid");
    assert.equal(session.profile, "hybrid");
    assert.equal(questions.length, 1);
    assert.match(questions[0], /default profile/i);

    // Verify persisted in profiles.json
    const saved = await loadProfilesConfig({
      mcpDir: dir,
      fallbackModel: "google/gemini-2.5-flash",
    });
    assert.equal(saved.config.defaultProfile, "hybrid");
    assert.deepEqual(saved.config.profiles.hybrid, {
      default: { model: "mistralai/mistral-large-4-0" },
      best: { model: "google/gemini-2.5-pro" },
    });
  } finally {
    if (prevMcpHome === undefined) delete process.env.MCP_HOME;
    else process.env.MCP_HOME = prevMcpHome;
    await rm(dir, { recursive: true, force: true });
  }
});

test("/profile reloads the latest config before switching profiles", async () => {
  const dir = await mkdtemp(join(tmpdir(), "mcp-profile-reload-test-"));
  const prevMcpHome = process.env.MCP_HOME;
  process.env.MCP_HOME = dir;
  try {
    const initial: ProfilesConfig = {
      defaultProfile: "default",
      routerModel: "google/flash-lite",
      profiles: {
        default: {
          fast: { model: "google/flash" },
          default: { model: "google/neon" },
          best: { model: "google/carbon" },
        },
      },
    };
    await saveProfilesConfig(initial, { mcpDir: dir });

    const provider: Provider = {
      name: "openrouter",
      async complete(): Promise<CompletionResponse> {
        return { content: '{"tier":"best"}', toolCalls: [] };
      },
    };
    const profiles = new ProfileManager({
      providerClient: provider,
      routerModel: "google/flash-lite",
      config: initial,
    });
    const agent = new Agent({
      provider,
      model: "google/neon",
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
        model: "s",
        confidenceThreshold: 0.8,
        enabled: false,
      }),
      profiles,
    });
    const sessionStore = new SessionStore({ mcpDir: dir });
    const session = sessionStore.create({
      cwd: dir,
      provider: "openrouter",
      model: agent.model,
      profile: "default",
    });
    const outputs: string[] = [];
    const commands = createDefaultCommandRegistry([]);
    const ctx = {
      agent,
      sessionStore,
      getSession: () => session,
      setSession: () => {},
      write: (msg: string) => outputs.push(msg),
      exit: () => {},
    };

    await profiles.route("hard problem");
    assert.equal(profiles.getCurrentTier(), "best");
    agent.model = "google/carbon";
    session.model = "google/carbon";

    await commands.dispatch("/profile", ctx);
    assert.equal(agent.model, "google/carbon");
    assert.equal(session.model, "google/carbon");
    assert.equal(profiles.getCurrentTier(), "best");

    await commands.dispatch("/profile hyrbid", ctx);
    assert.equal(profiles.activeProfileName, "default");
    assert.equal(agent.model, "google/carbon");
    assert.equal(session.model, "google/carbon");
    assert.equal(profiles.getCurrentTier(), "best");

    await saveProfilesConfig(
      {
        ...initial,
        profiles: {
          ...initial.profiles,
          mistral: {
            fast: { model: "mistralai/mistral-5-nano" },
            default: { model: "mistralai/mistral-5-flash" },
            best: { model: "mistralai/mistral-large-4-0" },
          },
        },
      },
      { mcpDir: dir },
    );

    await commands.dispatch("/profile mistral", ctx);

    assert.equal(profiles.activeProfileName, "mistral");
    assert.equal(agent.model, "mistralai/mistral-5-flash");
    assert.equal(session.profile, "mistral");
    assert.equal(session.model, "mistralai/mistral-5-flash");

    await saveProfilesConfig(initial, { mcpDir: dir });
    const outputCount = outputs.length;
    await commands.dispatch("/profile mistral", ctx);
    assert.equal(profiles.activeProfileName, "mistral");
    assert.equal(agent.model, "mistralai/mistral-5-flash");
    assert.equal(session.model, "mistralai/mistral-5-flash");
    assert.ok(
      outputs
        .slice(outputCount)
        .some((output) => output.includes('Profile "mistral" not found')),
    );
  } finally {
    if (prevMcpHome === undefined) delete process.env.MCP_HOME;
    else process.env.MCP_HOME = prevMcpHome;
    await rm(dir, { recursive: true, force: true });
  }
});

test("/profile keeps working profiles after a malformed external edit", async () => {
  const dir = await mkdtemp(join(tmpdir(), "mcp-profile-invalid-reload-test-"));
  const prevMcpHome = process.env.MCP_HOME;
  process.env.MCP_HOME = dir;
  try {
    const provider: Provider = {
      name: "openrouter",
      async complete(): Promise<CompletionResponse> {
        return { content: "{}", toolCalls: [] };
      },
    };
    const profiles = new ProfileManager({
      providerClient: provider,
      routerModel: "google/flash-lite",
      config: {
        defaultProfile: "default",
        profiles: { default: { default: { model: "google/neon" } } },
      },
    });
    const agent = new Agent({
      provider,
      model: "google/neon",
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
        model: "s",
        confidenceThreshold: 0.8,
        enabled: false,
      }),
      profiles,
    });
    const sessionStore = new SessionStore({ mcpDir: dir });
    const session = sessionStore.create({
      cwd: dir,
      provider: "openrouter",
      model: agent.model,
      profile: "default",
    });
    const outputs: string[] = [];
    await writeFile(join(dir, "profiles.json"), "{ invalid json");

    await createDefaultCommandRegistry([]).dispatch("/profile default", {
      agent,
      sessionStore,
      getSession: () => session,
      setSession: () => {},
      write: (msg) => outputs.push(msg),
      exit: () => {},
    });

    assert.equal(profiles.activeProfileName, "default");
    assert.equal(agent.model, "google/neon");
    assert.ok(outputs.some((output) => output.includes("Keeping previous profiles")));
    assert.ok(outputs.some((output) => output.includes("Switched to profile \"default\"")));
  } finally {
    if (prevMcpHome === undefined) delete process.env.MCP_HOME;
    else process.env.MCP_HOME = prevMcpHome;
    await rm(dir, { recursive: true, force: true });
  }
});

test("loadProfilesConfig does not overwrite malformed profiles.json when createIfMissing is true", async () => {
  const dir = await mkdtemp(join(tmpdir(), "mcp-profiles-malformed-"));
  try {
    const filePath = join(dir, "profiles.json");
    const broken = '{ "defaultProfile": "hybrid", "profiles": { invalid json';
    await writeFile(filePath, broken, "utf8");

    const loaded = await loadProfilesConfig({
      mcpDir: dir,
      fallbackModel: "google/neon",
      createIfMissing: true,
      onWarn: () => {},
    });
    assert.equal(loaded.existed, true);
    assert.equal(loaded.config.defaultProfile, "default");
    assert.equal(await readFile(filePath, "utf8"), broken);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("ProfileManager.route rethrows when aborted and restoreSession preserves ratchet tier", async () => {
  const controller = new AbortController();
  const provider: Provider = {
    name: "fake",
    async complete(): Promise<CompletionResponse> {
      controller.abort();
      const err = new Error("aborted");
      err.name = "AbortError";
      throw err;
    },
  };
  const manager = new ProfileManager({
    providerClient: provider,
    routerModel: "google/flash-lite",
    config: SAMPLE_CONFIG,
    activeProfile: "hybrid",
  });

  await assert.rejects(
    () => manager.route("hello", { signal: controller.signal }),
    (err: unknown) => err instanceof Error && err.name === "AbortError",
  );

  // Restoring a session that already escalated to best seeds the ratchet at best
  const restored = manager.restoreSession("hybrid", "google/pro");
  assert.ok(restored);
  assert.equal(manager.getCurrentTier(), "best");
  const decision = await manager.route("follow-up");
  assert.equal(decision?.tier, "best");
  assert.equal(decision?.skipped, true);
});
