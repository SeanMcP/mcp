import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { combinePromptAndStdin, parseArgs } from "../src/cli.ts";
import { createDefaultCommandRegistry } from "../src/commands/index.ts";
import type { AgentsContext } from "../src/config/types.ts";
import { Agent } from "../src/core/agent.ts";
import { ProfileManager } from "../src/core/profiles.ts";
import { SafetyEvaluator } from "../src/core/safety.ts";
import { SessionStore } from "../src/core/session.ts";
import type {
  CompletionRequest,
  CompletionResponse,
  Provider,
} from "../src/providers/types.ts";
import { ToolRegistry } from "../src/tools/registry.ts";
import { runOneShot } from "../src/ui/terminal.ts";

function createTestContext(cwd: string): AgentsContext {
  return {
    cwd,
    agentsDir: cwd,
    settings: {
      defaultProvider: "openrouter",
      defaultModel: "model/default",
      defaultThinking: "low",
      thinkingDisplay: "compact",
      safetyEnabled: false,
      safetyModel: "model/router",
      safetyConfidenceThreshold: 0.85,
      maxToolIterations: 10,
      preferredModelProviders: [],
    },
    skills: [],
    instructions: [],
    mcpServers: {},
    customToolPaths: [],
  };
}

test("/quick and /btw run on the profile's lowest model, leave main history intact, and save a separate session", async () => {
  const dir = await mkdtemp(join(tmpdir(), "mcp-quick-test-"));
  try {
    const requests: CompletionRequest[] = [];
    const provider: Provider = {
      name: "openrouter",
      async complete(req: CompletionRequest): Promise<CompletionResponse> {
        requests.push(req);
        if (req.model === "model/router") {
          return {
            content: '{"tier":"best","reason":"complex"}',
            toolCalls: [],
          };
        }
        return {
          content: `reply from ${req.model}`,
          toolCalls: [],
          usage: {
            promptTokens: 10,
            completionTokens: 5,
            totalTokens: 15,
            cost: 0.001,
          },
        };
      },
    };

    const profiles = new ProfileManager({
      providerClient: provider,
      routerModel: "model/router",
      config: {
        defaultProfile: "work",
        routerModel: "model/router",
        profiles: {
          work: {
            fast: { model: "model/fast", thinking: "off" },
            default: { model: "model/default" },
            best: { model: "model/best" },
          },
        },
      },
    });

    const agent = new Agent({
      provider,
      model: "model/default",
      context: createTestContext(dir),
      tools: new ToolRegistry(),
      safety: new SafetyEvaluator({
        provider,
        model: "model/router",
        confidenceThreshold: 0.85,
        enabled: false,
      }),
      profiles,
      reasoningEffort: "medium",
    });

    // Normal turn ratchets the session to "best"
    await agent.runTurn("design a distributed lock");
    assert.equal(agent.model, "model/best");
    assert.equal(profiles.getCurrentTier(), "best");
    assert.equal(agent.getConversationMessages().length, 2);

    const sessionStore = new SessionStore({ mcpDir: dir });
    const mainSession = sessionStore.create({
      cwd: dir,
      provider: "openrouter",
      model: agent.model,
      profile: "work",
    });
    mainSession.messages = agent.getConversationMessages();
    await sessionStore.save(mainSession);

    const commands = createDefaultCommandRegistry();
    const output: string[] = [];

    // Invoke via /quick
    await commands.dispatch("/quick what is a mutex?", {
      agent,
      sessionStore,
      getSession: () => mainSession,
      setSession: () => {},
      write: (line) => output.push(line),
      exit: () => {},
    });

    // Invoke via /btw alias
    await commands.dispatch("/btw what is a semaphore?", {
      agent,
      sessionStore,
      getSession: () => mainSession,
      setSession: () => {},
      write: (line) => output.push(line),
      exit: () => {},
    });

    assert.deepEqual(output, ["reply from model/fast", "reply from model/fast"]);

    // Main session model, tier ratchet, and history are untouched
    assert.equal(agent.model, "model/best");
    assert.equal(profiles.getCurrentTier(), "best");
    assert.equal(agent.getConversationMessages().length, 2);

    // Quick requests used fast model, thinking: "off", no tools, and saw prior context
    const quickReqs = requests.filter((r) => r.model === "model/fast");
    assert.equal(quickReqs.length, 2);
    assert.equal(quickReqs[0].tools, undefined);
    assert.equal(quickReqs[0].reasoningEffort, "off");
    assert.equal(
      quickReqs[0].messages.some(
        (m) => m.role === "user" && m.content === "design a distributed lock",
      ),
      true,
    );

    // Both quick exchanges were saved as separate resumable sessions
    const sessions = await sessionStore.listRecent(10);
    assert.equal(sessions.length, 3);
    const quickSessions = sessions.filter((s) => s.id !== mainSession.id);
    assert.equal(quickSessions.length, 2);
    for (const summary of quickSessions) {
      assert.equal(summary.model, "model/fast");
      const loaded = await sessionStore.load(summary.id);
      assert.ok(loaded);
      assert.equal(loaded.messages.length, 4);
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("runQuick excludes active profile instructions without changing the main prompt", async () => {
  const dir = await mkdtemp(join(tmpdir(), "mcp-quick-profile-instructions-"));
  try {
    let request: CompletionRequest | undefined;
    const provider: Provider = {
      name: "openrouter",
      async complete(req: CompletionRequest): Promise<CompletionResponse> {
        request = req;
        return { content: "quick answer", toolCalls: [] };
      },
    };
    const profiles = new ProfileManager({
      providerClient: provider,
      routerModel: "model/router",
      config: {
        defaultProfile: "planning",
        profiles: {
          planning: {
            default: { model: "model/default" },
            instructions: "Always produce a detailed implementation plan.",
          },
        },
      },
    });
    const agent = new Agent({
      provider,
      model: "model/default",
      context: createTestContext(dir),
      tools: new ToolRegistry(),
      safety: new SafetyEvaluator({
        provider,
        model: "model/router",
        confidenceThreshold: 0.85,
        enabled: false,
      }),
      profiles,
    });

    assert.match(agent.getMessages()[0].content, /Always produce a detailed implementation plan\./);
    await agent.runQuick("What is a mutex?");

    assert.ok(request);
    assert.doesNotMatch(request.messages[0].content, /## Profile Instructions/);
    assert.doesNotMatch(request.messages[0].content, /Always produce a detailed implementation plan\./);
    assert.match(request.messages[0].content, /answer directly and completely/i);
    assert.match(agent.getMessages()[0].content, /Always produce a detailed implementation plan\./);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("runQuick explicitly requests a direct answer without changing the saved prompt", async () => {
  const dir = await mkdtemp(join(tmpdir(), "mcp-quick-direct-answer-"));
  try {
    let request: CompletionRequest | undefined;
    const provider: Provider = {
      name: "openrouter",
      async complete(req: CompletionRequest): Promise<CompletionResponse> {
        request = req;
        return {
          content: "Use mistralai/mistral-5-flash for an inexpensive profile.",
          toolCalls: [],
        };
      },
    };
    const agent = new Agent({
      provider,
      model: "model/default",
      context: createTestContext(dir),
      tools: new ToolRegistry(),
      safety: new SafetyEvaluator({
        provider,
        model: "model/router",
        confidenceThreshold: 0.85,
        enabled: false,
      }),
    });

    const prompt = "Suggest a cheap profile using the JSON provided on stdin.";
    const result = await agent.runQuick(prompt);

    assert.ok(request);
    const instruction = request.messages[0];
    assert.equal(instruction?.role, "system");
    assert.match(instruction.content, /answer directly and completely/i);
    assert.match(instruction.content, /do not (say you will )?(inspect|use tools)/i);
    assert.equal(
      request.messages.filter((message) => message.role === "system").length,
      1,
    );
    assert.equal(request.messages.at(-1)?.content, prompt);
    assert.deepEqual(
      result.messages.map((message) => message.content),
      [prompt, "Use mistralai/mistral-5-flash for an inexpensive profile."],
    );
    assert.deepEqual(agent.getConversationMessages(), []);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("Agent.resolveQuickModel falls back to default tier or manual session model", async () => {
  const dir = await mkdtemp(join(tmpdir(), "mcp-quick-fallback-"));
  try {
    const provider: Provider = {
      name: "openrouter",
      async complete(): Promise<CompletionResponse> {
        return { content: "ok", toolCalls: [] };
      },
    };

    const profiles = new ProfileManager({
      providerClient: provider,
      routerModel: "model/router",
      config: {
        defaultProfile: "simple",
        profiles: {
          simple: {
            default: { model: "model/default" },
            best: { model: "model/best" },
          },
        },
      },
    });

    const agent = new Agent({
      provider,
      model: "model/best",
      context: createTestContext(dir),
      tools: new ToolRegistry(),
      safety: new SafetyEvaluator({
        provider,
        model: "model/router",
        confidenceThreshold: 0.85,
        enabled: false,
      }),
      profiles,
    });

    assert.equal(agent.resolveQuickModel().model, "model/default");

    profiles.clearActiveProfile();
    agent.model = "model/manual";
    assert.equal(agent.resolveQuickModel().model, "model/manual");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("parseArgs parses --verbose", () => {
  assert.equal(parseArgs(["--verbose", "hello"]).verbose, true);
  assert.equal(parseArgs(["hello"]).verbose, false);
});

test("parseArgs parses -q and --quick flags", () => {
  const short = parseArgs(["-q", "what", "is", "tar?"]);
  assert.equal(short.quick, true);
  assert.equal(short.prompt, "what is tar?");

  const long = parseArgs(["--quick", "hello"]);
  assert.equal(long.quick, true);
  assert.equal(long.prompt, "hello");

  const normal = parseArgs(["hello"]);
  assert.equal(normal.quick, false);
  assert.equal(normal.prompt, "hello");
});

test("combinePromptAndStdin preserves piped context alongside a CLI prompt", () => {
  const stdin = '{"defaultProfile":"default","profiles":{}}';
  const prompt = "Suggest a cheap profile from this JSON.";
  const combined = combinePromptAndStdin(prompt, stdin);

  assert.ok(combined);
  assert.match(combined, /Suggest a cheap profile/);
  assert.match(combined, /defaultProfile/);
  assert.match(combined, /stdin/i);
  assert.equal(combinePromptAndStdin(prompt), prompt);
  assert.equal(combinePromptAndStdin(undefined, stdin), stdin);
  assert.equal(combinePromptAndStdin(prompt, "  \n"), prompt);
});

test("runOneShot with quick: true saves a fresh session and does not overwrite a resumed session", async () => {
  const dir = await mkdtemp(join(tmpdir(), "mcp-quick-oneshot-"));
  try {
    const provider: Provider = {
      name: "openrouter",
      async complete(req: CompletionRequest): Promise<CompletionResponse> {
        return { content: `quick from ${req.model}`, toolCalls: [] };
      },
    };

    const profiles = new ProfileManager({
      providerClient: provider,
      routerModel: "model/router",
      config: {
        defaultProfile: "work",
        profiles: {
          work: {
            fast: { model: "model/fast" },
            default: { model: "model/default" },
            best: { model: "model/best" },
          },
        },
      },
    });

    const agent = new Agent({
      provider,
      model: "model/best",
      context: createTestContext(dir),
      tools: new ToolRegistry(),
      safety: new SafetyEvaluator({
        provider,
        model: "model/router",
        confidenceThreshold: 0.85,
        enabled: false,
      }),
      profiles,
    });

    const sessionStore = new SessionStore({ mcpDir: dir });

    // 1. Fresh one-shot quick session saves into the provided empty session with fast model
    const freshSession = sessionStore.create({
      cwd: dir,
      provider: "openrouter",
      model: "model/default",
      profile: "work",
    });
    await runOneShot(agent, "fresh quick question", sessionStore, freshSession, {
      raw: true,
      quick: true,
    });
    const savedFresh = await sessionStore.load(freshSession.id);
    assert.ok(savedFresh);
    assert.equal(savedFresh.model, "model/fast");
    assert.equal(savedFresh.messages.length, 2);

    // 2. Resumed session + quick does NOT overwrite the resumed session
    const resumedSession = sessionStore.create({
      cwd: dir,
      provider: "openrouter",
      model: "model/best",
      profile: "work",
    });
    resumedSession.messages = [
      { role: "user", content: "original prompt" },
      { role: "assistant", content: "original answer" },
    ];
    await sessionStore.save(resumedSession);
    agent.loadMessages(resumedSession.messages);

    await runOneShot(agent, "side question", sessionStore, resumedSession, {
      raw: true,
      quick: true,
    });

    const reloadedResumed = await sessionStore.load(resumedSession.id);
    assert.ok(reloadedResumed);
    assert.equal(reloadedResumed.model, "model/best");
    assert.equal(reloadedResumed.messages.length, 2);

    const allSessions = await sessionStore.listRecent(10);
    assert.equal(allSessions.length, 3);
    const sideSession = allSessions.find(
      (s) => s.id !== freshSession.id && s.id !== resumedSession.id,
    );
    assert.ok(sideSession);
    assert.equal(sideSession.model, "model/fast");
    const loadedSide = await sessionStore.load(sideSession.id);
    assert.ok(loadedSide);
    assert.equal(loadedSide.messages.length, 4);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
