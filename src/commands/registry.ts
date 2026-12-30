import { readFile } from "node:fs/promises";
import type { Agent } from "../core/agent.ts";
import type { Skill } from "../config/types.ts";
import type { SessionData, SessionStore } from "../core/session.ts";
import type { McpServerStatus } from "../tools/mcp-client.ts";
import type { MemoryProposal, MemoryScopeDecision } from "../tools/types.ts";

/** Returns the option at a 1-based number like "2", or the answer itself. */
export function pickByNumber(answer: string, options: readonly string[]): string {
  const n = Number(answer);
  return /^\d+$/.test(answer) && n >= 1 && n <= options.length
    ? options[n - 1]
    : answer;
}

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
  runInTerminal?: (fn: () => Promise<void>) => Promise<void>;
  runPrompt?: (prompt: string) => void | Promise<void>;
  runQuick?: (prompt: string) => void | Promise<void>;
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
