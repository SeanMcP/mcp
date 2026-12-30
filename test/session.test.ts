import assert from "node:assert/strict";
import { mkdir, mkdtemp, readdir, readFile, rm, stat, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { buildReloadArgs } from "../src/cli.ts";
import { createDefaultCommandRegistry } from "../src/commands/index.ts";
import { DEFAULT_SETTINGS } from "../src/config/agents-dir.ts";
import { Agent } from "../src/core/agent.ts";
import { ProfileManager } from "../src/core/profiles.ts";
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

  it("supports /quit as an alias for /exit", async () => {
    let exitCalls = 0;
    const commands = createDefaultCommandRegistry();
    const ctx = {
      exit: () => {
        exitCalls++;
      },
    } as Parameters<typeof commands.dispatch>[1];

    assert.equal(await commands.dispatch("/quit", ctx), true);
    assert.equal(exitCalls, 1);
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

  it("reads only the newest session files when listing recent sessions", async () => {
    const mcpDir = await mkdtemp(join(tmpdir(), "mcp-sessions-test-"));
    let readCount = 0;
    try {
      const store = new SessionStore({
        mcpDir,
        fs: {
          readdir,
          stat,
          readFile: (async (...args: Parameters<typeof readFile>) => {
            readCount++;
            return readFile(...args);
          }) as typeof readFile,
        },
      });
      await mkdir(store.sessionsDir, { recursive: true });
      for (let i = 0; i < 8; i++) {
        const session = store.create({
          id: `session-${i}`,
          cwd: mcpDir,
          provider: "mock",
          model: "mock-model",
        });
        session.messages = [{ role: "user", content: `Prompt ${i}` }];
        session.title = `Prompt ${i}`;
        session.updatedAt = new Date(2026, 0, i + 1).toISOString();
        const filePath = join(store.sessionsDir, `${session.id}.json`);
        await writeFile(filePath, JSON.stringify(session), "utf8");
        const modified = new Date(2026, 0, i + 1);
        await utimes(filePath, modified, modified);
      }

      const recent = await store.listRecent(5);
      assert.deepEqual(
        recent.map((session) => session.title),
        ["Prompt 7", "Prompt 6", "Prompt 5", "Prompt 4", "Prompt 3"],
      );
      assert.equal(readCount, 5, "older session contents should not be read");
    } finally {
      await rm(mcpDir, { recursive: true, force: true });
    }
  });

  it("orders recent sessions by saved updatedAt even when file mtimes disagree", async () => {
    const mcpDir = await mkdtemp(join(tmpdir(), "mcp-sessions-test-"));
    try {
      const store = new SessionStore({ mcpDir });
      await mkdir(store.sessionsDir, { recursive: true });
      const older = store.create({
        id: "older-content-newer-file",
        cwd: mcpDir,
        provider: "mock",
        model: "mock-model",
      });
      older.title = "Older content";
      older.updatedAt = "2026-01-01T00:00:00.000Z";
      const newer = store.create({
        id: "newer-content-older-file",
        cwd: mcpDir,
        provider: "mock",
        model: "mock-model",
      });
      newer.title = "Newer content";
      newer.updatedAt = "2026-02-01T00:00:00.000Z";
      const olderPath = join(store.sessionsDir, `${older.id}.json`);
      const newerPath = join(store.sessionsDir, `${newer.id}.json`);
      await writeFile(olderPath, JSON.stringify(older), "utf8");
      await writeFile(newerPath, JSON.stringify(newer), "utf8");
      await utimes(newerPath, new Date(2026, 0, 1), new Date(2026, 0, 1));
      await utimes(olderPath, new Date(2026, 0, 2), new Date(2026, 0, 2));

      const recent = await store.listRecent(1);
      assert.equal(recent[0]?.id, newer.id);
      assert.equal(recent[0]?.updatedAt, "2026-02-01T00:00:00.000Z");
      assert.equal((await store.load("latest"))?.id, newer.id);
    } finally {
      await rm(mcpDir, { recursive: true, force: true });
    }
  });

  it("lists five recent sessions and resumes one selected by number", async () => {
    const mcpDir = await mkdtemp(join(tmpdir(), "mcp-resume-recent-test-"));
    try {
      const store = new SessionStore({ mcpDir });
      await mkdir(store.sessionsDir, { recursive: true });
      for (let i = 1; i <= 6; i++) {
        const session = store.create({
          id: `session-${i}`,
          cwd: mcpDir,
          provider: "mock",
          model: "saved-model",
        });
        session.messages = [{ role: "user", content: `Prompt ${i}` }];
        session.title = `Prompt ${i}`;
        session.updatedAt = `2026-01-0${i}T00:00:00.000Z`;
        const filePath = join(store.sessionsDir, `${session.id}.json`);
        await writeFile(filePath, JSON.stringify(session), "utf8");
        const modified = new Date(session.updatedAt);
        await utimes(filePath, modified, modified);
      }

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
      let selectionPrompt = "";
      const commands = createDefaultCommandRegistry();

      await commands.dispatch("/resume recent", {
        agent,
        sessionStore: store,
        getSession: () => activeSession,
        setSession: (next) => {
          activeSession = next;
        },
        write: (line) => output.push(line),
        ask: async (question) => {
          selectionPrompt = question;
          return "2";
        },
        exit: () => {},
      });

      assert.match(output[0], /Recent sessions \(5\):/);
      assert.match(output[0], /\[1\].*Prompt 6/);
      assert.match(output[0], /\[5\].*Prompt 2/);
      assert.doesNotMatch(output[0], /Prompt 1/);
      assert.match(selectionPrompt, /number or ID/i);
      assert.equal(activeSession.id, "session-5");
      assert.equal(agent.getConversationMessages()[0]?.content, "Prompt 5");
    } finally {
      await rm(mcpDir, { recursive: true, force: true });
    }
  });

  it("uses the restored profile's current instructions when resuming", async () => {
    const mcpDir = await mkdtemp(join(tmpdir(), "mcp-resume-profile-instructions-"));
    try {
      const store = new SessionStore({ mcpDir });
      const saved = store.create({
        id: "planning-session",
        cwd: mcpDir,
        provider: "mock",
        model: "model/planning",
        profile: "planning",
      });
      saved.messages = [{ role: "user", content: "earlier question" }];
      await store.save(saved);

      const profiles = new ProfileManager({
        providerClient: mockProvider,
        routerModel: "model/router",
        config: {
          defaultProfile: "default",
          profiles: {
            default: { default: { model: "model/default" } },
            planning: {
              default: { model: "model/planning" },
              instructions: "Use the current planning instructions.",
            },
          },
        },
      });
      const agent = new Agent({
        provider: mockProvider,
        model: "model/default",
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
        profiles,
      });
      let activeSession = store.create({
        cwd: mcpDir,
        provider: "mock",
        model: "model/default",
        profile: "default",
      });

      await createDefaultCommandRegistry().dispatch("/resume planning-session", {
        agent,
        sessionStore: store,
        getSession: () => activeSession,
        setSession: (next) => {
          activeSession = next;
        },
        write: () => {},
        exit: () => {},
      });

      assert.equal(agent.model, "model/planning");
      assert.match(agent.getMessages()[0].content, /Use the current planning instructions\./);
      assert.equal(agent.getConversationMessages()[0]?.content, "earlier question");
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
