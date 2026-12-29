import type { Skill } from "../config/types.ts";
import type { MemoryStore, MemoryTarget } from "../core/memory.ts";
import type { SafetyAssessment } from "../core/safety.ts";

export interface MemoryProposal {
  name: string;
  content: string;
  reason?: string;
  cwd: string;
  parentDirs: string[];
}

export type MemoryScopeDecision = MemoryTarget | { scope: "skip" };

export interface ToolContext {
  cwd: string;
  skills: Skill[];
  memoryStore?: MemoryStore;
  requestApproval?: (info: {
    name: string;
    summary: string;
    args: Record<string, unknown>;
    assessment: SafetyAssessment;
    diff?: string;
  }) => Promise<"allow" | "deny" | "always">;
  requestMemoryScope?: (
    proposal: MemoryProposal,
  ) => Promise<MemoryScopeDecision>;
  onSubagentProgress?: (info: {
    role: string;
    message: string;
  }) => void;
  signal?: AbortSignal;
}

export interface ToolResult {
  output: string;
  isError?: boolean;
  /** Optional unified diff for file-modifying tools (displayed inline in UI). */
  diff?: string;
}

export interface Tool {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
  source?: "builtin" | "custom" | "mcp";
  /**
   * Whether invocations of this tool should pass through the safety decision model.
   * Can be a boolean or a predicate inspecting the parsed arguments.
   */
  requiresSafetyCheck?:
    | boolean
    | ((args: Record<string, unknown>, ctx: ToolContext) => boolean);
  /**
   * Whether multiple calls to this tool in a single turn may run concurrently.
   * Only used when every tool call in the batch is eligible and needs no safety check.
   */
  allowParallel?: boolean | ((args: Record<string, unknown>) => boolean);
  /** Short one-line summary for UI display and safety prompts. */
  summarizeArgs?: (args: Record<string, unknown>) => string;
  /** Optional unified diff preview shown when asking for user approval before execution. */
  previewDiff?: (
    args: Record<string, unknown>,
    ctx: ToolContext,
  ) => Promise<string | undefined>;
  execute(
    args: Record<string, unknown>,
    ctx: ToolContext,
  ): Promise<ToolResult>;
}
