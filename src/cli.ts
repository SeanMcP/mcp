#!/usr/bin/env node
import { realpathSync } from "node:fs";
import { spawn } from "node:child_process";
import { pathToFileURL } from "node:url";
import { loadAgentsContext, resolveApiKey } from "./config/agents-dir.ts";
import { createDefaultCommandRegistry } from "./commands/index.ts";
import { Agent } from "./core/agent.ts";
import { MemoryStore } from "./core/memory.ts";
import { loadProfilesConfig, ProfileManager } from "./core/profiles.ts";
import { SafetyEvaluator } from "./core/safety.ts";
import { SessionStore, type SessionData } from "./core/session.ts";
import { createSubagentTool } from "./core/subagent.ts";
import { ProviderRegistry, type ReasoningEffort } from "./providers/index.ts";
import { createBuiltinTools } from "./tools/builtins.ts";
import { loadCustomTools } from "./tools/custom-loader.ts";
import { loadMcpServerTools } from "./tools/mcp-client.ts";
import { ToolRegistry } from "./tools/registry.ts";
import { VERSION } from "./version.ts";
import {
  promptSessionSelection,
  runInteractive,
  runOneShot,
} from "./ui/terminal.ts";

export interface CliArgs {
  prompt?: string;
  quick: boolean;
  model?: string;
  profile?: string;
  provider?: string;
  thinking?: ReasoningEffort;
  safetyModel?: string;
  resume?: string;
  newSession: boolean;
  noSafety: boolean;
  raw: boolean;
  verbose: boolean;
  help: boolean;
  version: boolean;
}

const VALID_THINKING: ReadonlySet<string> = new Set([
  "off",
  "low",
  "medium",
  "high",
  "xhigh",
]);

export function parseArgs(argv: string[]): CliArgs {
  const result: CliArgs = {
    quick: false,
    newSession: false,
    noSafety: false,
    raw: false,
    verbose: false,
    help: false,
    version: false,
  };
  const positional: string[] = [];

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "-h" || arg === "--help") {
      result.help = true;
    } else if (arg === "-v" || arg === "--version") {
      result.version = true;
    } else if (arg === "-q" || arg === "--quick") {
      result.quick = true;
    } else if (arg === "--no-safety" || arg === "--yolo") {
      result.noSafety = true;
    } else if (arg === "--new") {
      result.newSession = true;
    } else if (arg === "--raw") {
      result.raw = true;
    } else if (arg === "--verbose") {
      result.verbose = true;
    } else if ((arg === "-r" || arg === "--resume") && argv[i + 1]) {
      result.resume = argv[++i];
    } else if ((arg === "-m" || arg === "--model") && argv[i + 1]) {
      result.model = argv[++i];
    } else if (arg === "--profile" && argv[i + 1]) {
      result.profile = argv[++i];
    } else if ((arg === "-p" || arg === "--provider") && argv[i + 1]) {
      result.provider = argv[++i];
    } else if (arg === "--thinking" && argv[i + 1]) {
      const level = argv[++i].toLowerCase();
      if (VALID_THINKING.has(level)) {
        result.thinking = level as ReasoningEffort;
      }
    } else if (arg === "--safety-model" && argv[i + 1]) {
      result.safetyModel = argv[++i];
    } else if (!arg.startsWith("-")) {
      positional.push(arg);
    }
  }

  if (positional.length > 0) {
    result.prompt = positional.join(" ");
  }
  return result;
}

function printHelp(): void {
  console.log(`mcp — simple, extendable terminal coding harness

Usage:
  mcp                         Start interactive session
  mcp "<prompt>"              Run a single prompt and exit
  mcp -q "<prompt>"           Run a quick tool-less prompt with the profile's lowest model
  echo "<prompt>" | mcp       Run from piped stdin

Options:
  -q, --quick                 Run a quick one-off prompt using the profile's lowest model (no tools)
  --profile <id>              Start with a named profile from ~/.mcp/profiles.json
  -m, --model <id>            Override model for this session (detaches from named profile)
  -p, --provider <name>       Override provider (default: openrouter)
  --thinking <level>          Reasoning effort: off|low|medium|high|xhigh (default: low)
  -r, --resume <id|latest>    Resume a saved session by ID, prefix, or "latest"
  --new                       Skip the startup session picker and start a new session
  --safety-model <id>         Override safety decision model
  --no-safety, --yolo         Disable safety decision model checks
  --raw                       Disable Markdown rendering and print raw response text
  --verbose                   Show every tool call and subagent progress update
  -v, --version               Print version
  -h, --help                  Show this help

Sessions (~/.mcp/sessions/):
  Starting \`mcp\` interactively offers to resume one of the 5 most recent sessions or start new.

Memory (~/.mcp/memories/):
  Mapped per directory (with subdirectory inheritance). Loaded at session start.

Configuration (~/.agents/):
  ~/.agents/settings.json     Default provider, model, safetyModel, safetyConfidenceThreshold
  ~/.agents/auth.json         API keys (falls back to env OPENROUTER_API_KEY and ~/.pi/agent/auth.json)
  ~/.agents/AGENTS.md         Global instructions (layered with ./AGENTS.md)
  ~/.agents/skills/*/SKILL.md Skills discovered automatically
  ~/.agents/mcp.json          Stdio or HTTP MCP server definitions
  ~/.agents/tools/*.ts        Drop-in custom tool modules`);
}

export function combinePromptAndStdin(
  prompt?: string,
  stdin?: string,
): string | undefined {
  if (!prompt) return stdin?.trim() ? stdin : undefined;
  if (!stdin?.trim()) return prompt;
  return `${prompt}\n\nThe following context was provided on stdin:\n\n${stdin}`;
}

async function readStdinIfPiped(): Promise<string | undefined> {
  if (process.stdin.isTTY) return undefined;
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  const text = Buffer.concat(chunks).toString("utf8").trim();
  return text || undefined;
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) {
    printHelp();
    return;
  }
  if (args.version) {
    console.log(`mcp ${VERSION}`);
    return;
  }

  const context = await loadAgentsContext({ cwd: process.cwd() });
  const providerName = args.provider ?? context.settings.defaultProvider;
  const modelName = args.model ?? context.settings.defaultModel;
  const thinkingLevel = args.thinking ?? context.settings.defaultThinking;
  const safetyModel = args.safetyModel ?? context.settings.safetyModel;
  const safetyEnabled = args.noSafety ? false : context.settings.safetyEnabled;

  const apiKey = await resolveApiKey(providerName);
  if (!apiKey) {
    console.error(
      `Missing API key for provider "${providerName}".\n` +
        `Set ${providerName.toUpperCase()}_API_KEY or add it to ~/.agents/auth.json (or ~/.pi/agent/auth.json).`,
    );
    process.exit(1);
  }

  const providers = new ProviderRegistry();
  const provider = providers.create(providerName, {
    apiKey,
    baseUrl: context.settings.providerBaseUrls?.[providerName],
  });

  const tools = new ToolRegistry();
  tools.registerAll(createBuiltinTools());

  const customTools = await loadCustomTools(context.customToolPaths, (warn) =>
    console.error(`[warn] ${warn}`),
  );
  tools.registerAll(customTools);

  let {
    tools: mcpTools,
    clients: mcpClients,
    statuses: mcpStatuses,
  } = args.quick
    ? { tools: [], clients: [], statuses: [] }
    : await loadMcpServerTools(
        context.mcpServers,
        (warn) => console.error(`[warn] ${warn}`),
      );
  tools.registerAll(mcpTools);

  const cleanup = () => {
    for (const client of mcpClients) client.close();
  };
  process.on("exit", cleanup);

  const reloadMcp = async () => {
    for (const client of mcpClients) client.close();
    tools.unregisterBySource("mcp");
    const refreshed = await loadAgentsContext({ cwd: context.cwd });
    context.mcpServers = refreshed.mcpServers;
    const loaded = await loadMcpServerTools(
      context.mcpServers,
      (warn) => console.error(`[warn] ${warn}`),
    );
    mcpTools = loaded.tools;
    mcpClients = loaded.clients;
    mcpStatuses = loaded.statuses;
    tools.registerAll(mcpTools);
    return mcpStatuses;
  };

  const safety = new SafetyEvaluator({
    provider,
    model: safetyModel,
    confidenceThreshold: context.settings.safetyConfidenceThreshold,
    enabled: safetyEnabled,
  });

  const { config: profilesConfig } = await loadProfilesConfig({
    fallbackModel: context.settings.defaultModel,
    routerModel: safetyModel,
    createIfMissing: true,
  });
  const profiles = new ProfileManager({
    providerClient: provider,
    routerModel: safetyModel,
    config: profilesConfig,
    activeProfile: args.model ? null : undefined,
  });

  if (args.profile && !args.model) {
    const selected = profiles.selectProfile(args.profile);
    if (!selected) {
      console.error(
        `Profile "${args.profile}" not found in ~/.mcp/profiles.json. Available: ${Object.keys(profiles.profiles).join(", ")}`,
      );
      cleanup();
      process.exit(1);
    }
  }

  const initialModel = args.model
    ? args.model
    : (profiles.getActiveProfile()?.default.model ?? modelName);

  const memoryStore = new MemoryStore();
  const inheritedMemories = await memoryStore.listInherited(context.cwd);

  const agent = new Agent({
    provider,
    model: initialModel,
    context,
    tools,
    safety,
    profiles,
    memoryStore,
    reasoningEffort: thinkingLevel,
  });
  if (inheritedMemories.length > 0) {
    agent.loadMemories(inheritedMemories);
  }
  tools.register(createSubagentTool({ parent: agent }));

  const sessionStore = new SessionStore();
  const pipedInput = await readStdinIfPiped();
  const oneShotPrompt = combinePromptAndStdin(args.prompt, pipedInput);

  if (args.quick && !oneShotPrompt) {
    console.error("Usage: mcp -q \"<prompt>\" (or pipe input via stdin)");
    cleanup();
    process.exit(1);
  }

  let session: SessionData | null = null;
  let resumed = false;

  if (args.resume) {
    session = await sessionStore.load(args.resume);
    if (!session) {
      console.error(
        `Session "${args.resume}" not found in ${sessionStore.sessionsDir}.`,
      );
      cleanup();
      process.exit(1);
    }
    resumed = true;
  } else if (!oneShotPrompt && !args.newSession) {
    session = await promptSessionSelection(sessionStore);
    if (session) resumed = true;
  }

  if (session) {
    agent.loadMessages(session.messages);
    if (!args.model && !args.profile) {
      if (session.profile) {
        const restored = profiles.restoreSession(session.profile, session.model);
        if (restored) {
          agent.model = session.model || restored.default.model;
        } else if (session.model) {
          profiles.clearActiveProfile();
          agent.model = session.model;
        }
      } else if (session.model) {
        profiles.clearActiveProfile();
        agent.model = session.model;
      }
    }
  } else {
    session = sessionStore.create({
      cwd: context.cwd,
      provider: providerName,
      model: agent.model,
      profile: profiles.activeProfileName ?? undefined,
    });
  }

  try {
    if (oneShotPrompt) {
      await runOneShot(agent, oneShotPrompt, sessionStore, session, {
        raw: args.raw,
        verbose: args.verbose,
        quick: args.quick,
      });
    } else {
      const commands = createDefaultCommandRegistry(context.skills);
      const reloadSessionId = await runInteractive(agent, {
        commands,
        sessionStore,
        session,
        resumed,
        mcpServerCount: mcpClients.length,
        raw: args.raw,
        verbose: args.verbose,
        getMcpStatuses: () => mcpStatuses,
        reloadMcp,
      });

      if (reloadSessionId) {
        cleanup();
        await spawnReloadedProcess(reloadSessionId, {
          ...args,
          model: agent.profiles?.activeProfileName ? undefined : agent.model,
          profile: agent.profiles?.activeProfileName ?? undefined,
          thinking: agent.reasoningEffort,
          safetyModel: agent.safety.model,
          noSafety: !agent.safety.enabled,
        });
      }
    }
  } finally {
    cleanup();
  }
}

export function buildReloadArgs(args: CliArgs, sessionId: string): string[] {
  const next: string[] = [];
  if (args.profile) next.push("--profile", args.profile);
  if (args.model) next.push("--model", args.model);
  if (args.provider) next.push("--provider", args.provider);
  if (args.thinking) next.push("--thinking", args.thinking);
  if (args.safetyModel) next.push("--safety-model", args.safetyModel);
  if (args.noSafety) next.push("--no-safety");
  if (args.raw) next.push("--raw");
  if (args.verbose) next.push("--verbose");
  next.push("--resume", sessionId);
  return next;
}

async function spawnReloadedProcess(
  sessionId: string,
  args: CliArgs,
): Promise<never> {
  process.stdin.pause();
  const entry = process.argv[1];
  const childArgs = [entry, ...buildReloadArgs(args, sessionId)];
  const code = await new Promise<number>((resolve, reject) => {
    const child = spawn(process.execPath, childArgs, {
      stdio: "inherit",
      env: process.env,
    });
    child.on("error", reject);
    child.on("exit", (exitCode, signal) => {
      if (signal) {
        process.kill(process.pid, signal);
        return;
      }
      resolve(exitCode ?? 0);
    });
  });
  process.exit(code);
}

const isMain = (() => {
  if (!process.argv[1]) return false;
  try {
    return import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href;
  } catch {
    return import.meta.url === pathToFileURL(process.argv[1]).href;
  }
})();

if (isMain) {
  main().catch((err) => {
    console.error(`Fatal error: ${(err as Error).message}`);
    process.exit(1);
  });
}
