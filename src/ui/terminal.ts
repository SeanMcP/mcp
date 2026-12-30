import { spawn } from "node:child_process";
import { createInterface } from "node:readline/promises";
import { saveQuickSession } from "../commands/quick.ts";
import type { SlashCommandRegistry } from "../commands/registry.ts";
import type { Agent, AgentHooks, ApprovalDecision } from "../core/agent.ts";
import {
  formatSessionLine,
  type SessionData,
  type SessionStore,
} from "../core/session.ts";
import type { ImageAttachment, Usage } from "../providers/types.ts";
import type {
  MemoryProposal,
  MemoryScopeDecision,
} from "../tools/types.ts";
import { createAtCompleter, getSlashCompletions } from "./completer.ts";
import { formatUnifiedDiff } from "./diff.ts";
import { getGitFooterSummary } from "./git.ts";
import {
  createInteractivePrompt,
  type InteractivePrompt,
  type PromptInput,
  type PromptOutput,
} from "./input.ts";
import { StreamingMarkdownRenderer } from "./markdown.ts";
import { formatPath, shortenHomeInText } from "./path.ts";
import { ThinkingSpinner } from "./spinner.ts";
import { ThinkingDisplay } from "./thinking.ts";
import type { ThinkingDisplayMode } from "../config/types.ts";
import type { McpServerStatus } from "../tools/mcp-client.ts";
import { ANSI } from "./ansi.ts";

const useColor = Boolean(process.stdout.isTTY && !process.env.NO_COLOR);

function paint(code: string, text: string): string {
  return useColor ? `${code}${text}${ANSI.reset}` : text;
}

const MCP_ASCII_ART = [
  " ████  ████    █████   ██████ ",
  "██  ████  ██  ██   ██  ██   ██",
  "██   ██   ██  ██       ██   ██",
  "██   ██   ██  ██   ██  ██   ██",
  "██   ██   ██   █████   ██████ ",
  "                       ██     ",
  "                       ██     ",
];

export function renderAsciiArt(columns = process.stdout.columns ?? 80): string[] {
  const width = Math.max(20, columns);
  const artWidth = MCP_ASCII_ART[0]?.length ?? 27;

  if (width < artWidth + 2) {
    return [paint(ANSI.bold + ANSI.cyan, "mcp")];
  }

  const pad = " ".repeat(Math.floor((width - artWidth) / 2));
  const rule = paint(ANSI.dim, "─".repeat(width));
  return [
    rule,
    "",
    ...MCP_ASCII_ART.map((line) => `${pad}${paint(ANSI.bold + ANSI.cyan, line)}`),
    "",
    rule,
  ];
}

export function printBanner(
  agent: Agent,
  mcpServerCount: number,
  session: SessionData,
  resumed: boolean,
): void {
  const { context } = agent;
  const header = paint(ANSI.bold + ANSI.cyan, "mcp");
  const modelInfo = `${agent.provider.name}/${agent.model}`;
  const thinkingInfo = `thinking: ${agent.getEffectiveReasoningEffort() ?? "default"}`;
  const safetyInfo = agent.safety.enabled
    ? `safety: ${agent.safety.model} (>=${agent.safety.confidenceThreshold})`
    : "safety: off";
  const profileInfo = agent.profiles?.activeProfileName
    ? ` · profile: ${agent.profiles.activeProfileName}`
    : "";

  const stats = [
    `${context.skills.length} skills`,
    `${agent.tools.list().length} tools`,
    ...(mcpServerCount > 0
      ? [`${mcpServerCount} mcp server${mcpServerCount === 1 ? "" : "s"} (connecting)`]
      : []),
    ...(context.instructions.length > 0
      ? [`${context.instructions.length} AGENTS.md`]
      : []),
  ].join(" · ");

  const sessionLabel = resumed
    ? `session: ${session.id} (resumed: "${session.title}")`
    : `session: ${session.id} (new)`;

  if (!resumed) {
    if (process.stdout.isTTY) {
      process.stdout.write("\x1b[2J\x1b[H");
    }
    for (const line of renderAsciiArt()) {
      console.log(line);
    }
    console.log("");
  }

  console.log(`${header}  ${paint(ANSI.dim, modelInfo)}`);
  console.log(paint(ANSI.dim, `cwd: ${formatPath(context.cwd)}`));
  console.log(paint(ANSI.dim, sessionLabel));
  console.log(
    paint(ANSI.dim, `${stats} · ${thinkingInfo} · ${safetyInfo}${profileInfo}`),
  );
  console.log(
    paint(
      ANSI.dim,
      `Paste text/image paths directly, Ctrl+V for clipboard image, /help for commands, Ctrl+C to cancel/exit.\n`,
    ),
  );

  if (resumed && session.messages.length > 0) {
    const recentChat = session.messages
      .filter(
        (m) =>
          (m.role === "user" || m.role === "assistant") &&
          (m.content.trim().length > 0 ||
            (m.role === "user" && (m.images?.length ?? 0) > 0)),
      )
      .slice(-4);
    if (recentChat.length > 0) {
      console.log(paint(ANSI.dim, "── Recent messages ──"));
      for (const msg of recentChat) {
        const prefix =
          msg.role === "user"
            ? paint(ANSI.magenta, "›")
            : paint(ANSI.cyan, "●");
        const single = msg.content.replace(/\s+/g, " ").trim();
        const imgTag =
          msg.role === "user" && msg.images && msg.images.length > 0
            ? `[+${msg.images.length} image${msg.images.length === 1 ? "" : "s"}] `
            : "";
        const combined = `${imgTag}${single}`.trim();
        const snippet =
          combined.length > 120 ? `${combined.slice(0, 119)}…` : combined;
        console.log(`${prefix} ${paint(ANSI.dim, snippet)}`);
      }
      console.log("");
    }
  }
}

export async function promptSessionSelection(
  store: SessionStore,
): Promise<SessionData | null> {
  if (!process.stdin.isTTY) return null;
  const recent = await store.listRecent(5);
  if (recent.length === 0) return null;

  console.log(paint(ANSI.bold + ANSI.cyan, "Recent sessions:"));
  console.log(
    `  ${paint(ANSI.bold, "[0]")} Start a new session ${paint(ANSI.dim, "(default)")}`,
  );
  recent.forEach((s, idx) => {
    console.log(
      `  ${paint(ANSI.bold, `[${idx + 1}]`)} ${formatSessionLine(s)}`,
    );
  });

  const rl = createInterface({
    input: process.stdin,
    output: process.stdout,
    terminal: true,
  });

  try {
    const answer = (
      await rl.question(
        `\n${paint(ANSI.magenta, "?")} Resume session [0-${recent.length}] ${paint(ANSI.dim, "(Enter for new)")}: `,
      )
    )
      .trim()
      .toLowerCase();
    console.log("");

    if (!answer || answer === "0" || answer === "n" || answer === "new") {
      return null;
    }

    const num = Number(answer);
    if (Number.isInteger(num) && num >= 1 && num <= recent.length) {
      return await store.load(recent[num - 1].id);
    }

    const byId = await store.load(answer);
    if (byId) return byId;

    console.log(
      paint(
        ANSI.yellow,
        `Unrecognized selection "${answer}"; starting a new session.\n`,
      ),
    );
    return null;
  } catch {
    return null;
  } finally {
    rl.close();
  }
}

export function formatToolPreview(output: string, name?: string): string {
  const lines = output.split("\n").filter((l) => l.trim().length > 0);
  if (lines.length === 0) return "(no output)";

  if (name === "read") {
    const m = lines[0]?.match(/\(lines (\d+)-(\d+) of (\d+)\)$/);
    if (m) return `lines ${m[1]}-${m[2]} of ${m[3]}`;
  }

  const first = shortenHomeInText(lines[0]!.trim());
  return first.length > 80 ? `${first.slice(0, 80)}…` : first;
}

function formatMemoryPreview(content: string): string {
  const lines = content.split("\n").slice(0, 5);
  const body = lines.map((l) => `    ${l}`).join("\n");
  return content.split("\n").length > 5 ? `${body}\n    …` : body;
}

async function promptMemoryScope(
  proposal: MemoryProposal,
  askLine: (question: string) => Promise<string>,
): Promise<MemoryScopeDecision> {
  console.log(
    `\n${paint(ANSI.cyan, "◆")} ${paint(ANSI.bold, `Save memory "${proposal.name}.md"`)}`,
  );
  if (proposal.reason) {
    console.log(paint(ANSI.dim, `  Reason: ${proposal.reason}`));
  }
  console.log(paint(ANSI.dim, formatMemoryPreview(proposal.content)));
  console.log(`  ${paint(ANSI.bold, "[1]")} Current directory ${paint(ANSI.dim, `(${formatPath(proposal.cwd)})`)}`);
  proposal.parentDirs.forEach((dir, idx) => {
    console.log(`  ${paint(ANSI.bold, `[${idx + 2}]`)} Parent directory ${paint(ANSI.dim, `(${formatPath(dir)})`)}`);
  });
  console.log(`  ${paint(ANSI.bold, "[g]")} Global ${paint(ANSI.dim, "(all directories)")}`);
  console.log(`  ${paint(ANSI.bold, "[s]")} Skip ${paint(ANSI.dim, "(default)")}`);

  const maxNum = 1 + proposal.parentDirs.length;
  const answer = (
    await askLine(
      `${paint(ANSI.yellow, "?")} Where should this memory be saved? ${paint(ANSI.dim, `[1-${maxNum}/g/s]`)} `,
    )
  )
    .trim()
    .toLowerCase();

  if (!answer || answer === "s" || answer === "skip" || answer === "n" || answer === "no") {
    return { scope: "skip" };
  }
  if (answer === "g" || answer === "global") {
    return { scope: "global" };
  }
  const num = Number(answer);
  if (num === 1) {
    return { scope: "dir", dirPath: proposal.cwd };
  }
  if (Number.isInteger(num) && num >= 2 && num <= maxNum) {
    return { scope: "dir", dirPath: proposal.parentDirs[num - 2] };
  }
  return { scope: "skip" };
}

function formatUsageFooter(usage: Usage): string {
  const parts: string[] = [];
  if (typeof usage.promptTokens === "number") {
    parts.push(`${usage.promptTokens.toLocaleString()} in`);
  }
  if (typeof usage.completionTokens === "number") {
    parts.push(`${usage.completionTokens.toLocaleString()} out`);
  }
  if (typeof usage.cost === "number" && usage.cost > 0) {
    parts.push(`$${usage.cost.toFixed(4)}`);
  }
  return parts.length > 0 ? `tokens: ${parts.join(" · ")}` : "";
}

export function runShellEscape(command: string, cwd: string): Promise<number> {
  return new Promise((resolve) => {
    const child = spawn(command, {
      cwd,
      shell: true,
      stdio: "inherit",
      env: process.env,
    });
    child.on("error", (err) => {
      console.error(`${paint(ANSI.red, "Shell error:")} ${err.message}`);
      resolve(1);
    });
    child.on("close", (code) => {
      resolve(code ?? 0);
    });
  });
}

const COMPACT_TOOLS = new Set(["read", "grep", "glob", "load_skill"]);

function formatCompactTools(tools: string[]): string {
  const counts = new Map<string, number>();
  for (const name of tools) {
    counts.set(name, (counts.get(name) ?? 0) + 1);
  }
  const breakdown = [...counts]
    .map(([name, count]) => `${name} ${count}`)
    .join(" · ");
  return `✓ ${tools.length} call${tools.length === 1 ? "" : "s"} · ${breakdown}`;
}

export function createTurnHooks(
  askApproval: (prompt: string) => Promise<ApprovalDecision>,
  askMemoryScope?: (proposal: MemoryProposal) => Promise<MemoryScopeDecision>,
  options: {
    renderMarkdown?: boolean;
    showSpinner?: boolean;
    thinkingDisplay?: ThinkingDisplayMode;
    verbose?: boolean;
    output?: InteractivePrompt;
    columns?: number;
  } = {},
): { hooks: AgentHooks; finishStreamLine: () => void; resetStream: () => void } {
  const isTTY = options.showSpinner ?? Boolean(process.stdout.isTTY);
  const verbose = options.verbose ?? false;
  const columns = options.columns ?? process.stdout.columns ?? 80;
  const coordinated = options.output;
  const write = (text: string) => {
    if (coordinated) coordinated.write(text);
    else process.stdout.write(text);
  };
  const writeLine = (text = "") => {
    if (coordinated) coordinated.writeAbove(text);
    else console.log(text);
  };

  const renderer = new StreamingMarkdownRenderer({
    write,
    color: useColor,
    columns,
    enabled: options.renderMarkdown ?? useColor,
  });

  const spinner = new ThinkingSpinner({
    write,
    liveWrite: coordinated ? (text) => coordinated.writeStatus(text) : undefined,
    liveClear: coordinated ? () => coordinated.clearStatus() : undefined,
    isTTY,
    color: useColor,
    columns,
  });

  const thinking = new ThinkingDisplay({
    write,
    liveWrite: coordinated ? (text) => coordinated.writeStatus(text) : undefined,
    liveClear: coordinated ? () => coordinated.clearStatus() : undefined,
    mode: options.thinkingDisplay ?? "compact",
    isTTY,
    color: useColor,
    columns,
  });

  let lastUsage: Usage | undefined;
  let activeTool: {
    name: string;
    summary: string;
    warned: boolean;
    started: boolean;
  } | null = null;
  let compactTools: string[] = [];

  const flushCompactTools = () => {
    if (compactTools.length === 0) return;
    writeLine(paint(ANSI.green, formatCompactTools(compactTools)));
    compactTools = [];
  };

  const ensureNewline = (flushTools = true) => {
    spinner.stop();
    thinking.finish();
    if (flushTools) flushCompactTools();
    renderer.flush();
    if (renderer.hasOutput && !renderer.endedWithNewline) {
      write("\n");
      renderer.endedWithNewline = true;
    }
    coordinated?.flush();
  };

  const hooks: AgentHooks = {
    onModelRouted(decision) {
      if (decision.changed) {
        ensureNewline();
        const verb = decision.previousTier ? "escalated" : "route";
        const reasonPart = decision.reason ? ` — ${decision.reason}` : "";
        writeLine(
          paint(
            ANSI.dim,
            `${verb} → ${decision.model} (${decision.tier})${reasonPart}`,
          ),
        );
      }
    },
    onThinkingStart() {
      ensureNewline();
      spinner.start("Thinking...");
    },
    onReasoningDelta(delta) {
      spinner.stop();
      thinking.push(delta);
    },
    onTextDelta(delta) {
      spinner.stop();
      thinking.finish();
      flushCompactTools();
      renderer.push(delta);
    },
    onToolStart({ name, summary }) {
      ensureNewline(!COMPACT_TOOLS.has(name));
      const displaySummary = shortenHomeInText(summary);
      const showStart = verbose || name === "bash" || name === "subagent";
      activeTool = {
        name,
        summary: displaySummary,
        warned: false,
        started: !isTTY && showStart,
      };
      if (isTTY) {
        spinner.start(displaySummary ? `${name} ${displaySummary}` : `Running ${name}...`);
      } else if (showStart) {
        writeLine(
          `${paint(ANSI.cyan, "▶")} ${paint(ANSI.bold, name)} ${paint(ANSI.dim, displaySummary)}`,
        );
      }
    },
    onSafetyAssessment({ assessment }) {
      if (assessment.action === "allow") {
        // Stay quiet when safety approves without issue.
        return;
      }
      ensureNewline();
      spinner.stop();
      const pct = Math.round(assessment.confidence * 100);
      if (activeTool && !activeTool.warned && isTTY) {
        activeTool.warned = true;
        writeLine(
          `${paint(ANSI.cyan, "▶")} ${paint(ANSI.bold, activeTool.name)} ${paint(ANSI.dim, activeTool.summary)}`,
        );
      }
      writeLine(
        paint(
          ANSI.yellow,
          `  ⚠ safety: ${assessment.risk} (${pct}% confidence) — ${assessment.reason}`,
        ),
      );
      spinner.start("Running tool...");
    },
    async onApprovalRequest({ name, summary, diff }) {
      ensureNewline();
      spinner.stop();
      const displaySummary = shortenHomeInText(summary);
      if (diff) {
        writeLine(formatUnifiedDiff(diff, { color: useColor }));
      }
      const decision = await askApproval(
        `${paint(ANSI.yellow, `?`)} Allow ${paint(ANSI.bold, name)} (${displaySummary})? ${paint(ANSI.dim, "[y/N/a(lways)]")} `,
      );
      if (decision !== "deny") {
        spinner.start(displaySummary ? `${name} ${displaySummary}` : `Running ${name}...`);
      }
      return decision;
    },
    ...(askMemoryScope
      ? {
          async onMemoryScopeRequest(proposal: MemoryProposal) {
            ensureNewline();
            return askMemoryScope(proposal);
          },
        }
      : {}),
    onSubagentProgress({ role, message }) {
      const displayMessage = shortenHomeInText(message).trim();
      if (verbose) {
        spinner.stop();
        writeLine(paint(ANSI.dim, `  ↳ [${role}] ${displayMessage}`));
      }
      spinner.start(`Running ${role}${displayMessage ? ` · ${displayMessage}` : "..."}`);
    },
    onToolEnd({ name, summary: toolSummary, result }) {
      spinner.stop();
      const summary = shortenHomeInText(toolSummary);
      const compact =
        !verbose &&
        !result.isError &&
        !result.diff &&
        COMPACT_TOOLS.has(name);

      if (compact) {
        compactTools.push(name);
        activeTool = null;
        return;
      }

      ensureNewline();
      const icon = result.isError
        ? paint(ANSI.red, "✗")
        : paint(ANSI.green, "✓");
      const summaryPart = summary ? ` ${paint(ANSI.dim, summary)}` : "";

      if (name === "subagent" && !result.isError) {
        const [stats, ...responseLines] = result.output.split("\n");
        const displayStats = stats?.replace(/^\[|\]$/g, "") || "completed";
        writeLine(
          `${icon} ${paint(ANSI.bold, name)}${summaryPart} ${paint(ANSI.dim, `— ${displayStats}`)}`,
        );
        if (responseLines.length > 0) {
          writeLine(responseLines.join("\n").trim());
        }
      } else if (isTTY && (!activeTool || !activeTool.warned)) {
        const preview = formatToolPreview(result.output, name);
        const previewPart = preview ? ` ${paint(ANSI.dim, `— ${preview}`)}` : "";
        writeLine(`${icon} ${paint(ANSI.bold, name)}${summaryPart}${previewPart}`);
      } else if (activeTool?.started || verbose) {
        const preview = formatToolPreview(result.output, name);
        writeLine(`  ${icon} ${paint(ANSI.dim, preview)}`);
      } else {
        const preview = formatToolPreview(result.output, name);
        const previewPart = preview ? ` ${paint(ANSI.dim, `— ${preview}`)}` : "";
        writeLine(`${icon} ${paint(ANSI.bold, name)}${summaryPart}${previewPart}`);
      }
      activeTool = null;
      if (result.diff) {
        writeLine(formatUnifiedDiff(result.diff, { color: useColor }));
      }
    },
    onTurnComplete({ usage }) {
      if (usage) lastUsage = usage;
    },
  };

  return {
    hooks,
    finishStreamLine() {
      ensureNewline();
      if (lastUsage) {
        const footer = formatUsageFooter(lastUsage);
        if (footer) writeLine(paint(ANSI.dim, footer));
      }
      if (renderer.hasOutput || lastUsage) write("\n");
    },
    resetStream() {
      ensureNewline();
      thinking.reset();
      activeTool = null;
      renderer.reset();
    },
  };
}

function parseApproval(answer: string): ApprovalDecision {
  const a = answer.trim().toLowerCase();
  if (a === "y" || a === "yes") return "allow";
  if (a === "a" || a === "always") return "always";
  return "deny";
}

async function persistSession(
  store: SessionStore,
  session: SessionData,
  agent: Agent,
  options: { force?: boolean } = {},
): Promise<void> {
  const messages = agent.getConversationMessages();
  if (messages.length === 0 && !options.force) return;
  session.messages = messages;
  session.model = agent.model;
  session.provider = agent.provider.name;
  session.profile = agent.profiles?.activeProfileName ?? undefined;
  await store.save(session);
}

export async function runOneShot(
  agent: Agent,
  prompt: string,
  sessionStore: SessionStore,
  session: SessionData,
  options: { raw?: boolean; verbose?: boolean; quick?: boolean } = {},
): Promise<void> {
  const rl = process.stdin.isTTY
    ? createInterface({ input: process.stdin, output: process.stdout })
    : null;

  const { hooks, finishStreamLine, resetStream } = createTurnHooks(
    async (question) => {
      if (!rl) {
        console.error(
          "Non-interactive mode: denying action that requires confirmation (re-run interactively or pass --no-safety).",
        );
        return "deny";
      }
      return parseApproval(await rl.question(question));
    },
    rl
      ? (proposal) => promptMemoryScope(proposal, (q) => rl.question(q))
      : undefined,
    {
      renderMarkdown: !options.raw && useColor,
      verbose: options.verbose,
      thinkingDisplay: agent.context.settings.thinkingDisplay,
    },
  );

  try {
    if (options.quick) {
      const result = await agent.runQuick(prompt, hooks);
      finishStreamLine();
      await saveQuickSession(sessionStore, agent, result, session);
    } else {
      await agent.runTurn(prompt, hooks);
      finishStreamLine();
    }
  } catch (err) {
    resetStream();
    throw err;
  } finally {
    if (!options.quick) {
      await persistSession(sessionStore, session, agent).catch(() => {});
    }
    rl?.close();
  }
}

export interface InteractiveOptions {
  commands: SlashCommandRegistry;
  sessionStore: SessionStore;
  session: SessionData;
  resumed: boolean;
  mcpServerCount: number;
  raw?: boolean;
  verbose?: boolean;
  getMcpStatuses?: () => McpServerStatus[];
  onMcpStatusChange?: (callback: () => void) => void;
  reloadMcp?: () => Promise<McpServerStatus[]>;
  input?: PromptInput;
  output?: PromptOutput;
  skipBanner?: boolean;
}

/** Runs the REPL. Returns the session ID to resume if the user ran /reload. */
export async function runInteractive(
  agent: Agent,
  options: InteractiveOptions,
): Promise<string | null> {
  const { commands, sessionStore, resumed, mcpServerCount } = options;
  let announcedMcpReady = mcpServerCount === 0;
  const initialSession = options.session;
  let activeSession = initialSession;
  const inputStream = options.input ?? process.stdin;
  const outputStream = options.output ?? process.stdout;
  if (!options.skipBanner) {
    printBanner(agent, mcpServerCount, activeSession, resumed);
  }

  const getModelIds = async (): Promise<string[]> => {
    if (!agent.provider.listModels) return [];
    try {
      const models = await agent.provider.listModels();
      return models.map((m) => m.id);
    } catch {
      return [];
    }
  };
  const completer = (line: string) =>
    createAtCompleter(agent.context.cwd, commands, {
      getModels: getModelIds,
      getProfiles: () => Object.keys(agent.profiles?.profiles ?? {}).sort(),
    })(
      line,
    );
  const suggest = (lineBeforeCursor: string) =>
    getSlashCompletions(commands, lineBeforeCursor);
  const promptHistory: string[] = initialSession.messages
    .filter((m): m is Extract<typeof m, { role: "user" }> => m.role === "user")
    .map((m) => m.content)
    .filter((c) => c.trim().length > 0 && !c.includes("\n"));

  const formatBaseFooter = (gitSummary: string | null): string => {
    const cwd = formatPath(agent.context.cwd);
    const location = gitSummary ? `${cwd} ${gitSummary}` : cwd;
    const profile = agent.profiles?.activeProfileName;
    const profilePart = profile ? `${profile} · ` : "";
    const slash = agent.model.indexOf("/");
    const model = slash === -1 ? agent.model : agent.model.slice(slash + 1);
    return `${location} · ${profilePart}${model} (${agent.getEffectiveReasoningEffort() ?? "default"})`;
  };

  let running = true;
  let reloading = false;
  let activeAbort: AbortController | null = null;
  // The prompt draws before git status is read, so the first footer leaves it out
  let baseFooter = formatBaseFooter(null);

  const formatFooter = (): string => {
    const mcpLoading = (options.getMcpStatuses?.() ?? []).some(
      (status) => status.connecting,
    );
    const queuedCount = persistentPrompt.queueLength;
    if (mcpLoading) {
      return `${baseFooter} · MCP connecting…`;
    }
    if (queuedCount > 0) {
      return `${baseFooter} · ${queuedCount} queued`;
    }
    if (activeAbort) {
      return `${baseFooter} · enter to queue`;
    }
    return baseFooter;
  };

  const cancelActiveTurn = () => {
    if (activeAbort) {
      persistentPrompt.clearQueued();
      activeAbort.abort();
      persistentPrompt.writeAbove(paint(ANSI.dim, "[cancelled]"));
    }
  };

  const persistentPrompt = createInteractivePrompt({
    prompt: `${paint(ANSI.bold + ANSI.magenta, "›")} `,
    input: inputStream,
    output: outputStream,
    completer,
    suggest,
    history: promptHistory,
    color: useColor,
    border: true,
    footer: formatFooter,
    onQueue: (result, queueLength) => {
      const rawSnippet =
        result.text.replace(/\s+/g, " ").trim() ||
        `[${result.images.length} image(s)]`;
      const snippet =
        rawSnippet.length > 70 ? `${rawSnippet.slice(0, 69)}…` : rawSnippet;
      persistentPrompt.writeAbove(
        paint(ANSI.dim, `[queued #${queueLength}: ${snippet}]`),
      );
    },
    onCancel: () => {
      cancelActiveTurn();
    },
  });

  const onSigintDuringTurn = () => {
    cancelActiveTurn();
  };
  process.on("SIGINT", onSigintDuringTurn);

  const rawAskInteractiveLine = async (
    question: string,
    lineCompleter?: (line: string) => [string[], string],
  ): Promise<string> => {
    const promptRl = createInterface({
      input: inputStream,
      output: outputStream,
      terminal: Boolean(inputStream.isTTY),
      ...(lineCompleter ? { completer: lineCompleter } : {}),
    });
    try {
      return await promptRl.question(question);
    } catch {
      return "";
    } finally {
      promptRl.close();
    }
  };

  const askInteractiveLine = async (
    question: string,
    lineCompleter?: (line: string) => [string[], string],
  ): Promise<string> => {
    persistentPrompt.suspend();
    try {
      return await rawAskInteractiveLine(question, lineCompleter);
    } finally {
      persistentPrompt.resume();
    }
  };

  const askMemoryScope = async (
    proposal: MemoryProposal,
  ): Promise<MemoryScopeDecision> => {
    persistentPrompt.suspend();
    try {
      return await promptMemoryScope(proposal, rawAskInteractiveLine);
    } finally {
      persistentPrompt.resume();
    }
  };

  const updateBaseFooter = async () => {
    baseFooter = formatBaseFooter(await getGitFooterSummary(agent.context.cwd));
    persistentPrompt.refresh();
  };

  /**
   * Runs one model turn with live output. `run` does the model call; normal
   * and quick turns differ only there and in how they save the session.
   */
  const runTurnWithHooks = async (
    run: (hooks: AgentHooks, signal: AbortSignal) => Promise<void>,
  ) => {
    activeAbort = new AbortController();
    persistentPrompt.setTurnActive(true);

    const { hooks, finishStreamLine, resetStream } = createTurnHooks(
      async (question) => parseApproval(await askInteractiveLine(question)),
      askMemoryScope,
      {
        renderMarkdown: !options.raw && useColor,
        verbose: options.verbose,
        showSpinner: Boolean(outputStream.isTTY),
        thinkingDisplay: agent.context.settings.thinkingDisplay,
        output: persistentPrompt,
        columns: outputStream.columns,
      },
    );

    try {
      await run(hooks, activeAbort.signal);
      finishStreamLine();
    } catch (err) {
      resetStream();
      const error = err as Error;
      if (error.name !== "AbortError") {
        persistentPrompt.writeAbove(`${paint(ANSI.red, "Error:")} ${error.message}\n`);
      }
    } finally {
      activeAbort = null;
      persistentPrompt.setTurnActive(false);
    }
  };

  const runAgentTurn = async (prompt: string, images: ImageAttachment[]) => {
    await runTurnWithHooks(async (hooks, signal) => {
      await agent.runTurn(prompt, hooks, signal, images.length > 0 ? images : undefined);
    });
    await persistSession(sessionStore, activeSession, agent).catch(() => {});
  };

  // Quick turns stay out of the session history, so they save separately
  const runQuickTurn = (prompt: string, images: ImageAttachment[]) =>
    runTurnWithHooks(async (hooks, signal) => {
      const result = await agent.runQuick(
        prompt,
        hooks,
        signal,
        images.length > 0 ? images : undefined,
      );
      await saveQuickSession(sessionStore, agent, result);
    });

  const announceMcpStatus = () => {
    const statuses = options.getMcpStatuses?.() ?? [];
    if (statuses.length === 0 || statuses.some((status) => status.connecting)) {
      persistentPrompt.refresh();
      return;
    }
    if (!announcedMcpReady) {
      announcedMcpReady = true;
      const connected = statuses.filter((status) => status.connected).length;
      persistentPrompt.writeAbove(
        paint(ANSI.dim, `MCP ready: ${connected}/${statuses.length} servers connected.\n`),
      );
    }
    persistentPrompt.refresh();
  };
  options.onMcpStatusChange?.(announceMcpStatus);

  persistentPrompt.start();
  announceMcpStatus();

  try {
    while (running) {
      await updateBaseFooter();
      const promptResult = await persistentPrompt.read();

      if (promptResult.eof || promptResult.cancelled) break;

      const trimmed = promptResult.text.trim();
      const images = promptResult.images;
      if (!trimmed && images.length === 0) continue;

      if (promptResult.queued) {
        const display =
          trimmed.replace(/\s+/g, " ") || `[${images.length} image(s)]`;
        persistentPrompt.writeAbove(
          `${paint(ANSI.bold + ANSI.magenta, "›")} ${paint(ANSI.dim, `[queued] ${display}`)}`,
        );
      }

      if (trimmed && !trimmed.includes("\n")) {
        promptHistory.push(trimmed);
      }

      if (trimmed.startsWith("!") && images.length === 0) {
        const shellCmd = trimmed.slice(1).trim();
        if (!shellCmd) continue;
        if (/^cd(\s|$)/.test(shellCmd)) {
          persistentPrompt.writeAbove(
            paint(
              ANSI.dim,
              "Note: ! commands run in a subshell, so cd won't change mcp's working directory. Use /cd <path> instead.",
            ),
          );
        }
        persistentPrompt.suspend();
        let exitCode = 0;
        try {
          exitCode = await runShellEscape(shellCmd, agent.context.cwd);
        } finally {
          persistentPrompt.resume();
        }
        if (exitCode !== 0) {
          persistentPrompt.writeAbove(paint(ANSI.yellow, `[exit ${exitCode}]`));
        }
        persistentPrompt.writeAbove("");
        continue;
      }

      if (trimmed.startsWith("/")) {
        await commands.dispatch(trimmed, {
          agent,
          sessionStore,
          getSession: () => activeSession,
          setSession: (next) => {
            activeSession = next;
          },
          getMcpStatuses: () => options.getMcpStatuses?.() ?? [],
          reloadMcp: options.reloadMcp,
          write: (msg) => persistentPrompt.writeAbove(`${msg}\n`),
          clearScreen: () => {
            if (outputStream.isTTY) {
              persistentPrompt.clearScreen();
            }
          },
          ask: askInteractiveLine,
          askMemoryScope,
          runInTerminal: async (fn) => {
            persistentPrompt.suspend();
            try {
              await fn();
            } finally {
              persistentPrompt.resume();
            }
          },
          runPrompt: (prompt) => runAgentTurn(prompt, images),
          runQuick: (prompt) => runQuickTurn(prompt, images),
          exit: () => {
            running = false;
          },
          reload: async () => {
            await persistSession(sessionStore, activeSession, agent, {
              force: true,
            });
            persistentPrompt.writeAbove(
              paint(ANSI.dim, `Reloading session ${activeSession.id}...\n`),
            );
            reloading = true;
            running = false;
          },
        });
        await persistSession(sessionStore, activeSession, agent).catch(() => {});
        continue;
      }

      await runAgentTurn(trimmed, images);
    }
  } finally {
    persistentPrompt.stop();
    process.off("SIGINT", onSigintDuringTurn);
  }

  return reloading ? activeSession.id : null;
}
