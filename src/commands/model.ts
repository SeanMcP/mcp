import {
  normalizePreferredModelProviders,
  updateDefaultModelSetting,
  updateDefaultThinkingSetting,
  updatePreferredModelProvidersSetting,
  updateThinkingDisplaySetting,
} from "../config/agents-dir.ts";
import type { ThinkingDisplayMode } from "../config/types.ts";
import type { ModelInfo, ReasoningEffort } from "../providers/types.ts";
import { pickByNumber, type SlashCommand } from "./registry.ts";

export const modelCommand: SlashCommand = {
  name: "model",
  aliases: ["m"],
  usage: "[model-id|browse [provider] [filter]|providers [add|remove <provider>]]",
  description: "Show, switch, or browse models (and manage preferred model providers)",
  subcommands: [
    {
      name: "browse",
      usage: "[provider] [filter]",
      description: "Browse and select models by preferred or specified provider",
    },
    {
      name: "providers",
      usage: "[add|remove <provider>]",
      description: "View or update preferredModelProviders in settings.json",
    },
  ],
  async run(args, ctx) {
    const switchModel = async (targetModel: string) => {
      ctx.agent.model = targetModel;
      const session = ctx.getSession();
      session.model = targetModel;
      if (ctx.agent.router?.enabled) {
        ctx.agent.router.enabled = false;
        ctx.agent.router.reset();
        ctx.write("Smart routing paused for this session (manual model override).");
      }
      ctx.write(
        `Switched model for this session to ${ctx.agent.provider.name}/${ctx.agent.model}`,
      );

      if (ctx.ask && targetModel !== ctx.agent.context.settings.defaultModel) {
        const answer = (
          await ctx.ask(
            `Update default model for mcp to "${targetModel}"? [y/N] `,
          )
        )
          .trim()
          .toLowerCase();
        if (answer === "y" || answer === "yes") {
          const settingsPath = await updateDefaultModelSetting(targetModel, {
            agentsDir: ctx.agent.context.agentsDir,
          });
          ctx.agent.context.settings.defaultModel = targetModel;
          ctx.write(`Updated default model in ${settingsPath} to ${targetModel}`);
        }
      }
    };

    const trimmed = args.trim();
    const parts = trimmed ? trimmed.split(/\s+/) : [];
    const first = parts[0]?.toLowerCase();

    if (first === "providers") {
      const currentProviders = ctx.agent.context.settings.preferredModelProviders;
      const action = parts[1]?.toLowerCase();
      const rest = parts.slice(2).map((p) => p.trim().toLowerCase()).filter(Boolean);

      if (!action) {
        if (currentProviders.length === 0) {
          ctx.write(
            'No preferred model providers configured. Use "/model providers add <provider>" or set preferredModelProviders in settings.json.',
          );
        } else {
          ctx.write(`Preferred model providers: ${currentProviders.join(", ")}`);
        }
        return;
      }

      if (action === "add" && rest.length > 0) {
        const next = normalizePreferredModelProviders([...currentProviders, ...rest]);
        const settingsPath = await updatePreferredModelProvidersSetting(next, {
          agentsDir: ctx.agent.context.agentsDir,
        });
        ctx.agent.context.settings.preferredModelProviders = next;
        ctx.write(
          `Updated preferredModelProviders in ${settingsPath}: ${next.join(", ")}`,
        );
        return;
      }

      if ((action === "remove" || action === "rm") && rest.length > 0) {
        const toRemove = new Set(rest);
        const next = currentProviders.filter((p) => !toRemove.has(p));
        const settingsPath = await updatePreferredModelProvidersSetting(next, {
          agentsDir: ctx.agent.context.agentsDir,
        });
        ctx.agent.context.settings.preferredModelProviders = next;
        ctx.write(
          next.length > 0
            ? `Updated preferredModelProviders in ${settingsPath}: ${next.join(", ")}`
            : `Cleared preferredModelProviders in ${settingsPath}.`,
        );
        return;
      }

      ctx.write("Usage: /model providers [add <provider...> | remove <provider...>]");
      return;
    }

    if (first === "browse") {
      const listModels = ctx.agent.provider.listModels?.bind(ctx.agent.provider);
      if (!listModels) {
        ctx.write(
          `Provider "${ctx.agent.provider.name}" does not support listing models.`,
        );
        return;
      }

      let providerFilter = parts[1]?.toLowerCase();
      const searchTerms = parts.slice(2).map((t) => t.toLowerCase());
      const preferred = ctx.agent.context.settings.preferredModelProviders;

      if (!providerFilter && preferred.length > 0 && ctx.ask) {
        const options = preferred.map((p, idx) => `  ${idx + 1}. ${p}`);
        const choice = (
          await ctx.ask(
            `Preferred model providers:\n${options.join("\n")}\nSelect a provider by number/name, or leave blank to browse all preferred: `,
          )
        )
          .trim()
          .toLowerCase();
        if (choice) providerFilter = pickByNumber(choice, preferred);
      }

      let models: ModelInfo[];
      try {
        models = await listModels();
      } catch (err) {
        ctx.write(`Failed to fetch models: ${(err as Error).message}`);
        return;
      }

      const matchesProvider = (id: string, vendor: string): boolean => {
        const lower = id.toLowerCase();
        return lower.startsWith(`${vendor}/`) || lower === vendor;
      };

      let filtered = models;
      if (providerFilter) {
        filtered = filtered.filter((m) => matchesProvider(m.id, providerFilter));
      } else if (preferred.length > 0) {
        filtered = filtered.filter((m) =>
          preferred.some((vendor) => matchesProvider(m.id, vendor)),
        );
      }

      if (searchTerms.length > 0) {
        filtered = filtered.filter((m) => {
          const haystack = `${m.id} ${m.name ?? ""}`.toLowerCase();
          return searchTerms.every((term) => haystack.includes(term));
        });
      }

      filtered = [...filtered].sort((a, b) => {
        const createdDiff = (b.created ?? 0) - (a.created ?? 0);
        if (createdDiff !== 0) return createdDiff;
        return a.id.localeCompare(b.id);
      });

      if (filtered.length === 0) {
        const scopeLabel = providerFilter
          ? `provider "${providerFilter}"`
          : preferred.length > 0
            ? `preferred providers (${preferred.join(", ")})`
            : ctx.agent.provider.name;
        ctx.write(`No models found for ${scopeLabel}.`);
        return;
      }

      const maxShown = 25;
      const shown = filtered.slice(0, maxShown);
      const formatContext = (len?: number): string => {
        if (!len || !Number.isFinite(len)) return "";
        if (len >= 1_000_000) return ` (${(len / 1_000_000).toFixed(1).replace(/\.0$/, "")}M ctx)`;
        if (len >= 1_000) return ` (${Math.round(len / 1_000)}k ctx)`;
        return ` (${len} ctx)`;
      };

      const lines = shown.map((m, idx) => {
        const active = m.id === ctx.agent.model ? " *" : "";
        return `  ${String(idx + 1).padStart(2, " ")}. ${m.id}${formatContext(m.contextLength)}${active}`;
      });
      if (filtered.length > maxShown) {
        lines.push(
          `  … and ${filtered.length - maxShown} more (narrow with: /model browse ${providerFilter ?? "<provider>"} <filter>)`,
        );
      }

      if (!ctx.ask) {
        ctx.write(`Models (${filtered.length}):\n${lines.join("\n")}`);
        return;
      }

      const picked = (
        await ctx.ask(
          `Models (${filtered.length}):\n${lines.join("\n")}\nSelect a model by number or ID (leave blank to cancel): `,
        )
      ).trim();
      if (!picked) {
        ctx.write(`Keeping active model: ${ctx.agent.provider.name}/${ctx.agent.model}`);
        return;
      }

      await switchModel(pickByNumber(picked, shown.map((m) => m.id)));
      return;
    }

    let targetModel = trimmed;
    if (!targetModel) {
      const current = `${ctx.agent.provider.name}/${ctx.agent.model}`;
      if (!ctx.ask) {
        ctx.write(`Active model: ${current}`);
        return;
      }
      const entered = (
        await ctx.ask(
          `Active model: ${current}\nEnter new model ID (leave blank to keep current): `,
        )
      ).trim();
      if (!entered) {
        ctx.write(`Keeping active model: ${current}`);
        return;
      }
      targetModel = entered;
    }

    await switchModel(targetModel);
  },
};

export const thinkingCommand: SlashCommand = {
  name: "thinking",
  usage: "[off|low|medium|high|xhigh|default|compact|tail]",
  description: "Show or set reasoning effort or thinking display mode",
  subcommands: [
    { name: "off", description: "Disable reasoning (where supported)" },
    { name: "low", description: "Minimal reasoning effort (default)" },
    { name: "medium", description: "Balanced reasoning effort" },
    { name: "high", description: "Deep reasoning effort" },
    { name: "xhigh", description: "Maximum reasoning effort" },
    { name: "default", description: "Use provider/model default" },
    {
      name: "compact",
      description: "Display mode: single-line live preview + summary (default)",
    },
    {
      name: "tail",
      description: "Display mode: rolling 3-line tail box + summary",
    },
  ],
  async run(args, ctx) {
    let trimmed = args.trim().toLowerCase();
    if (!trimmed) {
      const current =
        ctx.agent.reasoningEffort ?? "default (provider/model default)";
      const display = ctx.agent.context.settings.thinkingDisplay;
      if (!ctx.ask) {
        ctx.write(
          `Reasoning effort: ${current} (saved default: ${ctx.agent.context.settings.defaultThinking}) · display: ${display}`,
        );
        return;
      }
      const entered = (
        await ctx.ask(
          `Reasoning effort: ${current} · display: ${display}\nEnter new level or display [off|low|medium|high|xhigh|default|compact|tail] (leave blank to keep current): `,
        )
      )
        .trim()
        .toLowerCase();
      if (!entered) {
        ctx.write(`Keeping reasoning effort: ${current} · display: ${display}`);
        return;
      }
      trimmed = entered;
    }

    if (trimmed === "compact" || trimmed === "tail") {
      const nextDisplay = trimmed as ThinkingDisplayMode;
      const prevDisplay = ctx.agent.context.settings.thinkingDisplay;
      ctx.agent.context.settings.thinkingDisplay = nextDisplay;
      ctx.write(`Thinking display set to "${nextDisplay}" for this session.`);
      if (ctx.ask && nextDisplay !== prevDisplay) {
        const answer = (
          await ctx.ask(
            `Save "${nextDisplay}" as default thinkingDisplay in settings? [y/N] `,
          )
        )
          .trim()
          .toLowerCase();
        if (answer === "y" || answer === "yes") {
          const settingsPath = await updateThinkingDisplaySetting(
            nextDisplay,
            { agentsDir: ctx.agent.context.agentsDir },
          );
          ctx.write(
            `Updated thinkingDisplay in ${settingsPath} to ${nextDisplay}`,
          );
        }
      }
      return;
    }

    if (trimmed === "default" || trimmed === "auto") {
      ctx.agent.reasoningEffort = undefined;
      ctx.write(
        "Reasoning effort reset to provider/model default for this session.",
      );
      return;
    }

    const valid: ReasoningEffort[] = ["off", "low", "medium", "high", "xhigh"];
    if (!valid.includes(trimmed as ReasoningEffort)) {
      ctx.write(
        "Usage: /thinking [off|low|medium|high|xhigh|default|compact|tail]",
      );
      return;
    }

    const nextLevel = trimmed as ReasoningEffort;
    ctx.agent.reasoningEffort = nextLevel;
    ctx.write(`Reasoning effort set to ${nextLevel} for this session.`);

    if (
      ctx.ask &&
      nextLevel !== ctx.agent.context.settings.defaultThinking
    ) {
      const answer = (
        await ctx.ask(
          `Update default thinking for mcp to "${nextLevel}"? [y/N] `,
        )
      )
        .trim()
        .toLowerCase();
      if (answer === "y" || answer === "yes") {
        const settingsPath = await updateDefaultThinkingSetting(nextLevel, {
          agentsDir: ctx.agent.context.agentsDir,
        });
        ctx.agent.context.settings.defaultThinking = nextLevel;
        ctx.write(
          `Updated default thinking in ${settingsPath} to ${nextLevel}`,
        );
      }
    }
  },
};
