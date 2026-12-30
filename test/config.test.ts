import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import {
  DEFAULT_SETTINGS,
  loadAgentsContext,
  parseSkillFrontmatter,
  resolveApiKey,
} from "../src/config/agents-dir.ts";

describe("config & ~/.agents/ loader", () => {
  it("defaults thinking to medium", () => {
    assert.equal(DEFAULT_SETTINGS.defaultThinking, "medium");
  });

  it("parses YAML frontmatter from SKILL.md", () => {
    const fm = parseSkillFrontmatter(`---
name: my-skill
description: "Does something useful"
---
# Body`);
    assert.equal(fm.name, "my-skill");
    assert.equal(fm.description, "Does something useful");
  });

  it("layers pi settings, global ~/.agents/, and project .agents/", async () => {
    const root = await mkdtemp(join(tmpdir(), "mcp-config-test-"));
    try {
      const home = join(root, "home");
      const piAgentDir = join(home, ".pi", "agent");
      const agentsDir = join(home, ".agents");
      const projectDir = join(root, "project");

      await mkdir(join(agentsDir, "skills", "shared"), { recursive: true });
      await mkdir(join(projectDir, ".agents", "skills", "shared"), {
        recursive: true,
      });
      await mkdir(piAgentDir, { recursive: true });

      await writeFile(
        join(piAgentDir, "settings.json"),
        JSON.stringify({
          defaultProvider: "openrouter",
          defaultModel: "google/gemini-4-hydrogen",
        }),
      );
      await writeFile(
        join(agentsDir, "AGENTS.md"),
        "Global instructions here.",
      );
      await writeFile(join(projectDir, "AGENTS.md"), "Project instructions.");
      await writeFile(
        join(agentsDir, "skills", "shared", "SKILL.md"),
        "---\nname: shared\ndescription: global version\n---\nbody",
      );
      await writeFile(
        join(projectDir, ".agents", "skills", "shared", "SKILL.md"),
        "---\nname: shared\ndescription: project version\n---\nbody",
      );
      await writeFile(
        join(agentsDir, "mcp.json"),
        JSON.stringify({
          mcpServers: { demo: { command: "echo", args: ["hi"] } },
        }),
      );

      const ctx = await loadAgentsContext({
        cwd: projectDir,
        homeDir: home,
        agentsDir,
        piAgentDir,
      });

      assert.equal(ctx.settings.defaultProvider, "openrouter");
      assert.equal(ctx.settings.defaultModel, "google/gemini-4-hydrogen");
      assert.equal(ctx.instructions.length, 2);
      assert.equal(ctx.skills.length, 1);
      assert.equal(ctx.skills[0].source, "project");
      assert.equal(ctx.skills[0].description, "project version");
      assert.deepEqual(ctx.mcpServers.demo, { command: "echo", args: ["hi"] });
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("resolves API keys from env -> ~/.agents/auth.json -> ~/.pi/agent/auth.json", async () => {
    const root = await mkdtemp(join(tmpdir(), "mcp-auth-test-"));
    try {
      const agentsDir = join(root, ".agents");
      const piAgentDir = join(root, ".pi", "agent");
      await mkdir(agentsDir, { recursive: true });
      await mkdir(piAgentDir, { recursive: true });

      await writeFile(
        join(piAgentDir, "auth.json"),
        JSON.stringify({ openrouter: { type: "api_key", key: "pi-key" } }),
      );

      assert.equal(
        await resolveApiKey("openrouter", { env: {}, agentsDir, piAgentDir }),
        "pi-key",
      );

      await writeFile(
        join(agentsDir, "auth.json"),
        JSON.stringify({ openrouter: { apiKey: "agents-key" } }),
      );
      assert.equal(
        await resolveApiKey("openrouter", { env: {}, agentsDir, piAgentDir }),
        "agents-key",
      );

      assert.equal(
        await resolveApiKey("openrouter", {
          env: { OPENROUTER_API_KEY: "env-key" },
          agentsDir,
          piAgentDir,
        }),
        "env-key",
      );
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
