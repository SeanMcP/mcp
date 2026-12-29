import {
  ROUTING_TIERS,
  saveRoutingConfig,
  type RoutingTier,
} from "../core/router.ts";
import type { ModelInfo } from "../providers/types.ts";
import { formatPath } from "../ui/path.ts";
import { pickByNumber, type SlashCommand } from "./registry.ts";

export const routeCommand: SlashCommand = {
  name: "route",
  usage: "[on [provider]|off|setup <provider>|set <tier> <model-id>|model <id>]",
  description: "Inspect or configure smart model routing (~/.mcp/routing.json)",
  subcommands: [
    {
      name: "on",
      usage: "[provider]",
      description: "Enable smart routing (optionally switch provider)",
    },
    { name: "off", description: "Disable smart routing" },
    {
      name: "setup",
      usage: "<provider>",
      description: "Interactively configure fast/balanced/heavy models for a provider",
      expectsArgs: true,
    },
    {
      name: "set",
      usage: "<fast|balanced|heavy> <model-id>",
      description: "Set a single tier model for the active routing provider",
      expectsArgs: true,
    },
    {
      name: "model",
      usage: "<id>",
      description: "Set the classifier/router model ID",
      expectsArgs: true,
    },
  ],
  async run(args, ctx) {
    const router = ctx.agent.router;
    if (!router) {
      ctx.write("Smart routing is not available in this session.");
      return;
    }

    const trimmed = args.trim();
    if (!trimmed) {
      const status = router.enabled ? "on" : "off";
      const provider = router.provider || "(none)";
      const currentTier = router.getCurrentTier();
      const lines = [
        `Routing: ${status} | provider: ${provider} | router model: ${router.routerModel}${currentTier ? ` | session tier: ${currentTier}` : ""}`,
      ];
      const tiers = router.getActiveTiers();
      if (tiers) {
        lines.push(
          `  fast:     ${tiers.fast}`,
          `  balanced: ${tiers.balanced}`,
          `  heavy:    ${tiers.heavy}`,
        );
      } else {
        lines.push(
          '  No tiers configured. Run "/route setup <provider>" to configure.',
        );
      }
      const configured = Object.keys(router.tiers);
      if (configured.length > 0) {
        lines.push(`Configured providers: ${configured.join(", ")}`);
      }
      ctx.write(lines.join("\n"));
      return;
    }

    const parts = trimmed.split(/\s+/);
    const sub = parts[0].toLowerCase();

    if (sub === "on") {
      const requestedProvider = parts[1]?.trim().toLowerCase();
      const targetProvider = requestedProvider || router.provider;
      if (!targetProvider) {
        ctx.write(
          'No routing provider configured. Run "/route setup <provider>" first.',
        );
        return;
      }
      if (!router.tiers[targetProvider]) {
        ctx.write(
          `No tiers configured for "${targetProvider}". Run "/route setup ${targetProvider}" first.`,
        );
        return;
      }
      router.provider = targetProvider;
      router.enabled = true;
      router.reset();
      const path = await saveRoutingConfig(router.toConfig());
      ctx.write(
        `Smart routing enabled for "${targetProvider}" (saved to ${formatPath(path)}).`,
      );
      return;
    }

    if (sub === "off") {
      router.enabled = false;
      router.reset();
      const path = await saveRoutingConfig(router.toConfig());
      ctx.write(
        `Smart routing disabled (saved to ${formatPath(path)}).`,
      );
      return;
    }

    const fetchAvailableModelIds = async (): Promise<Set<string> | null> => {
      if (!ctx.agent.provider.listModels) return null;
      try {
        const all = await ctx.agent.provider.listModels();
        return new Set(all.map((m) => m.id));
      } catch (err) {
        ctx.write(
          `Warning: could not fetch models from ${ctx.agent.provider.name} (${(err as Error).message}).`,
        );
        return null;
      }
    };

    if (sub === "model" && parts[1]) {
      const modelId = parts[1];
      const available = await fetchAvailableModelIds();
      if (available && !available.has(modelId)) {
        ctx.write(
          `Model "${modelId}" was not found in ${ctx.agent.provider.name}'s model list. Run "/model browse" to see valid model IDs.`,
        );
        return;
      }
      router.routerModel = modelId;
      const path = await saveRoutingConfig(router.toConfig());
      ctx.write(
        `Router model set to ${router.routerModel} (saved to ${formatPath(path)}).`,
      );
      return;
    }

    if (sub === "set" && parts.length >= 3) {
      const tier = parts[1].toLowerCase() as RoutingTier;
      const modelId = parts[2];
      if (!ROUTING_TIERS.includes(tier)) {
        ctx.write("Tier must be one of: fast, balanced, heavy.");
        return;
      }
      const providerKey = router.provider;
      if (!providerKey || !router.tiers[providerKey]) {
        ctx.write(
          'No active routing provider configured. Run "/route setup <provider>" first.',
        );
        return;
      }
      const available = await fetchAvailableModelIds();
      if (available && !available.has(modelId)) {
        ctx.write(
          `Model "${modelId}" was not found in ${ctx.agent.provider.name}'s model list. Run "/model browse" to see valid model IDs.`,
        );
        return;
      }
      router.tiers[providerKey] = {
        ...router.tiers[providerKey],
        [tier]: modelId,
      };
      const path = await saveRoutingConfig(router.toConfig());
      ctx.write(
        `Set ${providerKey}.${tier} = ${modelId} (saved to ${formatPath(path)}).`,
      );
      return;
    }

    if (sub === "setup") {
      const providerKey = parts[1]?.trim().toLowerCase();
      if (!providerKey) {
        ctx.write("Usage: /route setup <provider> (e.g. /route setup google)");
        return;
      }
      if (!ctx.ask) {
        ctx.write("Interactive setup requires a TTY.");
        return;
      }

      let allModels: ModelInfo[] | null = null;
      let models: ModelInfo[] = [];
      if (ctx.agent.provider.listModels) {
        try {
          allModels = await ctx.agent.provider.listModels();
          models = allModels
            .filter((m) => m.id.toLowerCase().startsWith(`${providerKey}/`))
            .sort((a, b) => a.id.localeCompare(b.id));
        } catch (err) {
          ctx.write(
            `Warning: could not fetch models (${(err as Error).message}); enter model IDs manually.`,
          );
        }
      }
      const validIds = allModels ? new Set(allModels.map((m) => m.id)) : null;

      if (models.length > 0) {
        const maxShown = 40;
        const lines = models
          .slice(0, maxShown)
          .map((m, i) => `  ${i + 1}. ${m.id}`);
        if (models.length > maxShown) {
          lines.push(`  … and ${models.length - maxShown} more (you can type any model ID directly)`);
        }
        ctx.write(`Models for "${providerKey}":\n${lines.join("\n")}`);
      }

      const existing = router.tiers[providerKey];
      const picked: Partial<Record<RoutingTier, string>> = {};
      const modelIdsForCompletion =
        models.length > 0
          ? models.map((m) => m.id)
          : (allModels ?? []).map((m) => m.id);
      const setupCompleter = (line: string): [string[], string] => {
        const prefix = line.trim().toLowerCase();
        const hits = modelIdsForCompletion.filter((id) =>
          id.toLowerCase().startsWith(prefix),
        );
        return [hits, line];
      };
      for (const tier of ROUTING_TIERS) {
        const def = existing?.[tier];
        const promptText = def
          ? `Select ${tier} model [number or ID, Enter for ${def}]: `
          : `Select ${tier} model [number or ID]: `;
        while (true) {
          const raw = (await ctx.ask(promptText, setupCompleter)).trim();
          let candidate: string;
          if (!raw) {
            if (def) {
              candidate = def;
            } else {
              ctx.write("Setup cancelled.");
              return;
            }
          } else {
            candidate = pickByNumber(raw, models.map((m) => m.id));
          }

          if (validIds && !validIds.has(candidate)) {
            ctx.write(
              `Model "${candidate}" was not found in ${ctx.agent.provider.name}'s model list. Please pick a valid number or model ID.`,
            );
            continue;
          }
          picked[tier] = candidate;
          break;
        }
      }

      router.tiers[providerKey] = {
        fast: picked.fast!,
        balanced: picked.balanced!,
        heavy: picked.heavy!,
      };
      router.provider = providerKey;
      const path = await saveRoutingConfig(router.toConfig());
      ctx.write(
        `Saved "${providerKey}" routing tiers to ${formatPath(path)}:\n` +
          `  fast:     ${router.tiers[providerKey].fast}\n` +
          `  balanced: ${router.tiers[providerKey].balanced}\n` +
          `  heavy:    ${router.tiers[providerKey].heavy}\n` +
          `Run "/route on ${providerKey}" to enable.`,
      );
      return;
    }

    ctx.write(
      "Usage: /route [on [provider]|off|setup <provider>|set <tier> <model-id>|model <id>]",
    );
  },
};
