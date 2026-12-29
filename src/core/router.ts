import { mkdir, readFile, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import type { Provider, Usage } from "../providers/types.ts";

export type RoutingTier = "fast" | "balanced" | "heavy";

export const ROUTING_TIERS: readonly RoutingTier[] = [
  "fast",
  "balanced",
  "heavy",
];

const TIER_RANK: Record<RoutingTier, number> = {
  fast: 0,
  balanced: 1,
  heavy: 2,
};

export interface ProviderTierMap {
  fast: string;
  balanced: string;
  heavy: string;
}

export interface RoutingConfig {
  enabled: boolean;
  provider: string;
  routerModel?: string;
  tiers: Record<string, ProviderTierMap>;
}

export interface RouteDecision {
  tier: RoutingTier;
  model: string;
  previousTier: RoutingTier | null;
  changed: boolean;
  skipped?: boolean;
  reason?: string;
  usage?: Usage;
}

export interface RoutingStoreOptions {
  homeDir?: string;
  mcpDir?: string;
}

export function resolveRoutingConfigPath(
  options: RoutingStoreOptions = {},
): string {
  const mcpDir =
    options.mcpDir ??
    process.env.MCP_HOME ??
    join(options.homeDir ?? homedir(), ".mcp");
  return join(mcpDir, "routing.json");
}

function normalizeProviderKey(name: string): string {
  return name.trim().toLowerCase();
}

function normalizeTierMap(value: unknown): ProviderTierMap | null {
  if (!value || typeof value !== "object") return null;
  const obj = value as Record<string, unknown>;
  const fast = typeof obj.fast === "string" ? obj.fast.trim() : "";
  const balanced = typeof obj.balanced === "string" ? obj.balanced.trim() : "";
  const heavy = typeof obj.heavy === "string" ? obj.heavy.trim() : "";
  if (!fast || !balanced || !heavy) return null;
  return { fast, balanced, heavy };
}

export async function loadRoutingConfig(
  options: RoutingStoreOptions = {},
): Promise<RoutingConfig> {
  const filePath = resolveRoutingConfigPath(options);
  try {
    const raw = await readFile(filePath, "utf8");
    const parsed = JSON.parse(raw) as Partial<RoutingConfig>;
    const tiers: Record<string, ProviderTierMap> = {};
    if (parsed.tiers && typeof parsed.tiers === "object") {
      for (const [k, v] of Object.entries(parsed.tiers)) {
        const key = normalizeProviderKey(k);
        const normalized = normalizeTierMap(v);
        if (key && normalized) tiers[key] = normalized;
      }
    }
    return {
      enabled: Boolean(parsed.enabled),
      provider:
        typeof parsed.provider === "string"
          ? normalizeProviderKey(parsed.provider)
          : "",
      ...(typeof parsed.routerModel === "string" && parsed.routerModel.trim()
        ? { routerModel: parsed.routerModel.trim() }
        : {}),
      tiers,
    };
  } catch {
    return {
      enabled: false,
      provider: "",
      tiers: {},
    };
  }
}

export async function saveRoutingConfig(
  config: RoutingConfig,
  options: RoutingStoreOptions = {},
): Promise<string> {
  const filePath = resolveRoutingConfigPath(options);
  const mcpDir =
    options.mcpDir ??
    process.env.MCP_HOME ??
    join(options.homeDir ?? homedir(), ".mcp");
  await mkdir(mcpDir, { recursive: true });
  await writeFile(filePath, `${JSON.stringify(config, null, 2)}\n`, "utf8");
  return filePath;
}

const ROUTER_SYSTEM_PROMPT = `You are a fast model router for a terminal coding assistant.
Classify the user's request into one of three complexity tiers:
- "fast": Simple, low-risk tasks — quick Q&A, explanations, shell one-liners, small single-file edits, renames, formatting, or simple file lookups. Choose "fast" ONLY when you are confident a lightweight model will handle it well.
- "balanced": Standard coding work — multi-step edits, writing features or tests, moderate debugging, code review, or codebase exploration with synthesis. Default to "balanced" when uncertain.
- "heavy": Hard, subtle, or high-stakes tasks — complex debugging/race conditions, architecture design, large multi-file refactors, tricky security/performance audits, or deep reasoning.

Respond ONLY with compact JSON: {"tier":"fast"|"balanced"|"heavy","reason":"short phrase"}`;

export function parseRouteTier(raw: string): {
  tier: RoutingTier;
  reason?: string;
} {
  const trimmed = raw.trim();
  const fenced = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const candidate = fenced ? fenced[1].trim() : trimmed;

  const tryParse = (text: string): { tier: RoutingTier; reason?: string } | null => {
    try {
      const parsed = JSON.parse(text) as { tier?: unknown; reason?: unknown };
      if (
        parsed.tier === "fast" ||
        parsed.tier === "balanced" ||
        parsed.tier === "heavy"
      ) {
        return {
          tier: parsed.tier,
          reason:
            typeof parsed.reason === "string" && parsed.reason.trim()
              ? parsed.reason.trim()
              : undefined,
        };
      }
    } catch {
      // fall through
    }
    return null;
  };

  const direct = tryParse(candidate);
  if (direct) return direct;

  const start = candidate.indexOf("{");
  const end = candidate.lastIndexOf("}");
  if (start !== -1 && end > start) {
    const sliced = tryParse(candidate.slice(start, end + 1));
    if (sliced) return sliced;
  }

  const lower = candidate.toLowerCase();
  if (/\bheavy\b/.test(lower)) return { tier: "heavy" };
  if (/\bfast\b/.test(lower)) return { tier: "fast" };
  return { tier: "balanced" };
}

export interface ModelRouterOptions {
  providerClient: Provider;
  routerModel: string;
  config: RoutingConfig;
}

export class ModelRouter {
  private readonly providerClient: Provider;
  routerModel: string;
  enabled: boolean;
  provider: string;
  tiers: Record<string, ProviderTierMap>;
  private currentTier: RoutingTier | null = null;

  constructor(options: ModelRouterOptions) {
    this.providerClient = options.providerClient;
    this.routerModel = options.config.routerModel || options.routerModel;
    this.enabled = options.config.enabled;
    this.provider = options.config.provider;
    this.tiers = { ...options.config.tiers };
  }

  getCurrentTier(): RoutingTier | null {
    return this.currentTier;
  }

  getActiveTiers(): ProviderTierMap | null {
    if (!this.provider) return null;
    return this.tiers[normalizeProviderKey(this.provider)] ?? null;
  }

  toConfig(): RoutingConfig {
    return {
      enabled: this.enabled,
      provider: this.provider,
      routerModel: this.routerModel,
      tiers: this.tiers,
    };
  }

  reset(): void {
    this.currentTier = null;
  }

  fork(): ModelRouter {
    return new ModelRouter({
      providerClient: this.providerClient,
      routerModel: this.routerModel,
      config: this.toConfig(),
    });
  }

  async route(
    userPrompt: string,
    options: { signal?: AbortSignal; conversationLength?: number } = {},
  ): Promise<RouteDecision | null> {
    if (!this.enabled) return null;
    const tierMap = this.getActiveTiers();
    if (!tierMap) return null;

    const previousTier = this.currentTier;
    if (previousTier === "heavy") {
      return {
        tier: "heavy",
        model: tierMap.heavy,
        previousTier,
        changed: false,
        skipped: true,
      };
    }

    const snippet =
      userPrompt.length > 2000
        ? `${userPrompt.slice(0, 2000)}… [truncated]`
        : userPrompt;
    const contextNote =
      previousTier && (options.conversationLength ?? 0) > 0
        ? `Current session tier: ${previousTier} (${options.conversationLength} prior messages). Only escalate if this request needs a stronger tier.\n\n`
        : "";

    let suggested: RoutingTier = "balanced";
    let reason: string | undefined;
    let usage: Usage | undefined;

    try {
      const response = await this.providerClient.complete({
        model: this.routerModel,
        temperature: 0,
        maxTokens: 64,
        signal: options.signal,
        messages: [
          { role: "system", content: ROUTER_SYSTEM_PROMPT },
          { role: "user", content: `${contextNote}User request:\n${snippet}` },
        ],
      });
      usage = response.usage;
      const parsed = parseRouteTier(response.content);
      suggested = parsed.tier;
      reason = parsed.reason;
    } catch {
      suggested = "balanced";
      reason = "router fallback";
    }

    const nextTier =
      previousTier && TIER_RANK[previousTier] > TIER_RANK[suggested]
        ? previousTier
        : suggested;

    this.currentTier = nextTier;
    return {
      tier: nextTier,
      model: tierMap[nextTier],
      previousTier,
      changed: nextTier !== previousTier,
      reason,
      usage,
    };
  }
}
