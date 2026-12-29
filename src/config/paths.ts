import { homedir } from "node:os";
import { join } from "node:path";

/** Directory for mcp's own state (sessions, memories, routing). */
export function mcpHome(): string {
  return process.env.MCP_HOME ?? join(homedir(), ".mcp");
}
