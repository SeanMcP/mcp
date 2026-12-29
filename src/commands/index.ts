import { readFile, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { resolve } from "node:path";
import type { Agent } from "../core/agent.ts";
import {
  normalizePreferredModelProviders,
  updateDefaultModelSetting,
  updateDefaultThinkingSetting,
  updatePreferredModelProvidersSetting,
  updateThinkingDisplaySetting,
} from "../config/agents-dir.ts";
import type { Skill, ThinkingDisplayMode } from "../config/types.ts";
import { getParentDirChoices, slugifyMemoryName } from "../core/memory.ts";
import {
  ROUTING_TIERS,
  saveRoutingConfig,
  type RoutingTier,
} from "../core/router.ts";
import {
  formatSessionLine,
  type SessionData,
  type SessionStore,
} from "../core/session.ts";
import type { ModelInfo, ReasoningEffort } from "../providers/types.ts";
import type { McpServerStatus } from "../tools/mcp-client.ts";
import type { MemoryProposal, MemoryScopeDecision } from "../tools/types.ts";
import { formatPath } from "../ui/path.ts";

export interface SlashCommandContext {
  agent: Agent;
  sessionStore: SessionStore;
  getSession: () => SessionData;
  setSession: (session: SessionData) => void;
  getMcpStatuses?: () => McpServerStatus[];
  reloadMcp?: () => Promise<McpServerStatus[]>;
  write: (line: string) => void;
  clearScreen?: () => void;
  ask?: (
    question: string,
    completer?: (line: string) => [string[], string],
  ) => Promise<string>;
  askMemoryScope?: (proposal: MemoryProposal) => Promise<MemoryScopeDecision>;
  runPrompt?: (prompt: string) => void | Promise<void>;
  exit: () => void;
  reload?: () => void | Promise<void>;
}

export interface SlashSubcommand {
  name: string;
  usage?: string;
  description: string;
  expectsArgs?: boolean;
}

export interface SlashCommand {
  name: string;
  aliases?: string[];
  description: string;
  usage?: string;
  kind?: "builtin" | "skill";
  subcommands?: SlashSubcommand[];
  run(args: string, ctx: SlashCommandContext): void | Promise<void>;
}

export class SlashCommandRegistry {
  private readonly commands = new Map<string, SlashCommand>();
  private readonly uniqueCommands: SlashCommand[] = [];

  has(name: string): boolean {
    return this.commands.has(name.toLowerCase());
  }

  register(cmd: SlashCommand): void {
    const key = cmd.name.toLowerCase();
    this.uniqueCommands.push(cmd);
    this.commands.set(key, cmd);
    for (const alias of cmd.aliases ?? []) {
      this.commands.set(alias.toLowerCase(), cmd);
    }
  }

  list(): SlashCommand[] {
    return [...this.uniqueCommands];
  }

  async dispatch(input: string, ctx: SlashCommandContext): Promise<boolean> {
    if (!input.startsWith("/")) return false;
    const trimmed = input.slice(1).trim();
    if (!trimmed) return false;

    const spaceIdx = trimmed.indexOf(" ");
    const name = (spaceIdx === -1 ? trimmed : trimmed.slice(0, spaceIdx)).toLowerCase();
    const args = spaceIdx === -1 ? "" : trimmed.slice(spaceIdx + 1).trim();

    const cmd = this.commands.get(name);
    if (!cmd) {
      ctx.write(`Unknown command "/${name}". Type /help for available commands.`);
      return true;
    }

    await cmd.run(args, ctx);
    return true;
  }
}

export function registerSkillCommands(
  registry: SlashCommandRegistry,
  skills: readonly Skill[],
): void {
  for (const skill of skills) {
    const cmdName = skill.name.trim().toLowerCase();
    if (!cmdName || /\s/.test(cmdName) || registry.has(cmdName)) {
      continue;
    }
    registry.register({
      name: cmdName,
      kind: "skill",
      usage: "[prompt]",
      description: skill.description || `Run skill ${skill.name}`,
      async run(args, ctx) {
        let skillBody: string;
        try {
          skillBody = (await readFile(skill.filePath, "utf8")).trim();
        } catch (err) {
          ctx.write(
            `Failed to read skill "${skill.name}": ${(err as Error).message}`,
          );
          return;
        }

        const userRequest = args.trim();
        const prompt = [
          `Apply the "${skill.name}" skill instructions below.`,
          "",
          `<skill name="${skill.name}" path="${skill.filePath}">`,
          skillBody,
          "</skill>",
          ...(userRequest
            ? ["", `User request: ${userRequest}`]
            : ["", "Follow the skill instructions for the current context."]),
        ].join("\n");

        if (ctx.runPrompt) {
          await ctx.runPrompt(prompt);
        } else {
          await ctx.agent.runTurn(prompt);
        }
      },
    });
  }
}

export function createDefaultCommandRegistry(
  skills: readonly Skill[] = [],
): SlashCommandRegistry {
  const registry = new SlashCommandRegistry();

  registry.register({
    name: "help",
    aliases: ["h"],
    description: "Show available slash commands",
    run(_args, ctx) {
      const builtins = registry.list().filter((c) => c.kind !== "skill");
      const skillCmds = registry.list().filter((c) => c.kind === "skill");
      const lines = builtins.map((c) => {
        const usage = c.usage ? ` ${c.usage}` : "";
        return `  /${c.name}${usage} — ${c.description}`;
      });
      const out = [
        "Commands:",
        ...lines,
        "  !<cmd> — Run a local shell command in a subshell (use /cd to change directory)",
      ];
      if (skillCmds.length > 0) {
        out.push(
          "",
          `Skills (${skillCmds.length} — invoke as /<skill-name> [prompt]):`,
        );
        for (const s of skillCmds) {
          out.push(`  /${s.name} — ${s.description}`);
        }
      }
      ctx.write(out.join("\n"));
    },
  });

  registry.register({
    name: "cd",
    usage: "[path]",
    description: "Change the working directory for this session (defaults to ~)",
    async run(args, ctx) {
      const raw = args.trim();
      const home = homedir();
      let target: string;
      if (!raw || raw === "~") {
        target = home;
      } else if (raw.startsWith("~/")) {
        target = resolve(home, raw.slice(2));
      } else {
        target = resolve(ctx.agent.context.cwd, raw);
      }

      try {
        const info = await stat(target);
        if (!info.isDirectory()) {
          ctx.write(`Not a directory: ${formatPath(target)}`);
          return;
        }
      } catch (err) {
        ctx.write(
          `Cannot cd to ${formatPath(target)}: ${(err as Error).message}`,
        );
        return;
      }

      process.chdir(target);
      ctx.agent.setCwd(target);
      const session = ctx.getSession();
      session.cwd = target;
      if (ctx.agent.memoryStore && ctx.agent.getLoadedMemories().length > 0) {
        const inherited = await ctx.agent.memoryStore.listInherited(target);
        ctx.agent.loadMemories(inherited);
      }
      ctx.write(`Changed directory to ${formatPath(target)}`);
    },
  });

  registry.register({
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
          if (choice) {
            const num = Number(choice);
            if (Number.isInteger(num) && num >= 1 && num <= preferred.length) {
              providerFilter = preferred[num - 1];
            } else {
              providerFilter = choice;
            }
          }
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

        const num = Number(picked);
        const targetModel =
          Number.isInteger(num) && num >= 1 && num <= shown.length
            ? shown[num - 1].id
            : picked;
        await switchModel(targetModel);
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
  });

  registry.register({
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
  });

  registry.register({
    name: "compact",
    usage: "[focus]",
    description: "Summarize earlier turns to shrink conversation context",
    async run(args, ctx) {
      if (ctx.agent.getConversationMessages().length === 0) {
        ctx.write("Nothing to compact yet.");
        return;
      }
      ctx.write("Compacting conversation context...");
      try {
        const result = await ctx.agent.compact(args || undefined);
        ctx.write(
          `Compacted ${result.beforeMessages} messages → ${result.afterMessages} (~${result.beforeEstTokens.toLocaleString()} → ~${result.afterEstTokens.toLocaleString()} est. tokens).`,
        );
      } catch (err) {
        ctx.write(`Compaction failed: ${(err as Error).message}`);
      }
    },
  });

  registry.register({
    name: "usage",
    description: "Show token usage and estimated context size for this session",
    run(_args, ctx) {
      const u = ctx.agent.getUsage();
      const estCtx = ctx.agent.estimateContextTokens();
      const msgs = ctx.agent.getConversationMessages().length;
      const lines = [
        `Session usage (${u.requests} request${u.requests === 1 ? "" : "s"}):`,
        `  prompt tokens:     ${u.promptTokens.toLocaleString()}`,
        `  completion tokens: ${u.completionTokens.toLocaleString()}`,
        `  total tokens:      ${u.totalTokens.toLocaleString()}`,
        ...(u.lastPromptTokens > 0
          ? [`  last prompt size:  ${u.lastPromptTokens.toLocaleString()} tokens`]
          : []),
        `  current context:   ~${estCtx.toLocaleString()} est. tokens (${msgs} messages)`,
        ...(u.cost > 0 ? [`  estimated cost:    $${u.cost.toFixed(4)}`] : []),
      ];
      ctx.write(lines.join("\n"));
    },
  });

  registry.register({
    name: "safety",
    usage: "[on|off|model <id>|threshold <0-1>]",
    description: "Inspect or configure the safety decision model",
    subcommands: [
      { name: "on", description: "Enable the safety decision model" },
      { name: "off", description: "Disable the safety decision model" },
      {
        name: "model",
        usage: "<id>",
        description: "Set the safety decision model ID",
        expectsArgs: true,
      },
      {
        name: "threshold",
        usage: "<0-1>",
        description: "Set confidence threshold for auto-allowing",
        expectsArgs: true,
      },
    ],
    run(args, ctx) {
      const safety = ctx.agent.safety;
      if (!args) {
        ctx.write(
          `Safety: ${safety.enabled ? "on" : "off"} | model: ${safety.model} | threshold: ${safety.confidenceThreshold}`,
        );
        return;
      }
      const [sub, value] = args.split(/\s+/, 2);
      if (sub === "on") {
        safety.enabled = true;
        ctx.write("Safety decision model enabled.");
      } else if (sub === "off") {
        safety.enabled = false;
        ctx.write("Safety decision model disabled.");
      } else if (sub === "model" && value) {
        safety.model = value;
        ctx.write(`Safety decision model set to ${value}`);
      } else if (sub === "threshold" && value) {
        const num = Number(value);
        if (!Number.isFinite(num) || num < 0 || num > 1) {
          ctx.write("Threshold must be a number between 0 and 1.");
          return;
        }
        safety.confidenceThreshold = num;
        ctx.write(`Safety confidence threshold set to ${num}`);
      } else {
        ctx.write("Usage: /safety [on|off|model <id>|threshold <0-1>]");
      }
    },
  });

  registry.register({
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
              const idx = Number.parseInt(raw, 10);
              if (
                models.length > 0 &&
                Number.isInteger(idx) &&
                String(idx) === raw &&
                idx >= 1 &&
                idx <= models.length
              ) {
                candidate = models[idx - 1].id;
              } else {
                candidate = raw;
              }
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
  });

  registry.register({
    name: "memory",
    aliases: ["mem"],
    usage: "[list|clear|modify <text>]",
    description:
      "Load, list, clear, or modify inherited memories",
    subcommands: [
      {
        name: "list",
        description: "List inherited memories without loading them",
      },
      {
        name: "clear",
        description: "Clear loaded memories from this conversation",
      },
      {
        name: "modify",
        usage: "<text>",
        description: "Update existing memories using natural language",
        expectsArgs: true,
      },
    ],
    async run(args, ctx) {
      const store = ctx.agent.memoryStore;
      if (!store) {
        ctx.write("Memory store is not configured.");
        return;
      }

      const trimmedArgs = args.trim();
      const firstSpace = trimmedArgs.indexOf(" ");
      const sub = (
        firstSpace === -1 ? trimmedArgs : trimmedArgs.slice(0, firstSpace)
      ).toLowerCase();
      const subArgs =
        firstSpace === -1 ? "" : trimmedArgs.slice(firstSpace + 1).trim();

      if (sub === "clear") {
        ctx.agent.clearMemories();
        ctx.write("Cleared loaded memories from this conversation.");
        return;
      }

      const inherited = await store.listInherited(ctx.agent.context.cwd);
      if (sub === "modify") {
        if (!subArgs) {
          ctx.write("Usage: /memory modify <text>");
          return;
        }
        if (inherited.length === 0) {
          ctx.write(
            `No memories found to modify for ${formatPath(ctx.agent.context.cwd)}. Use /remember <text> to create one.`,
          );
          return;
        }
        if (!ctx.runPrompt) {
          ctx.write("Interactive prompt execution is not available for /memory modify.");
          return;
        }
        const fileList = inherited
          .map((m) => {
            const origin = m.scope === "global" ? "global" : m.dirPath;
            return `### ${m.fileName} (${m.scope}: ${origin})\nPath: ${m.filePath}\n\n${m.content}`;
          })
          .join("\n\n---\n\n");
        const prompt = [
          `The user wants to modify their saved memories with the following instruction:`,
          `> ${subArgs}`,
          "",
          "Below are all currently inherited memory files and their exact paths on disk:",
          "",
          fileList,
          "",
          "Determine which memory file(s) need to be updated and how. Apply the changes directly to those file path(s) using `edit` or `write` (or remove a file if the user asked to delete/forget everything in it). Keep edits concise and well-structured, then briefly summarize which file(s) you updated.",
        ].join("\n");
        await ctx.runPrompt(prompt);
        const refreshed = await store.listInherited(ctx.agent.context.cwd);
        ctx.agent.loadMemories(refreshed);
        return;
      }

      if (inherited.length === 0) {
        ctx.write(
          `No memories found for ${formatPath(ctx.agent.context.cwd)} (checked global and parent directories).`,
        );
        return;
      }

      const formatEntry = (m: (typeof inherited)[number]) => {
        const origin =
          m.scope === "global" ? "global" : formatPath(m.dirPath ?? "");
        const firstLine = m.content.split("\n")[0]?.trim() ?? "";
        const preview =
          firstLine.length > 70 ? `${firstLine.slice(0, 69)}…` : firstLine;
        return `  ${m.fileName} [${m.scope}: ${origin}] — ${preview}`;
      };

      if (sub === "list") {
        const loadedCount = ctx.agent.getLoadedMemories().length;
        ctx.write(
          [
            `Inherited memories (${inherited.length}, ${loadedCount} currently loaded):`,
            ...inherited.map(formatEntry),
          ].join("\n"),
        );
        return;
      }

      if (sub && sub !== "load") {
        ctx.write("Usage: /memory [list|clear|modify <text>]");
        return;
      }

      ctx.agent.loadMemories(inherited);
      ctx.write(
        [
          `Loaded ${inherited.length} memor${inherited.length === 1 ? "y" : "ies"} into conversation context:`,
          ...inherited.map(formatEntry),
        ].join("\n"),
      );
    },
  });

  registry.register({
    name: "remember",
    usage: "<text>",
    description: "Save a note to memory (prompts for scope: current dir, parent dir, or global)",
    async run(args, ctx) {
      const store = ctx.agent.memoryStore;
      if (!store) {
        ctx.write("Memory store is not configured.");
        return;
      }
      const content = args.trim();
      if (!content) {
        ctx.write("Usage: /remember <text>");
        return;
      }
      if (!ctx.askMemoryScope) {
        ctx.write("Interactive memory scope prompt is not available.");
        return;
      }
      const words = content
        .replace(/[^a-zA-Z0-9\s-]/g, " ")
        .trim()
        .split(/\s+/)
        .filter(Boolean)
        .slice(0, 4)
        .join("-");
      const name = slugifyMemoryName(words || "note");
      const decision = await ctx.askMemoryScope({
        name,
        content,
        cwd: ctx.agent.context.cwd,
        parentDirs: getParentDirChoices(ctx.agent.context.cwd),
      });
      if (decision.scope === "skip") {
        ctx.write("Memory not saved (skipped).");
        return;
      }
      const saved = await store.save(decision, name, content);
      const inherited = await store.listInherited(ctx.agent.context.cwd);
      ctx.agent.loadMemories(inherited);
      const scopeLabel =
        decision.scope === "global" ? "global" : formatPath(decision.dirPath);
      ctx.write(
        `Saved memory "${saved.fileName}" to ${scopeLabel} (${formatPath(saved.filePath)}).`,
      );
    },
  });

  registry.register({
    name: "skills",
    description: "List discovered skills from ~/.agents/skills and .agents/skills",
    run(_args, ctx) {
      const { skills } = ctx.agent.context;
      if (skills.length === 0) {
        ctx.write("No skills loaded.");
        return;
      }
      const lines = skills.map(
        (s) => `  ${s.name} (${s.source}) — ${s.description || "(no description)"}`,
      );
      ctx.write([`Skills (${skills.length}):`, ...lines].join("\n"));
    },
  });

  registry.register({
    name: "tools",
    description: "List registered tools (built-in, custom, and MCP)",
    run(_args, ctx) {
      const tools = ctx.agent.tools.list();
      const lines = tools.map(
        (t) => `  ${t.name} [${t.source ?? "builtin"}] — ${t.description.slice(0, 80)}`,
      );
      ctx.write([`Tools (${tools.length}):`, ...lines].join("\n"));
    },
  });

  registry.register({
    name: "sessions",
    description: "List recent saved sessions from ~/.mcp/sessions",
    async run(_args, ctx) {
      const recent = await ctx.sessionStore.listRecent(10);
      if (recent.length === 0) {
        ctx.write("No saved sessions yet.");
        return;
      }
      const activeId = ctx.getSession().id;
      const lines = recent.map((s) => {
        const marker = s.id === activeId ? "*" : " ";
        return `${marker} ${formatSessionLine(s)}`;
      });
      ctx.write([`Recent sessions (${recent.length}):`, ...lines].join("\n"));
    },
  });

  registry.register({
    name: "resume",
    usage: "<id|latest>",
    description: "Resume a saved session by ID (or prefix / 'latest')",
    subcommands: [
      {
        name: "latest",
        description: "Resume the most recent saved session",
      },
    ],
    async run(args, ctx) {
      if (!args) {
        const recent = await ctx.sessionStore.listRecent(5);
        if (recent.length === 0) {
          ctx.write("No saved sessions to resume.");
          return;
        }
        const lines = recent.map((s, i) => `  [${i + 1}] ${formatSessionLine(s)}`);
        ctx.write(
          [
            "Usage: /resume <id|latest>",
            ...lines,
          ].join("\n"),
        );
        return;
      }
      const loaded = await ctx.sessionStore.load(args);
      if (!loaded) {
        ctx.write(`Session "${args}" not found (or ambiguous prefix).`);
        return;
      }
      ctx.agent.loadMessages(loaded.messages);
      if (loaded.model) ctx.agent.model = loaded.model;
      ctx.setSession(loaded);
      ctx.write(
        `Resumed session ${loaded.id} ("${loaded.title}", ${loaded.messages.length} messages).`,
      );
    },
  });

  registry.register({
    name: "mcp",
    usage: "[tools [server]|reload]",
    description: "Show connected MCP servers, list tools, or reload servers",
    subcommands: [
      { name: "tools", description: "List registered MCP tools (optional: server name)" },
      { name: "reload", description: "Re-read mcp.json and reconnect MCP servers" },
    ],
    async run(args, ctx) {
      const parts = args.trim().split(/\s+/).filter(Boolean);
      const sub = (parts[0] ?? "").toLowerCase();
      const targetServer = parts[1];
      if (sub === "reload") {
        if (!ctx.reloadMcp) {
          ctx.write("MCP reload is not available in this context.");
          return;
        }
        ctx.write("Reloading MCP servers...");
        const nextStatuses = await ctx.reloadMcp();
        if (nextStatuses.length === 0) {
          ctx.write("No MCP servers configured.");
          return;
        }
        const ok = nextStatuses.filter((s) => s.connected).length;
        const toolTotal = nextStatuses.reduce((sum, s) => sum + s.toolCount, 0);
        ctx.write(
          `Reloaded MCP servers: ${ok}/${nextStatuses.length} connected (${toolTotal} ${toolTotal === 1 ? "tool" : "tools"}).`,
        );
        return;
      }

      const statuses = ctx.getMcpStatuses?.() ?? [];
      if (statuses.length === 0) {
        ctx.write(
          "No MCP servers configured. Add servers to ~/.agents/mcp.json, .agents/mcp.json, or .mcp.json.",
        );
        return;
      }
      const showTools = sub === "tools";
      const filteredStatuses =
        showTools && targetServer
          ? statuses.filter(
              (s) => s.name.toLowerCase() === targetServer.toLowerCase(),
            )
          : statuses;
      if (showTools && targetServer && filteredStatuses.length === 0) {
        ctx.write(`No MCP server named "${targetServer}".`);
        return;
      }
      const TOOL_PREVIEW_LIMIT = 10;
      const lines = ["MCP servers:"];
      for (const s of filteredStatuses) {
        if (s.connected) {
          lines.push(
            `  ✓ ${s.name} (${s.transport}) — ${s.toolCount} ${s.toolCount === 1 ? "tool" : "tools"}`,
          );
          if (showTools) {
            const toolsToShow = targetServer
              ? s.tools
              : s.tools.slice(0, TOOL_PREVIEW_LIMIT);
            for (const toolName of toolsToShow) {
              lines.push(`      • ${toolName}`);
            }
            const remaining = s.tools.length - toolsToShow.length;
            if (remaining > 0) {
              lines.push(
                `      … and ${remaining} more (run "/mcp tools ${s.name}" to see all)`,
              );
            }
          }
        } else {
          lines.push(
            `  ✗ ${s.name} (${s.transport}) — ${s.error ?? "disconnected"}`,
          );
        }
      }
      if (!showTools) {
        lines.push('Run "/mcp tools [server]" to list tools or "/mcp reload" to reconnect.');
      }
      ctx.write(lines.join("\n"));
    },
  });

  registry.register({
    name: "new",
    description: "Start a new session (keeps the current one saved)",
    async run(_args, ctx) {
      const fresh = ctx.sessionStore.create({
        cwd: ctx.agent.context.cwd,
        provider: ctx.agent.provider.name,
        model: ctx.agent.model,
      });
      ctx.agent.clear();
      if (ctx.agent.memoryStore) {
        const inherited = await ctx.agent.memoryStore.listInherited(
          ctx.agent.context.cwd,
        );
        ctx.agent.loadMemories(inherited);
      }
      ctx.setSession(fresh);
      ctx.write(`Started new session ${fresh.id}.`);
    },
  });

  registry.register({
    name: "private",
    description: "Start a new session without any loaded memories",
    run(_args, ctx) {
      const fresh = ctx.sessionStore.create({
        cwd: ctx.agent.context.cwd,
        provider: ctx.agent.provider.name,
        model: ctx.agent.model,
      });
      ctx.agent.clear();
      ctx.agent.clearMemories();
      ctx.setSession(fresh);
      ctx.write(`Started new private session ${fresh.id} (no memories loaded).`);
    },
  });

  registry.register({
    name: "clear",
    description: "Clear the terminal and reset conversation history in the current session",
    run(_args, ctx) {
      ctx.agent.clear();
      ctx.getSession().messages = [];
      ctx.clearScreen?.();
      ctx.write("Conversation cleared.");
    },
  });

  registry.register({
    name: "reload",
    aliases: ["r"],
    description: "Reload mcp and resume the current session with updated code & config",
    async run(_args, ctx) {
      if (!ctx.reload) {
        ctx.write("Reload is only supported in interactive CLI sessions.");
        return;
      }
      await ctx.reload();
    },
  });

  registry.register({
    name: "exit",
    aliases: ["quit", "q"],
    description: "Exit mcp",
    run(_args, ctx) {
      ctx.exit();
    },
  });

  registerSkillCommands(registry, skills);

  return registry;
}
