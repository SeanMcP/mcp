import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { buildReloadArgs } from "../src/cli.ts";
import { createDefaultCommandRegistry } from "../src/commands/index.ts";
import { DEFAULT_SETTINGS } from "../src/config/agents-dir.ts";
import { Agent } from "../src/core/agent.ts";
import { SafetyEvaluator } from "../src/core/safety.ts";
import {
  deriveSessionTitle,
  formatRelativeTime,
  SessionStore,
} from "../src/core/session.ts";
import type { Provider } from "../src/providers/types.ts";
import { ToolRegistry } from "../src/tools/registry.ts";

const mockProvider: Provider = {
  name: "mock",
  async complete() {
    return { content: "ok", toolCalls: [] };
  },
};

describe("sessions (~/.mcp/sessions)", () => {
  it("derives concise single-line titles and relative times", () => {
    assert.equal(
      deriveSessionTitle([{ role: "user", content: "  hello\n   world  " }]),
      "hello world",
    );
    const longPrompt = "a".repeat(100);
    const title = deriveSessionTitle([{ role: "user", content: longPrompt }]);
    assert.equal(title.length, 72);
    assert.ok(title.endsWith("…"));

    const now = Date.parse("2026-12-29T12:00:00.000Z");
    assert.equal(formatRelativeTime("2026-12-29T11:59:30.000Z", now), "just now");
    assert.equal(formatRelativeTime("2026-12-29T11:55:00.000Z", now), "5m ago");
    assert.equal(formatRelativeTime("2026-12-29T09:00:00.000Z", now), "3h ago");
    assert.equal(formatRelativeTime("2026-12-27T12:00:00.000Z", now), "2d ago");
  });

  it("saves, lists the 5 most recent, and loads by ID, prefix, or latest", async () => {
    const mcpDir = await mkdtemp(join(tmpdir(), "mcp-sessions-test-"));
    try {
      const store = new SessionStore({ mcpDir });

      // Create 7 sessions with distinct updatedAt timestamps
      for (let i = 1; i <= 7; i++) {
        const s = store.create({
          id: `20261229-12000${i}-aa0${i}`,
          cwd: `/tmp/project-${i}`,
          provider: "openrouter",
          model: "google/gemini-4-hydrogen",
        });
        s.messages = [
          { role: "user", content: `Prompt number ${i}` },
          { role: "assistant", content: `Reply number ${i}` },
        ];
        await store.save(s);
        // Overwrite updatedAt so ordering is deterministic
        s.updatedAt = `2026-12-29T12:00:0${i}.000Z`;
        await writeFile(
          join(store.sessionsDir, `${s.id}.json`),
          JSON.stringify(s, null, 2),
          "utf8",
        );
      }

      const recent = await store.listRecent(5);
      assert.equal(recent.length, 5);
      assert.deepEqual(
        recent.map((s) => s.title),
        [
          "Prompt number 7",
          "Prompt number 6",
          "Prompt number 5",
          "Prompt number 4",
          "Prompt number 3",
        ],
      );

      // Exact ID
      const exact = await store.load("20261229-120004-aa04");
      assert.equal(exact?.title, "Prompt number 4");

      // Unique prefix
      const byPrefix = await store.load("20261229-120002");
      assert.equal(byPrefix?.title, "Prompt number 2");

      // Latest
      const latest = await store.load("latest");
      assert.equal(latest?.title, "Prompt number 7");
    } finally {
      await rm(mcpDir, { recursive: true, force: true });
    }
  });

  it("restores messages into Agent and supports /sessions, /resume, /new", async () => {
    const mcpDir = await mkdtemp(join(tmpdir(), "mcp-session-cmd-test-"));
    try {
      const store = new SessionStore({ mcpDir });
      const saved = store.create({
        id: "20261229-130000-cafe",
        cwd: mcpDir,
        provider: "mock",
        model: "saved-model",
      });
      saved.messages = [
        { role: "user", content: "earlier question" },
        { role: "assistant", content: "earlier answer" },
      ];
      await store.save(saved);

      const agent = new Agent({
        provider: mockProvider,
        model: "initial-model",
        context: {
          agentsDir: mcpDir,
          cwd: mcpDir,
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
      });

      let activeSession = store.create({
        cwd: mcpDir,
        provider: "mock",
        model: "initial-model",
      });

      const output: string[] = [];
      const commands = createDefaultCommandRegistry();
      const ctx = {
        agent,
        sessionStore: store,
        getSession: () => activeSession,
        setSession: (next: typeof activeSession) => {
          activeSession = next;
        },
        write: (line: string) => output.push(line),
        exit: () => {},
      };

      await commands.dispatch("/sessions", ctx);
      assert.match(output[0], /earlier question/);

      await commands.dispatch("/resume 20261229-130000", ctx);
      assert.equal(activeSession.id, "20261229-130000-cafe");
      assert.equal(agent.model, "saved-model");
      assert.equal(agent.getConversationMessages().length, 2);
      assert.equal(agent.getMessages()[0].role, "system");

      await commands.dispatch("/new", ctx);
      assert.notEqual(activeSession.id, "20261229-130000-cafe");
      assert.equal(agent.getConversationMessages().length, 0);

      let screenCleared = false;
      await commands.dispatch("/clear", {
        ...ctx,
        clearScreen: () => {
          screenCleared = true;
        },
      });
      assert.equal(screenCleared, true);
      assert.equal(activeSession.messages.length, 0);

      let reloaded = false;
      await commands.dispatch("/reload", {
        ...ctx,
        reload: () => {
          reloaded = true;
        },
      });
      assert.equal(reloaded, true);

      // Persisting an empty session on /reload allows `--resume <id>` to find it
      const emptySession = store.create({
        id: "20261229-130022-empty",
        cwd: mcpDir,
        provider: "mock",
        model: "initial-model",
      });
      await store.save(emptySession);
      const reloadedEmpty = await store.load(emptySession.id);
      assert.equal(reloadedEmpty?.id, emptySession.id);
      assert.equal(reloadedEmpty?.messages.length, 0);

      assert.deepEqual(
        buildReloadArgs(
          {
            quick: false,
            noSafety: true,
            raw: true,
            verbose: true,
            newSession: false,
            help: false,
            version: false,
            model: "custom-model",
            provider: "openrouter",
            safetyModel: "safe-model",
          },
          "20261229-130000-cafe",
        ),
        [
          "--model",
          "custom-model",
          "--provider",
          "openrouter",
          "--safety-model",
          "safe-model",
          "--no-safety",
          "--raw",
          "--verbose",
          "--resume",
          "20261229-130000-cafe",
        ],
      );
    } finally {
      await rm(mcpDir, { recursive: true, force: true });
    }
  });
});
