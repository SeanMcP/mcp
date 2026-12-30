import { spawn } from "node:child_process";
import { access, readFile } from "node:fs/promises";
import {
  getConfiguredTiers,
  normalizeProfileName,
  parseProfilesConfig,
  resolveProfilesConfigPath,
  saveProfilesConfig,
  type ModelProfile,
  type ProfileModelSpec,
  type ProfileTier,
} from "../core/profiles.ts";
import type { ModelInfo } from "../providers/types.ts";
import { formatPath } from "../ui/path.ts";
import { pickByNumber, type SlashCommand } from "./registry.ts";

function formatProfileTiers(profile: ModelProfile): string[] {
  const lines: string[] = [];
  for (const tier of getConfiguredTiers(profile)) {
    const spec = profile[tier]!;
    lines.push(`  ${tier.padEnd(8)} ${spec.model}`);
  }
  return lines;
}

function runEditorCommand(editor: string, filePath: string): Promise<number> {
  const escaped = filePath.replace(/'/g, "'\\''");
  return new Promise((resolve) => {
    const child = spawn(`${editor} '${escaped}'`, {
      shell: true,
      stdio: "inherit",
      env: process.env,
    });
    child.on("error", () => resolve(1));
    child.on("close", (code) => resolve(code ?? 0));
  });
}

export const profileCommand: SlashCommand = {
  name: "profile",
  aliases: ["p"],
  usage: "[id|setup <id>|edit]",
  description: "Select, configure, or edit model profiles (~/.mcp/profiles.json)",
  subcommands: [
    {
      name: "setup",
      usage: "<id>",
      description: "Interactively configure default (and optional fast/best) models for a profile",
      expectsArgs: true,
    },
    {
      name: "edit",
      description: "Open ~/.mcp/profiles.json in $VISUAL/$EDITOR and hot-reload on close",
    },
  ],
  async run(args, ctx) {
    const manager = ctx.agent.profiles;
    if (!manager) {
      ctx.write("Profiles are not initialized in this session.");
      return;
    }

    const filePath = resolveProfilesConfigPath();
    const trimmed = args.trim();
    if (!trimmed) {
      const activeName = manager.activeProfileName;
      const activeProfile = manager.getActiveProfile();
      const currentTier = manager.getCurrentTier();
      const lines: string[] = [];

      if (activeName && activeProfile) {
        const tierNote =
          getConfiguredTiers(activeProfile).length > 1 && currentTier
            ? ` · session tier: ${currentTier}`
            : "";
        lines.push(`Active profile: ${activeName}${tierNote}`);
        lines.push(...formatProfileTiers(activeProfile));
      } else {
        lines.push(
          `Active profile: (none — manual model override: ${ctx.agent.provider.name}/${ctx.agent.model})`,
        );
      }

      const names = Object.keys(manager.profiles).sort();
      if (names.length > 0) {
        lines.push("", "Profiles:");
        for (const name of names) {
          const marker = name === activeName ? "*" : " ";
          const defTag = name === manager.defaultProfile ? " (default)" : "";
          const tiers = getConfiguredTiers(manager.profiles[name]).join("/");
          lines.push(
            `${marker} ${name}${defTag} — ${manager.profiles[name].default.model} [${tiers}]`,
          );
        }
      }
      ctx.write(lines.join("\n"));
      return;
    }

    const parts = trimmed.split(/\s+/);
    const sub = parts[0].toLowerCase();

    if (sub === "edit") {
      if (!process.stdin.isTTY || !process.stdout.isTTY) {
        ctx.write("/profile edit requires an interactive TTY.");
        return;
      }

      try {
        await access(filePath);
      } catch {
        await saveProfilesConfig(manager.toConfig());
      }

      const editor = process.env.VISUAL || process.env.EDITOR || "vi";
      let exitCode = 0;
      const launch = async () => {
        exitCode = await runEditorCommand(editor, filePath);
      };
      if (ctx.runInTerminal) {
        await ctx.runInTerminal(launch);
      } else {
        await launch();
      }

      if (exitCode !== 0) {
        ctx.write(
          `Editor "${editor}" exited with code ${exitCode}; profiles not reloaded.`,
        );
        return;
      }

      let raw: string;
      try {
        raw = await readFile(filePath, "utf8");
      } catch (err) {
        ctx.write(
          `Failed to read ${formatPath(filePath)}: ${(err as Error).message}`,
        );
        return;
      }

      try {
        const parsed = parseProfilesConfig(raw);
        manager.reload(parsed);
        ctx.agent.refreshProfileInstructions();
        const active = manager.getActiveProfile();
        const session = ctx.getSession();
        if (active && manager.activeProfileName) {
          ctx.agent.model = active.default.model;
          session.profile = manager.activeProfileName;
          session.model = active.default.model;
        }
        ctx.write(
          `Reloaded ${Object.keys(manager.profiles).length} profile(s) from ${formatPath(filePath)}.` +
            (manager.activeProfileName
              ? ` Active profile: ${manager.activeProfileName}.`
              : ""),
        );
      } catch (err) {
        ctx.write(
          `Warning: ${(err as Error).message} Keeping previous profiles in memory.`,
        );
      }
      return;
    }

    if (sub === "setup") {
      const profileName = normalizeProfileName(parts[1] ?? "");
      if (!profileName) {
        ctx.write("Usage: /profile setup <id> (e.g. /profile setup hybrid)");
        return;
      }
      if (profileName === "setup" || profileName === "edit") {
        ctx.write(`Profile name "${profileName}" is reserved.`);
        return;
      }
      if (!ctx.ask) {
        ctx.write("/profile setup requires an interactive session.");
        return;
      }

      let allModels: ModelInfo[] | null = null;
      let matchingModels: ModelInfo[] = [];
      if (ctx.agent.provider.listModels) {
        try {
          allModels = await ctx.agent.provider.listModels();
          matchingModels = allModels
            .filter((m) => m.id.toLowerCase().startsWith(`${profileName}/`))
            .sort((a, b) => a.id.localeCompare(b.id));
        } catch (err) {
          ctx.write(
            `Could not fetch model list (${(err as Error).message}); enter model IDs manually.`,
          );
        }
      }
      const validIds = allModels ? new Set(allModels.map((m) => m.id)) : null;

      if (matchingModels.length > 0) {
        const maxShown = 40;
        const lines = matchingModels
          .slice(0, maxShown)
          .map((m, i) => `  ${i + 1}. ${m.id}`);
        if (matchingModels.length > maxShown) {
          lines.push(
            `  … and ${matchingModels.length - maxShown} more (you can type any model ID directly)`,
          );
        }
        ctx.write(`Models matching "${profileName}/":\n${lines.join("\n")}`);
      }

      const existing = manager.profiles[profileName];
      const allModelIds = (allModels ?? []).map((m) => m.id);
      const setupCompleter = (line: string): [string[], string] => {
        const prefix = line.trim().toLowerCase();
        const hits = allModelIds.filter((id) =>
          id.toLowerCase().startsWith(prefix),
        );
        return [hits, line];
      };
      const numberedModelIds = matchingModels.map((m) => m.id);
      const hint = numberedModelIds.length > 0 ? "number or model ID" : "model ID";

      const picked: Partial<Record<ProfileTier, ProfileModelSpec>> = {};
      const setupOrder: readonly ProfileTier[] = ["default", "fast", "best"];

      for (const tier of setupOrder) {
        const isRequired = tier === "default";
        const existingSpec = existing?.[tier];
        const def = existingSpec?.model;
        let promptText: string;
        if (isRequired) {
          promptText = def
            ? `Select default model [${hint}, Enter for ${def}]: `
            : `Select default model [${hint}, required]: `;
        } else {
          promptText = def
            ? `Select ${tier} model (optional) [${hint}, Enter for ${def}, "skip" to clear]: `
            : `Select ${tier} model (optional) [${hint}, Enter to skip]: `;
        }

        while (true) {
          const raw = (await ctx.ask(promptText, setupCompleter)).trim();
          if (!raw) {
            if (def) {
              picked[tier] = existingSpec;
              break;
            }
            if (!isRequired) {
              break;
            }
            ctx.write("Setup cancelled (a default model is required).");
            return;
          }

          if (!isRequired && (raw.toLowerCase() === "skip" || raw === "-")) {
            break;
          }

          const candidate =
            numberedModelIds.length > 0
              ? pickByNumber(raw, numberedModelIds)
              : raw;

          if (validIds && !validIds.has(candidate)) {
            ctx.write(
              `Model "${candidate}" was not found in ${ctx.agent.provider.name}'s model list. Please enter a valid model ID.`,
            );
            continue;
          }

          picked[tier] =
            existingSpec?.thinking && existingSpec.model === candidate
              ? existingSpec
              : { model: candidate };
          break;
        }
      }

      const nextProfile: ModelProfile = {
        ...(picked.fast ? { fast: picked.fast } : {}),
        default: picked.default!,
        ...(picked.best ? { best: picked.best } : {}),
        ...(existing?.instructions ? { instructions: existing.instructions } : {}),
      };
      manager.profiles[profileName] = nextProfile;
      manager.selectProfile(profileName);
      ctx.agent.refreshProfileInstructions();
      ctx.agent.model = nextProfile.default.model;
      const session = ctx.getSession();
      session.profile = profileName;
      session.model = nextProfile.default.model;

      const path = await saveProfilesConfig(manager.toConfig());
      ctx.write(
        `Saved profile "${profileName}" to ${formatPath(path)}:\n` +
          formatProfileTiers(nextProfile).join("\n"),
      );

      if (profileName !== manager.defaultProfile) {
        const answer = (
          await ctx.ask(
            `Set "${profileName}" as the default profile for mcp? [y/N] `,
          )
        )
          .trim()
          .toLowerCase();
        if (answer === "y" || answer === "yes") {
          manager.defaultProfile = profileName;
          await saveProfilesConfig(manager.toConfig());
          ctx.write(
            `Updated default profile in ${formatPath(path)} to "${profileName}".`,
          );
        }
      }
      return;
    }

    // Switch to named profile: /profile <id>
    const targetName = normalizeProfileName(trimmed);
    let targetProfile: ModelProfile | undefined;
    let canUseMemory = true;
    try {
      const latestConfig = parseProfilesConfig(await readFile(filePath, "utf8"));
      targetProfile = latestConfig.profiles[targetName];
      canUseMemory = false;
      if (targetProfile) {
        manager.reload(latestConfig);
      }
    } catch (err) {
      ctx.write(
        `Warning: could not reload ${formatPath(filePath)}: ${(err as Error).message} Keeping previous profiles in memory.`,
      );
    }

    if (canUseMemory) {
      targetProfile = manager.profiles[targetName];
    }
    if (!targetProfile) {
      ctx.write(
        `Profile "${targetName}" not found. Run "/profile setup ${targetName}" or "/profile edit" to create it.`,
      );
      return;
    }
    manager.selectProfile(targetName);
    ctx.agent.refreshProfileInstructions();

    ctx.agent.model = targetProfile.default.model;
    const session = ctx.getSession();
    session.profile = targetName;
    session.model = targetProfile.default.model;

    ctx.write(
      `Switched to profile "${targetName}":\n` +
        formatProfileTiers(targetProfile).join("\n"),
    );

    if (ctx.ask && targetName !== manager.defaultProfile) {
      const answer = (
        await ctx.ask(
          `Set "${targetName}" as the default profile for mcp? [y/N] `,
        )
      )
        .trim()
        .toLowerCase();
      if (answer === "y" || answer === "yes") {
        manager.defaultProfile = targetName;
        const path = await saveProfilesConfig(manager.toConfig());
        ctx.write(
          `Updated default profile in ${formatPath(path)} to "${targetName}".`,
        );
      }
    }
  },
};
