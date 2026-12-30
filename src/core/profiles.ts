import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { mcpHome } from "../config/paths.ts";
import type { Provider, ReasoningEffort, Usage } from "../providers/types.ts";

export type ProfileTier = "fast" | "default" | "best";

export const PROFILE_TIERS: readonly ProfileTier[] = [
  "fast",
  "default",
  "best",
];

const TIER_RANK: Record<ProfileTier, number> = {
  fast: 0,
  default: 1,
  best: 2,
};

const VALID_THINKING: ReadonlySet<string> = new Set([
  "off",
  "low",
  "medium",
  "high",
  "xhigh",
]);

export interface ProfileModelSpec {
  model: string;
  thinking?: ReasoningEffort;
}

export interface ModelProfile {
  default: ProfileModelSpec;
  fast?: ProfileModelSpec;
  best?: ProfileModelSpec;
  instructions?: string;
}

export interface ProfilesConfig {
  defaultProfile: string;
  routerModel?: string;
  profiles: Record<string, ModelProfile>;
}

export interface RouteDecision {
  tier: ProfileTier;
  model: string;
  thinking?: ReasoningEffort;
  previousTier: ProfileTier | null;
  changed: boolean;
  skipped?: boolean;
  reason?: string;
  usage?: Usage;
}

export interface ProfilesStoreOptions {
  mcpDir?: string;
}

export function resolveProfilesConfigPath(
  options: ProfilesStoreOptions = {},
): string {
  return join(options.mcpDir ?? mcpHome(), "profiles.json");
}

export function normalizeProfileName(name: string): string {
  return name.trim().toLowerCase();
}

function normalizeModelSpec(value: unknown): ProfileModelSpec | null {
  if (!value || typeof value !== "object") return null;
  const obj = value as Record<string, unknown>;
  const model = typeof obj.model === "string" ? obj.model.trim() : "";
  if (!model) return null;
  const rawThinking =
    typeof obj.thinking === "string" ? obj.thinking.trim().toLowerCase() : "";
  const thinking = VALID_THINKING.has(rawThinking)
    ? (rawThinking as ReasoningEffort)
    : undefined;
  return thinking ? { model, thinking } : { model };
}

export function normalizeProfile(value: unknown): ModelProfile | null {
  if (!value || typeof value !== "object") return null;
  const obj = value as Record<string, unknown>;
  const defaultSpec = normalizeModelSpec(obj.default);
  if (!defaultSpec) return null;
  const fast = normalizeModelSpec(obj.fast) ?? undefined;
  const best = normalizeModelSpec(obj.best) ?? undefined;
  const instructions =
    typeof obj.instructions === "string" ? obj.instructions.trim() : "";
  return {
    ...(fast ? { fast } : {}),
    default: defaultSpec,
    ...(best ? { best } : {}),
    ...(instructions ? { instructions } : {}),
  };
}

export function getConfiguredTiers(profile: ModelProfile): ProfileTier[] {
  const tiers: ProfileTier[] = [];
  if (profile.fast) tiers.push("fast");
  tiers.push("default");
  if (profile.best) tiers.push("best");
  return tiers;
}

function extractProfilesFromObject(obj: Record<string, unknown>): {
  profiles: Record<string, ModelProfile>;
  invalidProfiles: string[];
} {
  const profiles: Record<string, ModelProfile> = {};
  const invalidProfiles: string[] = [];
  if (obj.profiles && typeof obj.profiles === "object" && !Array.isArray(obj.profiles)) {
    for (const [k, v] of Object.entries(obj.profiles as Record<string, unknown>)) {
      const key = normalizeProfileName(k);
      if (!key) continue;
      const normalized = normalizeProfile(v);
      if (!normalized) invalidProfiles.push(key);
      else profiles[key] = normalized;
    }
  }
  return { profiles, invalidProfiles };
}

function resolveDefaultProfileName(
  rawDefault: unknown,
  profiles: Record<string, ModelProfile>,
): string {
  const normalized =
    typeof rawDefault === "string" ? normalizeProfileName(rawDefault) : "";
  if (normalized && profiles[normalized]) return normalized;
  if (profiles.default) return "default";
  return Object.keys(profiles)[0] ?? "default";
}

export function createStarterProfilesConfig(
  fallbackModel: string,
  routerModel?: string,
): ProfilesConfig {
  return {
    defaultProfile: "default",
    ...(routerModel ? { routerModel } : {}),
    profiles: {
      default: {
        default: { model: fallbackModel },
      },
    },
  };
}

/**
 * Strictly parse and validate a `profiles.json` string (used after `/profile edit`).
 * Throws an Error with a clear user-facing message on invalid JSON or schema errors.
 */
export function parseProfilesConfig(raw: string): ProfilesConfig {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    throw new Error(`Invalid JSON in profiles.json: ${(err as Error).message}`);
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("profiles.json must be a JSON object.");
  }
  const obj = parsed as Record<string, unknown>;
  if (!obj.profiles || typeof obj.profiles !== "object" || Array.isArray(obj.profiles)) {
    throw new Error('profiles.json must contain a "profiles" object.');
  }

  const { profiles, invalidProfiles } = extractProfilesFromObject(obj);

  if (invalidProfiles.length > 0) {
    throw new Error(
      `Profile(s) missing a valid "default": { "model": "..." } entry: ${invalidProfiles.join(", ")}.`,
    );
  }
  if (Object.keys(profiles).length === 0) {
    throw new Error('profiles.json must define at least one profile.');
  }

  return {
    defaultProfile: resolveDefaultProfileName(obj.defaultProfile, profiles),
    ...(typeof obj.routerModel === "string" && obj.routerModel.trim()
      ? { routerModel: obj.routerModel.trim() }
      : {}),
    profiles,
  };
}

export async function loadProfilesConfig(
  options: ProfilesStoreOptions & {
    fallbackModel: string;
    routerModel?: string;
    createIfMissing?: boolean;
    onWarn?: (message: string) => void;
  },
): Promise<{ config: ProfilesConfig; existed: boolean }> {
  const filePath = resolveProfilesConfigPath(options);
  const warn =
    options.onWarn ?? ((msg: string) => console.error(`[warn] ${msg}`));

  let raw: string;
  try {
    raw = await readFile(filePath, "utf8");
  } catch (err) {
    const starter = createStarterProfilesConfig(
      options.fallbackModel,
      options.routerModel,
    );
    if ((err as NodeJS.ErrnoException)?.code === "ENOENT") {
      if (options.createIfMissing) {
        await saveProfilesConfig(starter, options).catch(() => {});
      }
      return { existed: false, config: starter };
    }
    warn(`Failed to read ${filePath}: ${(err as Error).message}`);
    return { existed: true, config: starter };
  }

  try {
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new Error("expected a JSON object");
    }
    const { profiles } = extractProfilesFromObject(parsed);
    if (Object.keys(profiles).length === 0) {
      profiles.default = { default: { model: options.fallbackModel } };
    }

    return {
      existed: true,
      config: {
        defaultProfile: resolveDefaultProfileName(parsed.defaultProfile, profiles),
        ...(typeof parsed.routerModel === "string" && parsed.routerModel.trim()
          ? { routerModel: parsed.routerModel.trim() }
          : options.routerModel
            ? { routerModel: options.routerModel }
            : {}),
        profiles,
      },
    };
  } catch (err) {
    warn(
      `Failed to parse ${filePath} (${(err as Error).message}); using default profile in memory without modifying disk.`,
    );
    return {
      existed: true,
      config: createStarterProfilesConfig(
        options.fallbackModel,
        options.routerModel,
      ),
    };
  }
}

export async function saveProfilesConfig(
  config: ProfilesConfig,
  options: ProfilesStoreOptions = {},
): Promise<string> {
  const filePath = resolveProfilesConfigPath(options);
  await mkdir(dirname(filePath), { recursive: true });
  await writeFile(filePath, `${JSON.stringify(config, null, 2)}\n`, "utf8");
  return filePath;
}

export function buildRouterSystemPrompt(tiers: readonly ProfileTier[]): string {
  const tierLines: string[] = [];
  if (tiers.includes("fast")) {
    tierLines.push(
      '- "fast": Simple, low-risk tasks — quick Q&A, explanations, shell one-liners, small single-file edits, renames, formatting, or simple file lookups. Choose "fast" ONLY when you are confident a lightweight model will handle it well.',
    );
  }
  tierLines.push(
    '- "default": Standard coding work — multi-step edits, writing features or tests, moderate debugging, code review, or codebase exploration with synthesis. Default to "default" when uncertain.',
  );
  if (tiers.includes("best")) {
    tierLines.push(
      '- "best": Hard, subtle, or high-stakes tasks — complex debugging/race conditions, architecture design, large multi-file refactors, tricky security/performance audits, or deep reasoning.',
    );
  }
  const union = tiers.map((t) => `"${t}"`).join("|");
  return [
    "You are a fast model router for a terminal coding assistant.",
    `Classify the user's request into one of the following complexity tiers:`,
    ...tierLines,
    "",
    `Respond ONLY with compact JSON: {"tier":${union},"reason":"short phrase"}`,
  ].join("\n");
}

export function parseProfileTier(
  raw: string,
  allowedTiers: readonly ProfileTier[] = PROFILE_TIERS,
): {
  tier: ProfileTier;
  reason?: string;
} {
  const allowed = new Set<ProfileTier>(allowedTiers);
  const trimmed = raw.trim();
  const fenced = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const candidate = fenced ? fenced[1].trim() : trimmed;

  const tryParse = (
    text: string,
  ): { tier: ProfileTier; reason?: string } | null => {
    try {
      const parsed = JSON.parse(text) as { tier?: unknown; reason?: unknown };
      if (
        typeof parsed.tier === "string" &&
        allowed.has(parsed.tier as ProfileTier)
      ) {
        return {
          tier: parsed.tier as ProfileTier,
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
  if (allowed.has("best") && /\bbest\b/.test(lower)) return { tier: "best" };
  if (allowed.has("fast") && /\bfast\b/.test(lower)) return { tier: "fast" };
  return { tier: "default" };
}

export interface ProfileManagerOptions {
  providerClient: Provider;
  routerModel: string;
  config: ProfilesConfig;
  activeProfile?: string | null;
}

export class ProfileManager {
  private readonly providerClient: Provider;
  routerModel: string;
  defaultProfile: string;
  activeProfileName: string | null;
  profiles: Record<string, ModelProfile>;
  private currentTier: ProfileTier | null = null;

  constructor(options: ProfileManagerOptions) {
    this.providerClient = options.providerClient;
    this.routerModel = options.config.routerModel || options.routerModel;
    this.defaultProfile = normalizeProfileName(options.config.defaultProfile);
    this.profiles = {};
    for (const [k, v] of Object.entries(options.config.profiles)) {
      const key = normalizeProfileName(k);
      if (key) this.profiles[key] = v;
    }
    if (options.activeProfile === null) {
      this.activeProfileName = null;
    } else if (typeof options.activeProfile === "string") {
      const normalized = normalizeProfileName(options.activeProfile);
      this.activeProfileName = this.profiles[normalized] ? normalized : null;
    } else {
      this.activeProfileName = this.profiles[this.defaultProfile]
        ? this.defaultProfile
        : (Object.keys(this.profiles)[0] ?? null);
    }
  }

  getCurrentTier(): ProfileTier | null {
    return this.currentTier;
  }

  getActiveProfile(): ModelProfile | null {
    if (!this.activeProfileName) return null;
    return this.profiles[normalizeProfileName(this.activeProfileName)] ?? null;
  }

  selectProfile(name: string): ModelProfile | null {
    const key = normalizeProfileName(name);
    const profile = this.profiles[key];
    if (!profile) return null;
    this.activeProfileName = key;
    this.currentTier = null;
    return profile;
  }

  /**
   * Restore a session's profile and seed the session tier ratchet from the
   * highest configured tier matching `model` so resumed sessions do not downgrade.
   */
  restoreSession(profileName: string, model?: string): ModelProfile | null {
    const profile = this.selectProfile(profileName);
    if (!profile) return null;
    if (model) {
      const tiers = getConfiguredTiers(profile);
      for (let i = tiers.length - 1; i >= 0; i--) {
        if (profile[tiers[i]]?.model === model) {
          this.currentTier = tiers[i];
          break;
        }
      }
    }
    return profile;
  }

  clearActiveProfile(): void {
    this.activeProfileName = null;
    this.currentTier = null;
  }

  reload(config: ProfilesConfig): void {
    if (config.routerModel) {
      this.routerModel = config.routerModel;
    }
    this.defaultProfile = normalizeProfileName(config.defaultProfile);
    this.profiles = {};
    for (const [k, v] of Object.entries(config.profiles)) {
      const key = normalizeProfileName(k);
      if (key) this.profiles[key] = v;
    }
    if (this.activeProfileName && !this.profiles[this.activeProfileName]) {
      this.activeProfileName = this.profiles[this.defaultProfile]
        ? this.defaultProfile
        : null;
    }
    this.currentTier = null;
  }

  toConfig(): ProfilesConfig {
    return {
      defaultProfile: this.defaultProfile,
      routerModel: this.routerModel,
      profiles: this.profiles,
    };
  }

  reset(): void {
    this.currentTier = null;
  }

  fork(): ProfileManager {
    return new ProfileManager({
      providerClient: this.providerClient,
      routerModel: this.routerModel,
      config: this.toConfig(),
      activeProfile: this.activeProfileName,
    });
  }

  async route(
    userPrompt: string,
    options: { signal?: AbortSignal; conversationLength?: number } = {},
  ): Promise<RouteDecision | null> {
    const profile = this.getActiveProfile();
    if (!profile) return null;

    const configuredTiers = getConfiguredTiers(profile);
    const distinctSpecs = new Set(
      configuredTiers.map((tier) => {
        const spec = profile[tier]!;
        return `${spec.model}\0${spec.thinking ?? ""}`;
      }),
    );

    // Defensive: ignore previousTier if it was removed (e.g. via /profile edit)
    const previousTier =
      this.currentTier && profile[this.currentTier] ? this.currentTier : null;

    // Identical model and thinking specs need no classifier.
    if (distinctSpecs.size <= 1) {
      const model = profile.default.model;
      this.currentTier = "default";
      return {
        tier: "default",
        model,
        thinking: profile.default.thinking,
        previousTier,
        changed: false,
        skipped: true,
      };
    }

    const highestTier = configuredTiers[configuredTiers.length - 1];
    if (previousTier === highestTier) {
      return {
        tier: highestTier,
        model: profile[highestTier]!.model,
        thinking: profile[highestTier]!.thinking,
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

    let suggested: ProfileTier = "default";
    let reason: string | undefined;
    let usage: Usage | undefined;

    try {
      const response = await this.providerClient.complete({
        model: this.routerModel,
        temperature: 0,
        maxTokens: 64,
        signal: options.signal,
        messages: [
          { role: "system", content: buildRouterSystemPrompt(configuredTiers) },
          { role: "user", content: `${contextNote}User request:\n${snippet}` },
        ],
      });
      usage = response.usage;
      const parsed = parseProfileTier(response.content, configuredTiers);
      suggested = parsed.tier;
      reason = parsed.reason;
    } catch (err) {
      if (options.signal?.aborted) {
        throw err;
      }
      suggested = "default";
      const msg = (err as Error)?.message;
      reason = msg ? `router fallback: ${msg}` : "router fallback";
    }

    const nextTier =
      previousTier && TIER_RANK[previousTier] > TIER_RANK[suggested]
        ? previousTier
        : suggested;

    this.currentTier = nextTier;
    return {
      tier: nextTier,
      model: profile[nextTier]!.model,
      thinking: profile[nextTier]!.thinking,
      previousTier,
      changed: nextTier !== previousTier,
      reason,
      usage,
    };
  }
}
