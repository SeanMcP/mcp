import { spawn } from "node:child_process";
import { createInterface } from "node:readline/promises";
import type { SlashCommandRegistry } from "../commands/index.ts";
import type { Agent, AgentHooks, ApprovalDecision } from "../core/agent.ts";
import {
  formatSessionLine,
  type SessionData,
  type SessionStore,
} from "../core/session.ts";
import type { Usage } from "../providers/types.ts";
import type {
  MemoryProposal,
  MemoryScopeDecision,
} from "../tools/types.ts";
import { createAtCompleter, getSlashCompletions } from "./completer.ts";
import { formatUnifiedDiff } from "./diff.ts";
import { getGitFooterSummary } from "./git.ts";
import { readInteractivePrompt, TurnInputQueue } from "./input.ts";
import { StreamingMarkdownRenderer } from "./markdown.ts";
import { formatPath, shortenHomeInText } from "./path.ts";
import { ThinkingSpinner } from "./spinner.ts";
import { ThinkingDisplay } from "./thinking.ts";
import type { ThinkingDisplayMode } from "../config/types.ts";
import type { McpServerStatus } from "../tools/mcp-client.ts";

const ANSI = {
  reset: "\x1b[0m",
  bold: "\x1b[1m",
  dim: "\x1b[2m",
  cyan: "\x1b[36m",
  green: "\x1b[32m",
  yellow: "\x1b[33m",
  red: "\x1b[31m",
  magenta: "\x1b[35m",
};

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
  const thinkingInfo = `thinking: ${agent.reasoningEffort ?? "default"}`;
  const safetyInfo = agent.safety.enabled
    ? `safety: ${agent.safety.model} (>=${agent.safety.confidenceThreshold})`
    : "safety: off";
  const routeInfo = agent.router?.enabled
    ? ` · route: ${agent.router.provider || "unconfigured"}`
    : "";

  const stats = [
    `${context.skills.length} skills`,
    `${agent.tools.list().length} tools`,
    ...(mcpServerCount > 0 ? [`${mcpServerCount} mcp servers`] : []),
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
    paint(ANSI.dim, `${stats} · ${thinkingInfo} · ${safetyInfo}${routeInfo}`),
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

function createTurnHooks(
  askApproval: (prompt: string) => Promise<ApprovalDecision>,
  askMemoryScope?: (proposal: MemoryProposal) => Promise<MemoryScopeDecision>,
  options: {
    renderMarkdown?: boolean;
    showSpinner?: boolean;
    thinkingDisplay?: ThinkingDisplayMode;
  } = {},
): { hooks: AgentHooks; finishStreamLine: () => void; resetStream: () => void } {
  const isTTY = options.showSpinner ?? Boolean(process.stdout.isTTY);
  const columns = process.stdout.columns ?? 80;

  const renderer = new StreamingMarkdownRenderer({
    write: (text) => process.stdout.write(text),
    color: useColor,
    columns,
    enabled: options.renderMarkdown ?? useColor,
  });

  const spinner = new ThinkingSpinner({
    write: (text) => process.stdout.write(text),
    isTTY,
    color: useColor,
  });

  const thinking = new ThinkingDisplay({
    write: (text) => process.stdout.write(text),
    mode: options.thinkingDisplay ?? "compact",
    isTTY,
    color: useColor,
    columns,
  });

  let lastUsage: Usage | undefined;
  let activeTool: { name: string; summary: string; warned: boolean } | null =
    null;

  const ensureNewline = () => {
    spinner.stop();
    thinking.finish();
    renderer.flush();
    if (renderer.hasOutput && !renderer.endedWithNewline) {
      process.stdout.write("\n");
      renderer.endedWithNewline = true;
    }
  };

  const hooks: AgentHooks = {
    onModelRouted(decision) {
      if (decision.changed) {
        const verb = decision.previousTier ? "escalated" : "route";
        const reasonPart = decision.reason ? ` — ${decision.reason}` : "";
        console.log(
          paint(
            ANSI.dim,
            `${verb} → ${decision.model} (${decision.tier})${reasonPart}`,
          ),
        );
      }
    },
    onThinkingStart() {
      spinner.start("Thinking...");
    },
    onReasoningDelta(delta) {
      spinner.stop();
      thinking.push(delta);
    },
    onTextDelta(delta) {
      spinner.stop();
      thinking.finish();
      renderer.push(delta);
    },
    onToolStart({ name, summary }) {
      ensureNewline();
      const displaySummary = shortenHomeInText(summary);
      activeTool = { name, summary: displaySummary, warned: false };
      if (isTTY) {
        spinner.start(displaySummary ? `${name} ${displaySummary}` : `Running ${name}...`);
      } else {
        console.log(
          `${paint(ANSI.cyan, "▶")} ${paint(ANSI.bold, name)} ${paint(ANSI.dim, displaySummary)}`,
        );
      }
    },
    onSafetyAssessment({ assessment }) {
      if (assessment.action === "allow") {
        // Stay quiet when safety approves without issue.
        return;
      }
      spinner.stop();
      const pct = Math.round(assessment.confidence * 100);
      if (activeTool && !activeTool.warned && isTTY) {
        activeTool.warned = true;
        console.log(
          `${paint(ANSI.cyan, "▶")} ${paint(ANSI.bold, activeTool.name)} ${paint(ANSI.dim, activeTool.summary)}`,
        );
      }
      console.log(
        paint(
          ANSI.yellow,
          `  ⚠ safety: ${assessment.risk} (${pct}% confidence) — ${assessment.reason}`,
        ),
      );
      spinner.start("Running tool...");
    },
    async onApprovalRequest({ name, summary, diff }) {
      spinner.stop();
      const displaySummary = shortenHomeInText(summary);
      if (diff) {
        console.log(formatUnifiedDiff(diff, { color: useColor }));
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
      spinner.stop();
      console.log(paint(ANSI.dim, `  ↳ [${role}] ${message}`));
      spinner.start(`Running ${role}...`);
    },
    onToolEnd({ name, result }) {
      spinner.stop();
      const icon = result.isError
        ? paint(ANSI.red, "✗")
        : paint(ANSI.green, "✓");
      const summary = activeTool?.name === name ? activeTool.summary : "";
      const preview = formatToolPreview(result.output, name);
      if (isTTY && (!activeTool || !activeTool.warned)) {
        const summaryPart = summary ? ` ${paint(ANSI.dim, summary)}` : "";
        const previewPart = preview ? ` ${paint(ANSI.dim, `— ${preview}`)}` : "";
        console.log(`${icon} ${paint(ANSI.bold, name)}${summaryPart}${previewPart}`);
      } else {
        console.log(`  ${icon} ${paint(ANSI.dim, preview)}`);
      }
      activeTool = null;
      if (result.diff) {
        console.log(formatUnifiedDiff(result.diff, { color: useColor }));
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
        if (footer) console.log(paint(ANSI.dim, footer));
      }
      if (renderer.hasOutput || lastUsage) process.stdout.write("\n");
    },
    resetStream() {
      spinner.stop();
      thinking.reset();
      activeTool = null;
      renderer.reset();
    },
  };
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
  await store.save(session);
}

export async function runOneShot(
  agent: Agent,
  prompt: string,
  sessionStore: SessionStore,
  session: SessionData,
  options: { raw?: boolean } = {},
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
      const answer = (await rl.question(question)).trim().toLowerCase();
      if (answer === "y" || answer === "yes") return "allow";
      if (answer === "a" || answer === "always") return "always";
      return "deny";
    },
    rl
      ? (proposal) => promptMemoryScope(proposal, (q) => rl.question(q))
      : undefined,
    {
      renderMarkdown: !options.raw && useColor,
      thinkingDisplay: agent.context.settings.thinkingDisplay,
    },
  );

  try {
    await agent.runTurn(prompt, hooks);
    finishStreamLine();
  } catch (err) {
    resetStream();
    throw err;
  } finally {
    await persistSession(sessionStore, session, agent).catch(() => {});
    rl?.close();
  }
}

export interface InteractiveOptions {
  raw?: boolean;
  getMcpStatuses?: () => McpServerStatus[];
  reloadMcp?: () => Promise<McpServerStatus[]>;
  onReload?: (sessionId: string) => void | Promise<void>;
}

export async function runInteractive(
  agent: Agent,
  commands: SlashCommandRegistry,
  mcpServerCount: number,
  sessionStore: SessionStore,
  initialSession: SessionData,
  resumed: boolean,
  options: InteractiveOptions = {},
): Promise<void> {
  let activeSession = initialSession;
  printBanner(agent, mcpServerCount, activeSession, resumed);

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
    createAtCompleter(agent.context.cwd, commands, { getModels: getModelIds })(
      line,
    );
  const suggest = (lineBeforeCursor: string) =>
    getSlashCompletions(commands, lineBeforeCursor);
  const promptHistory: string[] = initialSession.messages
    .filter((m): m is Extract<typeof m, { role: "user" }> => m.role === "user")
    .map((m) => m.content)
    .filter((c) => c.trim().length > 0 && !c.includes("\n"));

  let running = true;
  let reloading = false;
  let activeAbort: AbortController | null = null;
  const queuedMessages: string[] = [];

  const cancelActiveTurn = () => {
    if (activeAbort) {
      queuedMessages.length = 0;
      activeAbort.abort();
      process.stdout.write("\r\x1b[2K");
      console.log(paint(ANSI.dim, "[cancelled]"));
    }
  };

  const onSigintDuringTurn = () => {
    cancelActiveTurn();
  };
  process.on("SIGINT", onSigintDuringTurn);

  const askInteractiveLine = async (
    question: string,
    lineCompleter?: (line: string) => [string[], string],
  ): Promise<string> => {
    const promptRl = createInterface({
      input: process.stdin,
      output: process.stdout,
      terminal: true,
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

  try {
    while (running) {
      let trimmed: string;
      let images: import("../providers/types.ts").ImageAttachment[] = [];

      const nextQueued = queuedMessages.shift();
      if (nextQueued !== undefined) {
        trimmed = nextQueued;
        console.log(
          `${paint(ANSI.bold + ANSI.magenta, "›")} ${paint(ANSI.dim, `[queued] ${trimmed}`)}`,
        );
      } else {
        const thinking = agent.reasoningEffort ?? "default";
        const gitSummary = await getGitFooterSummary(agent.context.cwd);
        const location = gitSummary
          ? `${formatPath(agent.context.cwd)} ${gitSummary}`
          : formatPath(agent.context.cwd);
        const modelFooter = `${location} · ${agent.provider.name}:${agent.model} (${thinking})`;
        const promptResult = await readInteractivePrompt({
          prompt: `${paint(ANSI.bold + ANSI.magenta, "›")} `,
          completer,
          suggest,
          history: promptHistory,
          color: useColor,
          border: true,
          footer: modelFooter,
        });

        if (promptResult.eof) {
          break;
        }
        if (promptResult.cancelled) {
          if (promptResult.hadContent) {
            continue;
          }
          break;
        }

        trimmed = promptResult.text.trim();
        images = promptResult.images;
        if (!trimmed && images.length === 0) continue;
      }

      if (trimmed && !trimmed.includes("\n")) {
        promptHistory.push(trimmed);
      }

      if (trimmed.startsWith("!") && images.length === 0) {
        const shellCmd = trimmed.slice(1).trim();
        if (!shellCmd) continue;
        if (/^cd(\s|$)/.test(shellCmd)) {
          console.log(
            paint(
              ANSI.dim,
              "Note: ! commands run in a subshell, so cd won't change mcp's working directory. Use /cd <path> instead.",
            ),
          );
        }
        const exitCode = await runShellEscape(shellCmd, agent.context.cwd);
        if (exitCode !== 0) {
          console.log(paint(ANSI.yellow, `[exit ${exitCode}]`));
        }
        console.log("");
        continue;
      }

      const executeAgentTurn = async (
        turnPrompt: string,
        turnImages = images,
      ) => {
        activeAbort = new AbortController();
        const turnQueue = process.stdin.isTTY
          ? new TurnInputQueue({
              input: process.stdin,
              onEnqueue: (msg) => {
                queuedMessages.push(msg);
                const snippet = msg.length > 70 ? `${msg.slice(0, 69)}…` : msg;
                process.stdout.write("\r\x1b[2K");
                console.log(
                  paint(
                    ANSI.dim,
                    `[queued #${queuedMessages.length}: ${snippet}]`,
                  ),
                );
              },
              onCancel: () => {
                cancelActiveTurn();
              },
            })
          : null;

        const askWhilePaused = async (question: string): Promise<string> => {
          turnQueue?.pause();
          try {
            return await askInteractiveLine(question);
          } finally {
            turnQueue?.resume();
          }
        };

        const { hooks, finishStreamLine, resetStream } = createTurnHooks(
          async (question) => {
            const answer = (await askWhilePaused(question))
              .trim()
              .toLowerCase();
            if (answer === "y" || answer === "yes") return "allow";
            if (answer === "a" || answer === "always") return "always";
            return "deny";
          },
          (proposal) => promptMemoryScope(proposal, askWhilePaused),
          {
            renderMarkdown: !options.raw && useColor,
            thinkingDisplay: agent.context.settings.thinkingDisplay,
          },
        );

        turnQueue?.start();
        try {
          await agent.runTurn(
            turnPrompt,
            hooks,
            activeAbort.signal,
            turnImages.length > 0 ? turnImages : undefined,
          );
          finishStreamLine();
        } catch (err) {
          resetStream();
          const error = err as Error;
          if (error.name !== "AbortError") {
            console.error(`${paint(ANSI.red, "Error:")} ${error.message}\n`);
          }
        } finally {
          turnQueue?.stop();
          activeAbort = null;
          await persistSession(sessionStore, activeSession, agent).catch(() => {});
        }
      };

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
          write: (msg) => console.log(`${msg}\n`),
          clearScreen: () => {
            if (process.stdout.isTTY) {
              process.stdout.write("\x1b[2J\x1b[3J\x1b[H");
            }
          },
          ask: askInteractiveLine,
          askMemoryScope: (proposal) =>
            promptMemoryScope(proposal, askInteractiveLine),
          runPrompt: (prompt) => executeAgentTurn(prompt, images),
          exit: () => {
            running = false;
          },
          reload: async () => {
            await persistSession(sessionStore, activeSession, agent, {
              force: true,
            });
            console.log(
              paint(ANSI.dim, `Reloading session ${activeSession.id}...\n`),
            );
            reloading = true;
            running = false;
          },
        });
        await persistSession(sessionStore, activeSession, agent).catch(() => {});
        continue;
      }

      await executeAgentTurn(trimmed, images);
    }
  } finally {
    process.off("SIGINT", onSigintDuringTurn);
  }

  if (reloading && options.onReload) {
    await options.onReload(activeSession.id);
  }
}
