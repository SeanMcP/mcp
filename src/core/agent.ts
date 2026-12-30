import type { AgentsContext } from "../config/types.ts";
import type {
  ImageAttachment,
  Message,
  Provider,
  ReasoningEffort,
  Usage,
} from "../providers/types.ts";
import { shouldCheckSafety } from "../tools/builtins.ts";
import type { ToolRegistry } from "../tools/registry.ts";
import type {
  MemoryProposal,
  MemoryScopeDecision,
  ToolContext,
  ToolResult,
} from "../tools/types.ts";
import type { MemoryEntry, MemoryStore } from "./memory.ts";
import { buildSystemPrompt } from "./prompt.ts";
import type { ProfileManager, RouteDecision } from "./profiles.ts";
import type { SafetyAssessment, SafetyEvaluator } from "./safety.ts";

export type ApprovalDecision = "allow" | "deny" | "always";

export interface SessionUsage {
  promptTokens: number;
  completionTokens: number;
  totalTokens: number;
  cost: number;
  lastPromptTokens: number;
  requests: number;
}

export interface CompactionResult {
  beforeMessages: number;
  afterMessages: number;
  beforeEstTokens: number;
  afterEstTokens: number;
  summary: string;
}

export interface QuickTurnResult {
  content: string;
  model: string;
  messages: Message[];
  usage?: Usage;
}

export interface AgentHooks {
  onThinkingStart?: (info: { step: number }) => void;
  onModelRouted?: (decision: RouteDecision) => void;
  onTextDelta?: (delta: string) => void;
  onReasoningDelta?: (delta: string) => void;
  onToolStart?: (info: {
    name: string;
    summary: string;
    args: Record<string, unknown>;
  }) => void;
  onSafetyAssessment?: (info: {
    name: string;
    summary: string;
    assessment: SafetyAssessment;
  }) => void;
  onApprovalRequest?: (info: {
    name: string;
    summary: string;
    args: Record<string, unknown>;
    assessment: SafetyAssessment;
    diff?: string;
  }) => Promise<ApprovalDecision>;
  onMemoryScopeRequest?: (
    proposal: MemoryProposal,
  ) => Promise<MemoryScopeDecision>;
  onSubagentProgress?: (info: { role: string; message: string }) => void;
  onToolEnd?: (info: {
    name: string;
    summary: string;
    result: ToolResult;
  }) => void;
  onTurnComplete?: (info: { usage?: Usage }) => void;
}

export interface AgentOptions {
  provider: Provider;
  model: string;
  context: AgentsContext;
  tools: ToolRegistry;
  safety: SafetyEvaluator;
  profiles?: ProfileManager;
  memoryStore?: MemoryStore;
  reasoningEffort?: ReasoningEffort;
  maxToolIterations?: number;
  /**
   * Optional override providing the root human user prompts (e.g. when this
   * Agent is a subagent and its own `userInput` is a delegated task prompt
   * rather than direct terminal input from the user).
   */
  getDirectUserPrompts?: () => readonly string[];
  /** Approvals list to share, so a subagent's approvals also inform its parent. */
  approvals?: string[];
  /** Resolves after background tools have finished loading. */
  waitForTools?: () => Promise<void>;
}

const MAX_APPROVALS = 10;

export function estimateMessageTokens(messages: readonly Message[]): number {
  let chars = 0;
  for (const m of messages) {
    chars += m.content.length;
    if (m.role === "assistant" && m.toolCalls) {
      for (const tc of m.toolCalls) {
        chars += tc.name.length + tc.arguments.length;
      }
    }
    if (m.role === "user" && m.images) {
      chars += m.images.length * 1000;
    }
  }
  return Math.ceil(chars / 4);
}

export class Agent {
  provider: Provider;
  model: string;
  reasoningEffort?: ReasoningEffort;
  readonly context: AgentsContext;
  readonly tools: ToolRegistry;
  readonly safety: SafetyEvaluator;
  readonly profiles?: ProfileManager;
  readonly memoryStore?: MemoryStore;
  readonly maxToolIterations: number;
  private readonly getDirectUserPromptsOverride?: () => readonly string[];
  private readonly waitForTools?: () => Promise<void>;
  /** Actions the user approved this session, passed to the safety model as intent. */
  readonly approvals: string[];

  private messages: Message[];
  private loadedMemories: MemoryEntry[] = [];
  private usage: SessionUsage = {
    promptTokens: 0,
    completionTokens: 0,
    totalTokens: 0,
    cost: 0,
    lastPromptTokens: 0,
    requests: 0,
  };

  private buildPrompt(includeProfileInstructions = true): string {
    return buildSystemPrompt(
      this.context,
      this.loadedMemories,
      includeProfileInstructions
        ? this.profiles?.getActiveProfile()?.instructions
        : undefined,
    );
  }

  constructor(options: AgentOptions) {
    this.provider = options.provider;
    this.model = options.model;
    this.reasoningEffort = options.reasoningEffort;
    this.context = options.context;
    this.tools = options.tools;
    this.safety = options.safety;
    this.profiles = options.profiles;
    this.memoryStore = options.memoryStore;
    this.maxToolIterations =
      options.maxToolIterations ?? options.context.settings.maxToolIterations;
    this.getDirectUserPromptsOverride = options.getDirectUserPrompts;
    this.waitForTools = options.waitForTools;
    this.approvals = options.approvals ?? [];
    this.messages = [
      { role: "system", content: this.buildPrompt() },
    ];
  }

  getUsage(): SessionUsage {
    return { ...this.usage };
  }

  getEffectiveReasoningEffort(): ReasoningEffort | undefined {
    const profile = this.profiles?.getActiveProfile();
    const tier = this.profiles?.getCurrentTier() ?? "default";
    return profile?.[tier]?.thinking ?? this.reasoningEffort;
  }

  addUsage(usage: Partial<SessionUsage>): void {
    this.usage.promptTokens += usage.promptTokens ?? 0;
    this.usage.completionTokens += usage.completionTokens ?? 0;
    this.usage.totalTokens += usage.totalTokens ?? 0;
    this.usage.cost += usage.cost ?? 0;
    this.usage.requests += usage.requests ?? 0;
  }

  estimateContextTokens(): number {
    return estimateMessageTokens(this.messages);
  }

  private recordUsage(usage?: Usage): void {
    this.usage.requests += 1;
    if (!usage) return;
    if (typeof usage.promptTokens === "number") {
      this.usage.promptTokens += usage.promptTokens;
      this.usage.lastPromptTokens = usage.promptTokens;
    }
    if (typeof usage.completionTokens === "number") {
      this.usage.completionTokens += usage.completionTokens;
    }
    if (typeof usage.totalTokens === "number") {
      this.usage.totalTokens += usage.totalTokens;
    } else if (
      typeof usage.promptTokens === "number" ||
      typeof usage.completionTokens === "number"
    ) {
      this.usage.totalTokens +=
        (usage.promptTokens ?? 0) + (usage.completionTokens ?? 0);
    }
    if (typeof usage.cost === "number") {
      this.usage.cost += usage.cost;
    }
  }

  async compact(
    focus?: string,
    signal?: AbortSignal,
  ): Promise<CompactionResult> {
    const conversation = this.getConversationMessages();
    const beforeEstTokens = this.estimateContextTokens();
    if (conversation.length === 0) {
      return {
        beforeMessages: 0,
        afterMessages: 0,
        beforeEstTokens,
        afterEstTokens: beforeEstTokens,
        summary: "",
      };
    }

    const transcript = conversation
      .map((m) => {
        if (m.role === "tool") {
          const preview =
            m.content.length > 600
              ? `${m.content.slice(0, 600)}… [truncated]`
              : m.content;
          return `[tool:${m.name}] ${preview}`;
        }
        if (m.role === "assistant" && m.toolCalls?.length) {
          const calls = m.toolCalls
            .map((tc) => `${tc.name}(${tc.arguments.slice(0, 120)})`)
            .join(", ");
          return `Assistant: ${m.content}\n[tool calls: ${calls}]`;
        }
        return `${m.role === "user" ? "User" : "Assistant"}: ${m.content}`;
      })
      .join("\n\n");

    const focusLine = focus?.trim()
      ? `\nPay special attention to preserving details about: ${focus.trim()}`
      : "";

    const response = await this.provider.complete({
      model: this.model,
      temperature: 0,
      signal,
      messages: [
        {
          role: "system",
          content:
            "Summarize this coding session concisely so work can continue seamlessly. Preserve: user goals, key decisions, modified/relevant file paths, important error/test findings, and next steps. Be factual and compact." +
            focusLine,
        },
        {
          role: "user",
          content: transcript,
        },
      ],
    });

    this.recordUsage(response.usage);
    const summary = response.content.trim();

    this.messages = [
      {
        role: "system",
        content: this.buildPrompt(),
      },
      {
        role: "user",
        content: `[Compacted conversation summary]\n\n${summary}`,
      },
      {
        role: "assistant",
        content: "Understood. I have the compacted context and am ready to continue.",
      },
    ];

    return {
      beforeMessages: conversation.length,
      afterMessages: 2,
      beforeEstTokens,
      afterEstTokens: this.estimateContextTokens(),
      summary,
    };
  }

  refreshProfileInstructions(): void {
    this.refreshSystemPrompt();
  }

  private refreshSystemPrompt(): void {
    const prompt = this.buildPrompt();
    if (this.messages[0]?.role === "system") {
      this.messages[0] = { role: "system", content: prompt };
    } else {
      this.messages.unshift({ role: "system", content: prompt });
    }
  }

  setCwd(nextCwd: string): void {
    this.context.cwd = nextCwd;
    // Approvals name paths relative to the old directory
    this.approvals.length = 0;
    this.refreshSystemPrompt();
  }

  getLoadedMemories(): readonly MemoryEntry[] {
    return this.loadedMemories;
  }

  loadMemories(memories: readonly MemoryEntry[]): void {
    this.loadedMemories = [...memories];
    this.refreshSystemPrompt();
  }

  clearMemories(): void {
    this.loadedMemories = [];
    this.refreshSystemPrompt();
  }

  getMessages(): readonly Message[] {
    return this.messages;
  }

  getConversationMessages(): Message[] {
    return this.messages.filter((m) => m.role !== "system");
  }

  /**
   * Returns up to the most recent `limit` genuine direct user messages from
   * this session (delegating to the parent agent when running as a subagent,
   * and skipping synthetic compaction summary messages).
   */
  getRecentDirectUserPrompts(limit = 3): string[] {
    if (this.getDirectUserPromptsOverride) {
      return [...this.getDirectUserPromptsOverride()].slice(-limit);
    }
    return this.messages
      .filter(
        (m) =>
          m.role === "user" &&
          !m.content.startsWith("[Compacted conversation summary]"),
      )
      .map((m) => m.content)
      .slice(-limit);
  }

  loadMessages(messages: readonly Message[]): void {
    this.approvals.length = 0;
    this.messages = [
      {
        role: "system",
        content: this.buildPrompt(),
      },
      ...messages.filter((m) => m.role !== "system"),
    ];
  }

  clear(): void {
    this.profiles?.reset();
    this.approvals.length = 0;
    this.messages = [
      {
        role: "system",
        content: this.buildPrompt(),
      },
    ];
  }

  private async awaitTools(signal?: AbortSignal): Promise<void> {
    const gate = this.waitForTools?.();
    if (!gate || !signal) {
      await gate;
      return;
    }
    if (signal.aborted) signal.throwIfAborted();
    let onAbort: (() => void) | undefined;
    try {
      await Promise.race([
        gate,
        new Promise<never>((_, reject) => {
          onAbort = () => {
            const err = new Error("aborted");
            err.name = "AbortError";
            reject(err);
          };
          signal.addEventListener("abort", onAbort, { once: true });
        }),
      ]);
    } finally {
      if (onAbort) signal.removeEventListener("abort", onAbort);
    }
  }

  async runTurn(
    userInput: string,
    hooks: AgentHooks = {},
    signal?: AbortSignal,
    images?: ImageAttachment[],
  ): Promise<string> {
    await this.awaitTools(signal);
    let reasoningEffort = this.reasoningEffort;
    if (this.profiles?.activeProfileName) {
      const decision = await this.profiles.route(userInput, {
        signal,
        conversationLength: this.getConversationMessages().length,
      });
      if (decision) {
        if (decision.usage) this.recordUsage(decision.usage);
        this.model = decision.model;
        reasoningEffort = decision.thinking ?? this.reasoningEffort;
        hooks.onModelRouted?.(decision);
      }
    }

    const userMsgIndex = this.messages.length;
    this.messages.push({
      role: "user",
      content: userInput,
      ...(images && images.length > 0 ? { images } : {}),
    });

    const toolSpecs = this.tools.toSpecs();
    const toolCtx: ToolContext = {
      cwd: this.context.cwd,
      skills: this.context.skills,
      memoryStore: this.memoryStore,
      requestApproval: hooks.onApprovalRequest,
      requestMemoryScope: hooks.onMemoryScopeRequest,
      onSubagentProgress: hooks.onSubagentProgress,
      signal,
    };

    let lastAssistantText = "";

    for (let step = 0; step < this.maxToolIterations; step++) {
      hooks.onThinkingStart?.({ step });
      const streamCallbacks =
        hooks.onTextDelta || hooks.onReasoningDelta
          ? {
              onTextDelta: hooks.onTextDelta,
              onReasoningDelta: hooks.onReasoningDelta,
            }
          : undefined;
      let response;
      try {
        response = await this.provider.complete(
          {
            model: this.model,
            messages: this.messages,
            tools: toolSpecs,
            reasoningEffort,
            signal,
          },
          streamCallbacks,
        );
      } catch (err) {
        if (step === 0 && this.messages.length === userMsgIndex + 1) {
          this.messages.pop();
        }
        throw err;
      }

      this.recordUsage(response.usage);
      lastAssistantText = response.content;
      this.messages.push({
        role: "assistant",
        content: response.content,
        ...(response.toolCalls.length > 0
          ? { toolCalls: response.toolCalls }
          : {}),
      });

      hooks.onTurnComplete?.({ usage: response.usage });

      if (response.toolCalls.length === 0) {
        return lastAssistantText;
      }

      const executeSingleToolCall = async (
        tc: (typeof response.toolCalls)[number],
      ): Promise<Message> => {
        const tool = this.tools.get(tc.name);
        if (!tool) {
          return {
            role: "tool",
            toolCallId: tc.id,
            name: tc.name,
            content: `Error: Unknown tool "${tc.name}".`,
          };
        }

        let parsedArgs: Record<string, unknown>;
        try {
          parsedArgs = tc.arguments
            ? (JSON.parse(tc.arguments) as Record<string, unknown>)
            : {};
        } catch (err) {
          return {
            role: "tool",
            toolCallId: tc.id,
            name: tc.name,
            content:
              `Error: Invalid JSON arguments for "${tc.name}": ${(err as Error).message}` +
              (response.finishReason === "length"
                ? ". The response hit the output token limit, so the arguments were cut off. Send smaller arguments, e.g. split a large write into several edits."
                : ""),
          };
        }

        const summary =
          tool.summarizeArgs?.(parsedArgs) ??
          JSON.stringify(parsedArgs).slice(0, 100);

        hooks.onToolStart?.({ name: tc.name, summary, args: parsedArgs });

        if (shouldCheckSafety(tool, parsedArgs, toolCtx)) {
          const assessment = await this.safety.evaluate({
            toolName: tc.name,
            args: parsedArgs,
            cwd: this.context.cwd,
            userPrompts: this.getRecentDirectUserPrompts(3),
            approvals: this.approvals,
            agentsDir: this.context.agentsDir,
            signal,
          });
          hooks.onSafetyAssessment?.({ name: tc.name, summary, assessment });

          if (assessment.action === "ask") {
            const diff = await tool.previewDiff?.(parsedArgs, toolCtx).catch(() => undefined);
            const decision = hooks.onApprovalRequest
              ? await hooks.onApprovalRequest({
                  name: tc.name,
                  summary,
                  args: parsedArgs,
                  assessment,
                  ...(diff ? { diff } : {}),
                })
              : "deny";

            if (decision !== "deny") {
              const scope = decision === "always" ? "always" : "once";
              this.approvals.push(`[${scope}] ${tc.name}: ${summary}`);
              if (this.approvals.length > MAX_APPROVALS) this.approvals.shift();
            } else {
              const denied: ToolResult = {
                output: "Action denied by user.",
                isError: true,
              };
              hooks.onToolEnd?.({ name: tc.name, summary, result: denied });
              return {
                role: "tool",
                toolCallId: tc.id,
                name: tc.name,
                content: denied.output,
              };
            }
          }
        }

        // A thrown error must still produce a tool reply, or the saved history
        // has an unanswered tool call that the API rejects on the next turn.
        let result: ToolResult;
        try {
          result = await tool.execute(parsedArgs, toolCtx);
        } catch (err) {
          result = {
            output: `Error: Tool "${tc.name}" failed: ${err instanceof Error ? err.message : String(err)}`,
            isError: true,
          };
        }
        hooks.onToolEnd?.({ name: tc.name, summary, result });
        return {
          role: "tool",
          toolCallId: tc.id,
          name: tc.name,
          content: result.output,
        };
      };

      const canRunInParallel =
        response.toolCalls.length > 1 &&
        response.toolCalls.every((tc) => {
          const tool = this.tools.get(tc.name);
          if (!tool?.allowParallel) return false;
          try {
            const parsed = tc.arguments
              ? (JSON.parse(tc.arguments) as Record<string, unknown>)
              : {};
            if (shouldCheckSafety(tool, parsed, toolCtx)) return false;
            return typeof tool.allowParallel === "function"
              ? tool.allowParallel(parsed)
              : Boolean(tool.allowParallel);
          } catch {
            return false;
          }
        });

      if (canRunInParallel) {
        const toolMessages = await Promise.all(
          response.toolCalls.map((tc) => executeSingleToolCall(tc)),
        );
        this.messages.push(...toolMessages);
      } else {
        for (const tc of response.toolCalls) {
          const toolMessage = await executeSingleToolCall(tc);
          this.messages.push(toolMessage);
        }
      }
    }

    return lastAssistantText;
  }

  /**
   * Resolves the lowest-tier model for the active profile (`fast ?? default`),
   * falling back to the current session model when no profile is active.
   */
  resolveQuickModel(): { model: string; reasoningEffort?: ReasoningEffort } {
    const profile = this.profiles?.getActiveProfile();
    if (profile) {
      const spec = profile.fast ?? profile.default;
      return {
        model: spec.model,
        reasoningEffort: spec.thinking ?? this.reasoningEffort,
      };
    }
    return {
      model: this.model,
      reasoningEffort: this.reasoningEffort,
    };
  }

  /**
   * Runs a single tool-less quick turn using the profile's lowest model without
   * mutating conversation history, `this.model`, or the profile tier ratchet.
   */
  async runQuick(
    userInput: string,
    hooks: AgentHooks = {},
    signal?: AbortSignal,
    images?: ImageAttachment[],
  ): Promise<QuickTurnResult> {
    const { model, reasoningEffort } = this.resolveQuickModel();
    const userMessage: Message = {
      role: "user",
      content: userInput,
      ...(images && images.length > 0 ? { images } : {}),
    };
    const [, ...conversationMessages] = this.messages;
    const quickInstruction =
      "This is a quick, tool-less question. Answer directly and completely in this response using only the conversation and user-provided context. Do not say you will inspect files or use tools, and do not defer the answer to a later turn.";
    const requestMessages: Message[] = [
      {
        role: "system",
        content: `${this.buildPrompt(false)}\n\n${quickInstruction}`,
      },
      ...conversationMessages,
      userMessage,
    ];

    hooks.onThinkingStart?.({ step: 0 });
    const streamCallbacks =
      hooks.onTextDelta || hooks.onReasoningDelta
        ? {
            onTextDelta: hooks.onTextDelta,
            onReasoningDelta: hooks.onReasoningDelta,
          }
        : undefined;

    const response = await this.provider.complete(
      {
        model,
        messages: requestMessages,
        reasoningEffort,
        signal,
      },
      streamCallbacks,
    );

    this.recordUsage(response.usage);
    hooks.onTurnComplete?.({ usage: response.usage });

    const assistantMessage: Message = {
      role: "assistant",
      content: response.content,
    };

    return {
      content: response.content,
      model,
      messages: [
        ...this.getConversationMessages(),
        userMessage,
        assistantMessage,
      ],
      usage: response.usage,
    };
  }
}
