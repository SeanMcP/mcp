import type { AgentsContext } from "../config/types.ts";
import type { MemoryEntry } from "./memory.ts";

export function buildSystemPrompt(
  context: AgentsContext,
  loadedMemories: readonly MemoryEntry[] = [],
  profileInstructions?: string,
): string {
  const sections: string[] = [
    [
      "You are `mcp`, a concise and capable terminal coding assistant.",
      `Working directory: ${context.cwd}`,
      `Platform: ${process.platform} (${process.arch})`,
      "Use the available tools to inspect files, edit code, and verify changes directly rather than guessing.",
      "Proactively call `save_memory` whenever the user states a lasting preference, corrects your workflow, or you discover a non-obvious project convention, architecture fact, or recurring gotcha worth keeping across sessions (unless the user asked for a private/no-memory session). Decide the scope yourself: use `current` for details specific to this project and `global` only for preferences or facts that apply across all projects. Omit `scope` only when the right directory is genuinely ambiguous; then the user will be prompted to choose current directory, a parent directory, global, or skip. Do not ask the user to make an obvious project-versus-global decision.",
      "Use `subagent` to delegate broad codebase exploration or independent subtasks into an isolated context window (multiple readonly subagents run in parallel).",
    ].join("\n"),
  ];

  if (context.instructions.length > 0) {
    const blocks = context.instructions.map(
      (inst) => `### Instructions (${inst.source}: ${inst.path})\n${inst.content}`,
    );
    sections.push(`## Custom Instructions\n\n${blocks.join("\n\n")}`);
  }

  if (profileInstructions) {
    sections.push(`## Profile Instructions\n\n${profileInstructions}`);
  }

  if (context.skills.length > 0) {
    const lines = context.skills.map(
      (s) =>
        `- **${s.name}** (${s.source}): ${s.description || "No description"}`,
    );
    sections.push(
      [
        "## Available Skills",
        "If a skill is relevant to the user's request, call `load_skill` with its name before proceeding.",
        "",
        ...lines,
      ].join("\n"),
    );
  }

  if (loadedMemories.length > 0) {
    const blocks = loadedMemories.map((m) => {
      const origin =
        m.scope === "global" ? "global" : `${m.scope}: ${m.dirPath}`;
      return `### ${m.fileName} (${origin})\n${m.content}`;
    });
    sections.push(`## Loaded Memories\n\n${blocks.join("\n\n")}`);
  }

  return sections.join("\n\n");
}
