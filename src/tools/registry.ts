import type { ToolSpec } from "../providers/types.ts";
import type { Tool } from "./types.ts";

export class ToolRegistry {
  private readonly tools = new Map<string, Tool>();

  register(tool: Tool): void {
    this.tools.set(tool.name, tool);
  }

  registerAll(tools: Tool[]): void {
    for (const tool of tools) {
      this.register(tool);
    }
  }

  unregisterBySource(source: Tool["source"]): number {
    let removed = 0;
    for (const [name, tool] of this.tools.entries()) {
      if (tool.source === source) {
        this.tools.delete(name);
        removed++;
      }
    }
    return removed;
  }

  get(name: string): Tool | undefined {
    return this.tools.get(name);
  }

  list(): Tool[] {
    return [...this.tools.values()];
  }

  toSpecs(): ToolSpec[] {
    return this.list().map((t) => ({
      name: t.name,
      description: t.description,
      parameters: t.parameters,
    }));
  }
}
