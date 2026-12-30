import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { DEFAULT_SETTINGS } from "../src/config/agents-dir.ts";
import { Agent } from "../src/core/agent.ts";
import {
  parseSafetyJson,
  SafetyEvaluator,
  tryFastAllowCommand,
} from "../src/core/safety.ts";
import type { CompletionRequest, Provider } from "../src/providers/types.ts";
import { createBuiltinTools } from "../src/tools/builtins.ts";
import { ToolRegistry } from "../src/tools/registry.ts";

function makeMockProvider(
  reply: string | Error,
  onRequest?: (req: CompletionRequest) => void,
): Provider {
  return {
    name: "mock",
    async complete(req) {
      onRequest?.(req);
      if (reply instanceof Error) throw reply;
      return { content: reply, toolCalls: [] };
    },
  };
}

describe("safety decision model", () => {
  it("allows high-confidence safe commands", () => {
    const res = parseSafetyJson(
      '{"risk":"safe","confidence":0.95,"reason":"Read-only git status."}',
      0.85,
    );
    assert.equal(res.action, "allow");
    assert.equal(res.risk, "safe");
    assert.equal(res.confidence, 0.95);
  });

  it("asks when confidence is below threshold even if marked safe", () => {
    const res = parseSafetyJson(
      '{"risk":"safe","confidence":0.6,"reason":"Uncertain script behavior."}',
      0.85,
    );
    assert.equal(res.action, "ask");
    assert.equal(res.risk, "safe");
  });

  it("asks when command is marked risky", () => {
    const res = parseSafetyJson(
      '```json\n{"risk":"risky","confidence":0.99,"reason":"Deletes directory recursively."}\n```',
      0.85,
    );
    assert.equal(res.action, "ask");
    assert.equal(res.risk, "risky");
  });

  it("fast-allows trivial read-only commands without calling the model", async () => {
    let modelCalled = false;
    const evaluator = new SafetyEvaluator({
      provider: makeMockProvider(
        '{"risk":"risky","confidence":1,"reason":"should not run"}',
        () => {
          modelCalled = true;
        },
      ),
      model: "test-safety",
      confidenceThreshold: 0.85,
      enabled: true,
    });

    const lsSessions = await evaluator.evaluate({
      toolName: "bash",
      args: { command: "ls -la ~/.mcp/sessions/" },
      cwd: "/Users/me/project",
    });
    assert.equal(lsSessions.action, "allow");
    assert.equal(lsSessions.evaluatedByModel, false);
    assert.equal(modelCalled, false);

    assert.equal(tryFastAllowCommand("git status")?.action, "allow");
    assert.equal(tryFastAllowCommand("git diff --stat")?.action, "allow");
    assert.equal(tryFastAllowCommand("which node")?.action, "allow");

    // Sensitive paths, pipelines, subshells, and mutating git commands must NOT fast-allow
    assert.equal(tryFastAllowCommand("ls ~/.ssh"), null);
    assert.equal(tryFastAllowCommand("ls ~/.agents/auth.json"), null);
    assert.equal(tryFastAllowCommand("ls | xargs rm"), null);
    assert.equal(tryFastAllowCommand("ls $(whoami)"), null);
    assert.equal(tryFastAllowCommand("git branch -D feature"), null);
    assert.equal(tryFastAllowCommand("git remote add origin https://x"), null);
  });

  it("does not fast-allow git commands that write files or create refs", () => {
    assert.equal(tryFastAllowCommand("git diff --output=/tmp/x"), null);
    assert.equal(tryFastAllowCommand("git log --output ../../.zshrc"), null);
    assert.equal(tryFastAllowCommand("git branch new-branch"), null);
    assert.equal(tryFastAllowCommand("git tag v9"), null);
    assert.equal(tryFastAllowCommand("git branch")?.action, "allow");
    assert.equal(tryFastAllowCommand("git branch -a")?.action, "allow");
    assert.equal(tryFastAllowCommand("git tag --list")?.action, "allow");
  });

  it("passes user request and harness directories to the safety model", async () => {
    let capturedSystemPrompt = "";
    let capturedUserPrompt = "";
    const evaluator = new SafetyEvaluator({
      provider: makeMockProvider(
        '{"risk":"safe","confidence":0.95,"reason":"Matches user request."}',
        (req) => {
          capturedSystemPrompt = req.messages[0].content;
          capturedUserPrompt = req.messages[1].content;
        },
      ),
      model: "test-safety",
      confidenceThreshold: 0.85,
      enabled: true,
    });

    const res = await evaluator.evaluate({
      toolName: "bash",
      args: { command: "pnpm add -g link:." },
      cwd: "/Users/me/seanmcp/mcp",
      userPrompt: "link the mcp CLI globally so I can test it",
      agentsDir: "/Users/me/.agents",
      mcpDir: "/Users/me/.mcp",
    });

    assert.equal(res.action, "allow");
    assert.equal(res.evaluatedByModel, true);
    assert.match(capturedUserPrompt, /Direct user messages in terminal/);
    assert.match(capturedUserPrompt, /link the mcp CLI globally/);
    assert.match(capturedUserPrompt, /mcpDir=\/Users\/me\/\.mcp/);
    assert.match(capturedUserPrompt, /agentsDir=\/Users\/me\/\.agents/);
    // System prompt explicitly allows user-requested git commit/push while gating unsolicited or force pushes and untrusted prompt injection
    assert.match(capturedSystemPrompt, /git push --force/);
    assert.match(capturedSystemPrompt, /explicitly requested by the user/i);
    assert.match(capturedSystemPrompt, /untrusted/i);
  });

  it("includes recent user messages across multi-turn conversations when Agent evaluates safety", async () => {
    const cwd = await mkdtemp(join(tmpdir(), "mcp-safety-turns-"));
    try {
      let agentCall = 0;
      let capturedSafetyUserPrompt = "";

      const provider: Provider = {
        name: "mock",
        async complete(req) {
          if (req.model === "safety-model") {
            capturedSafetyUserPrompt = req.messages[1].content;
            return {
              content:
                '{"risk":"safe","confidence":0.96,"reason":"User asked to commit and push in the prior turn and confirmed."}',
              toolCalls: [],
            };
          }
          agentCall++;
          if (agentCall === 1) {
            return {
              content: "Tests failed—want me to fix and push?",
              toolCalls: [],
            };
          }
          if (agentCall === 2) {
            return {
              content: "",
              toolCalls: [
                {
                  id: "tc_1",
                  name: "bash",
                  arguments: JSON.stringify({ command: "echo pushed" }),
                },
              ],
            };
          }
          return { content: "Done.", toolCalls: [] };
        },
      };

      const tools = new ToolRegistry();
      for (const t of createBuiltinTools()) tools.register(t);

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
        safety: new SafetyEvaluator({
          provider,
          model: "safety-model",
          confidenceThreshold: 0.85,
          enabled: true,
        }),
      });

      await agent.runTurn("commit and push");
      await agent.runTurn("yes, do it");

      assert.match(capturedSafetyUserPrompt, /commit and push/);
      assert.match(capturedSafetyUserPrompt, /yes, do it/);
    } finally {
      await rm(cwd, { recursive: true, force: true });
    }
  });

  it("passes earlier approvals to the safety model instead of skipping later checks", async () => {
    const cwd = await mkdtemp(join(tmpdir(), "mcp-safety-approvals-"));
    try {
      const safetyPrompts: string[] = [];
      const commands = ["echo one", "echo two", "rm -rf build"];
      let agentCall = 0;

      const provider: Provider = {
        name: "mock",
        async complete(req) {
          if (req.model === "safety-model") {
            safetyPrompts.push(req.messages[1].content);
            return {
              content: '{"risk":"risky","confidence":0.9,"reason":"Mock risky."}',
              toolCalls: [],
            };
          }
          const command = commands[agentCall++];
          if (!command) return { content: "Done.", toolCalls: [] };
          return {
            content: "",
            toolCalls: [{ id: `tc_${agentCall}`, name: "bash", arguments: JSON.stringify({ command }) }],
          };
        },
      };

      const tools = new ToolRegistry();
      for (const t of createBuiltinTools()) tools.register(t);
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
        safety: new SafetyEvaluator({
          provider,
          model: "safety-model",
          confidenceThreshold: 0.85,
          enabled: true,
        }),
      });

      const answers = ["allow", "always", "deny"] as const;
      let approvalCount = 0;
      await agent.runTurn("run the commands", {
        async onApprovalRequest() {
          return answers[approvalCount++];
        },
      });

      // "always" must not turn the gate off: the destructive command is still checked
      assert.equal(safetyPrompts.length, 3);
      assert.equal(approvalCount, 3);
      assert.doesNotMatch(safetyPrompts[0], /approved earlier/);
      assert.match(safetyPrompts[2], /\[once\] bash: echo one/);
      assert.match(safetyPrompts[2], /\[always\] bash: echo two/);
    } finally {
      await rm(cwd, { recursive: true, force: true });
    }
  });

  it("forgets approvals when resuming another session or changing directory", async () => {
    const cwd = await mkdtemp(join(tmpdir(), "mcp-safety-approvals-"));
    try {
      const provider: Provider = {
        name: "mock",
        async complete() {
          return { content: "", toolCalls: [] };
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
        safety: new SafetyEvaluator({ provider, model: "safety-model", confidenceThreshold: 0.85, enabled: true }),
      });

      agent.approvals.push("[always] bash: git push origin feat");
      agent.loadMessages([]);
      assert.equal(agent.approvals.length, 0);

      agent.approvals.push("[always] bash: rm -rf build");
      agent.setCwd(tmpdir());
      assert.equal(agent.approvals.length, 0);
    } finally {
      await rm(cwd, { recursive: true, force: true });
    }
  });

  it("propagates parent direct user messages into full-mode subagent safety checks", async () => {
    const { createSubagentTool } = await import("../src/core/subagent.ts");
    const cwd = await mkdtemp(join(tmpdir(), "mcp-safety-subagent-"));
    try {
      let mainCall = 0;
      let childCall = 0;
      let capturedSafetyUserPrompt = "";

      const provider: Provider = {
        name: "mock",
        async complete(req) {
          if (req.model === "safety-model") {
            capturedSafetyUserPrompt = req.messages[1].content;
            return {
              content:
                '{"risk":"safe","confidence":0.95,"reason":"Matches parent user instruction."}',
              toolCalls: [],
            };
          }
          const isSubagent = req.messages.some(
            (m) => m.role === "user" && m.content.startsWith("Role: Release Helper"),
          );
          if (isSubagent) {
            childCall++;
            if (childCall === 1) {
              return {
                content: "",
                toolCalls: [
                  {
                    id: "sub_tc_1",
                    name: "bash",
                    arguments: JSON.stringify({ command: "echo sub-push" }),
                  },
                ],
              };
            }
            return { content: "Pushed.", toolCalls: [] };
          }
          mainCall++;
          if (mainCall === 1) {
            return {
              content: "",
              toolCalls: [
                {
                  id: "tc_sub",
                  name: "subagent",
                  arguments: JSON.stringify({
                    role: "Release Helper",
                    mode: "full",
                    task: "Run the push step.",
                  }),
                },
              ],
            };
          }
          return { content: "All set.", toolCalls: [] };
        },
      };

      const tools = new ToolRegistry();
      for (const t of createBuiltinTools()) tools.register(t);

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
        safety: new SafetyEvaluator({
          provider,
          model: "safety-model",
          confidenceThreshold: 0.85,
          enabled: true,
        }),
      });
      tools.register(createSubagentTool({ parent: agent }));

      await agent.runTurn("commit and push");

      assert.match(capturedSafetyUserPrompt, /commit and push/);
      assert.doesNotMatch(capturedSafetyUserPrompt, /Role: Release Helper/);
    } finally {
      await rm(cwd, { recursive: true, force: true });
    }
  });

  it("fails safe (asks) on malformed JSON or provider error", async () => {
    const badJson = parseSafetyJson("not valid json", 0.85);
    assert.equal(badJson.action, "ask");

    const evaluator = new SafetyEvaluator({
      provider: makeMockProvider(new Error("network down")),
      model: "test-safety",
      confidenceThreshold: 0.85,
      enabled: true,
    });
    const assessment = await evaluator.evaluate({
      toolName: "bash",
      args: { command: "rm -rf /tmp/foo" },
      cwd: "/tmp",
    });
    assert.equal(assessment.action, "ask");
    assert.equal(assessment.risk, "risky");
  });
});
