import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { createDefaultCommandRegistry } from "../src/commands/index.ts";
import { DEFAULT_SETTINGS } from "../src/config/agents-dir.ts";
import { Agent } from "../src/core/agent.ts";
import {
  getParentDirChoices,
  MemoryStore,
  slugifyMemoryName,
} from "../src/core/memory.ts";
import { SafetyEvaluator } from "../src/core/safety.ts";
import { SessionStore } from "../src/core/session.ts";
import type { Provider } from "../src/providers/types.ts";
import { saveMemoryTool } from "../src/tools/builtins.ts";
import { ToolRegistry } from "../src/tools/registry.ts";

const mockProvider: Provider = {
  name: "mock",
  async complete() {
    return { content: "ok", toolCalls: [] };
  },
};

describe("memory (~/.mcp/memories)", () => {
  it("slugifies topic names and computes parent directory choices", () => {
    assert.equal(slugifyMemoryName("Testing Conventions.md"), "testing-conventions");
    assert.equal(slugifyMemoryName("   "), "memory");

    const parents = getParentDirChoices(
      "/Users/dev/work/app/packages/cli",
      "/Users/dev",
    );
    assert.deepEqual(parents, [
      "/Users/dev/work/app/packages",
      "/Users/dev/work/app",
      "/Users/dev/work",
      "/Users/dev",
    ]);
  });

  it("inherits memories from global and parent directories without leaking siblings", async () => {
    const mcpDir = await mkdtemp(join(tmpdir(), "mcp-memory-test-"));
    try {
      const store = new MemoryStore({ mcpDir });
      const parentDir = "/tmp/workspace/org";
      const childDir = "/tmp/workspace/org/repo";
      const nestedDir = "/tmp/workspace/org/repo/packages/web";
      const siblingDir = "/tmp/workspace/org/other-repo";

      await store.save({ scope: "global" }, "preferences", "Use concise prose.");
      await store.save({ scope: "dir", dirPath: parentDir }, "org-rules", "Always use pnpm.");
      await store.save({ scope: "dir", dirPath: childDir }, "testing", "Run pnpm test.");
      await store.save({ scope: "dir", dirPath: siblingDir }, "secret", "Sibling only.");

      const inherited = await store.listInherited(nestedDir);
      assert.deepEqual(
        inherited.map((m) => [m.scope, m.fileName]),
        [
          ["global", "preferences.md"],
          ["parent", "org-rules.md"],
          ["parent", "testing.md"],
        ],
      );

      const atChild = await store.listInherited(childDir);
      assert.deepEqual(
        atChild.map((m) => [m.scope, m.fileName]),
        [
          ["global", "preferences.md"],
          ["parent", "org-rules.md"],
          ["current", "testing.md"],
        ],
      );
    } finally {
      await rm(mcpDir, { recursive: true, force: true });
    }
  });

  it("saves clearly scoped memories without asking the user to choose a scope", async () => {
    const mcpDir = await mkdtemp(join(tmpdir(), "mcp-memory-scope-test-"));
    const projectDir = join(mcpDir, "repo");
    try {
      const memoryStore = new MemoryStore({ mcpDir });
      const ctx = {
        cwd: projectDir,
        skills: [],
        memoryStore,
      };

      const projectResult = await saveMemoryTool.execute(
        {
          name: "architecture",
          content: "The agent loop lives in src/core/agent.ts.",
          scope: "current",
        },
        ctx,
      );
      assert.match(projectResult.output, /Saved memory "architecture\.md"/);
      assert.equal(
        (await memoryStore.listInherited(projectDir)).find(
          (memory) => memory.name === "architecture",
        )?.scope,
        "current",
      );

      const globalResult = await saveMemoryTool.execute(
        {
          name: "preferences",
          content: "Use concise responses.",
          scope: "global",
        },
        ctx,
      );
      assert.match(globalResult.output, /to global/);
      assert.equal(
        (await memoryStore.listInherited(projectDir)).find(
          (memory) => memory.name === "preferences",
        )?.scope,
        "global",
      );
    } finally {
      await rm(mcpDir, { recursive: true, force: true });
    }
  });

  it("prompts for scope in save_memory and supports /memory load, list, clear", async () => {
    const mcpDir = await mkdtemp(join(tmpdir(), "mcp-memory-cmd-test-"));
    try {
      const memoryStore = new MemoryStore({ mcpDir });
      const sessionStore = new SessionStore({ mcpDir });
      const projectDir = join(mcpDir, "repo", "sub");

      // Skip path
      const skipped = await saveMemoryTool.execute(
        { name: "ignored", content: "Do not save" },
        {
          cwd: projectDir,
          skills: [],
          memoryStore,
          async requestMemoryScope() {
            return { scope: "skip" };
          },
        },
      );
      assert.match(skipped.output, /skipped/i);

      // Save to parent directory
      const saved = await saveMemoryTool.execute(
        { name: "conventions", content: "Always use pnpm.", reason: "Repo rule" },
        {
          cwd: projectDir,
          skills: [],
          memoryStore,
          async requestMemoryScope(proposal) {
            assert.equal(proposal.name, "conventions");
            return { scope: "dir", dirPath: join(mcpDir, "repo") };
          },
        },
      );
      assert.match(saved.output, /Saved memory "conventions\.md"/);

      const agent = new Agent({
        provider: mockProvider,
        model: "mock-model",
        context: {
          agentsDir: mcpDir,
          cwd: projectDir,
          settings: DEFAULT_SETTINGS,
          instructions: [],
          skills: [],
          mcpServers: {},
          customToolPaths: [],
        },
        tools: new ToolRegistry(),
        safety: new SafetyEvaluator({
          provider: mockProvider,
          model: "safety",
          confidenceThreshold: 0.85,
          enabled: false,
        }),
        memoryStore,
      });

      // Memories are NOT automatically loaded into system prompt
      assert.doesNotMatch(agent.getMessages()[0].content, /Always use pnpm\./);

      let activeSession = sessionStore.create({
        cwd: projectDir,
        provider: "mock",
        model: "mock-model",
      });
      const output: string[] = [];
      const commands = createDefaultCommandRegistry();
      const ctx = {
        agent,
        sessionStore,
        getSession: () => activeSession,
        setSession: (next: typeof activeSession) => {
          activeSession = next;
        },
        write: (line: string) => output.push(line),
        exit: () => {},
      };

      // /memory list does not load into context
      await commands.dispatch("/memory list", ctx);
      assert.match(output[0], /conventions\.md/);
      assert.equal(agent.getLoadedMemories().length, 0);

      // /memory loads inherited memories into system prompt
      await commands.dispatch("/memory", ctx);
      assert.equal(agent.getLoadedMemories().length, 1);
      assert.match(agent.getMessages()[0].content, /## Loaded Memories/);
      assert.match(agent.getMessages()[0].content, /Always use pnpm\./);

      // /memory clear unloads them
      await commands.dispatch("/memory clear", ctx);
      assert.equal(agent.getLoadedMemories().length, 0);
      assert.doesNotMatch(agent.getMessages()[0].content, /## Loaded Memories/);

      // /remember prompts for scope, saves, and loads into context
      output.length = 0;
      const rememberCtx = {
        ...ctx,
        async askMemoryScope() {
          return { scope: "dir" as const, dirPath: projectDir };
        },
      };
      await commands.dispatch("/remember Prefer concise git commit messages", rememberCtx);
      assert.match(output[0], /Saved memory/);
      assert.equal(agent.getLoadedMemories().length, 2);
      assert.match(agent.getMessages()[0].content, /Prefer concise git commit messages/);

      // /private starts a new session with no memories loaded
      output.length = 0;
      const prevSessionId = activeSession.id;
      await commands.dispatch("/private", rememberCtx);
      assert.notEqual(activeSession.id, prevSessionId);
      assert.equal(agent.getLoadedMemories().length, 0);
      assert.doesNotMatch(agent.getMessages()[0].content, /## Loaded Memories/);
      assert.match(output[0], /private session/i);

      // /new starts a new session and auto-loads inherited memories
      output.length = 0;
      const privateSessionId = activeSession.id;
      await commands.dispatch("/new", rememberCtx);
      assert.notEqual(activeSession.id, privateSessionId);
      assert.equal(agent.getLoadedMemories().length, 2);
      assert.match(agent.getMessages()[0].content, /## Loaded Memories/);

      // /memory modify <text> passes inherited memory paths & contents to runPrompt and reloads them
      let capturedPrompt = "";
      await commands.dispatch(
        "/memory modify change pnpm rule to also mention pnpm test",
        {
          ...rememberCtx,
          async runPrompt(prompt: string) {
            capturedPrompt = prompt;
            await memoryStore.save(
              { scope: "dir", dirPath: join(mcpDir, "repo") },
              "conventions",
              "Always use pnpm and run pnpm test.",
            );
          },
        },
      );
      assert.match(capturedPrompt, /change pnpm rule to also mention pnpm test/);
      assert.match(capturedPrompt, /conventions\.md/);
      assert.match(agent.getMessages()[0].content, /Always use pnpm and run pnpm test\./);
    } finally {
      await rm(mcpDir, { recursive: true, force: true });
    }
  });
});
