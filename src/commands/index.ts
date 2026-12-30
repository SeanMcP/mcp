import type { Skill } from "../config/types.ts";
import { modelCommand, thinkingCommand } from "./model.ts";
import { profileCommand } from "./profile.ts";
import { quickCommand } from "./quick.ts";
import { safetyCommand } from "./safety.ts";
import { memoryCommand, rememberCommand } from "./memory.ts";
import { toolsCommand, skillsCommand, mcpCommand } from "./tools.ts";
import {
  cdCommand,
  clearCommand,
  compactCommand,
  exitCommand,
  newSessionCommand,
  privateSessionCommand,
  reloadCommand,
  resumeCommand,
  sessionsCommand,
  usageCommand,
} from "./session.ts";
import {
  registerSkillCommands,
  SlashCommandRegistry,
  type SlashCommand,
} from "./registry.ts";

function helpCommand(registry: SlashCommandRegistry): SlashCommand {
  return {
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
  };
}

export function createDefaultCommandRegistry(
  skills: readonly Skill[] = [],
): SlashCommandRegistry {
  const registry = new SlashCommandRegistry();
  for (const command of [
    helpCommand(registry),
    cdCommand,
    modelCommand,
    thinkingCommand,
    compactCommand,
    usageCommand,
    safetyCommand,
    profileCommand,
    quickCommand,
    memoryCommand,
    rememberCommand,
    skillsCommand,
    toolsCommand,
    sessionsCommand,
    resumeCommand,
    mcpCommand,
    newSessionCommand,
    privateSessionCommand,
    clearCommand,
    reloadCommand,
    exitCommand,
  ]) {
    registry.register(command);
  }
  registerSkillCommands(registry, skills);
  return registry;
}
