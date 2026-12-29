import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  loadRoutingConfig,
  ModelRouter,
  parseRouteTier,
  saveRoutingConfig,
  type RoutingConfig,
} from "../src/core/router.ts";
import type {
  CompletionRequest,
  CompletionResponse,
  Provider,
} from "../src/providers/types.ts";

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
