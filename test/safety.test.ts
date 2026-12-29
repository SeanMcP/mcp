import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  parseSafetyJson,
  SafetyEvaluator,
  tryFastAllowCommand,
} from "../src/core/safety.ts";
import type { CompletionRequest, Provider } from "../src/providers/types.ts";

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

  it("passes user request and harness directories to the safety model", async () => {
    let capturedUserPrompt = "";
    const evaluator = new SafetyEvaluator({
      provider: makeMockProvider(
        '{"risk":"safe","confidence":0.95,"reason":"Matches user request."}',
        (req) => {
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
    assert.match(capturedUserPrompt, /Latest user request: link the mcp CLI globally/);
    assert.match(capturedUserPrompt, /mcpDir=\/Users\/me\/\.mcp/);
    assert.match(capturedUserPrompt, /agentsDir=\/Users\/me\/\.agents/);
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
