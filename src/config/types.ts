import type { ReasoningEffort } from "../providers/types.ts";

export type ThinkingDisplayMode = "compact" | "tail";

export interface Settings {
  defaultProvider: string;
  defaultModel: string;
  defaultThinking: ReasoningEffort;
  thinkingDisplay: ThinkingDisplayMode;
  safetyEnabled: boolean;
  safetyModel: string;
  safetyConfidenceThreshold: number;
  maxToolIterations: number;
  preferredModelProviders: string[];
  providerBaseUrls?: Record<string, string>;
}

export interface Skill {
  name: string;
  description: string;
  filePath: string;
  source: "global" | "project";
}

export interface McpStdioServerConfig {
  command: string;
  args?: string[];
  env?: Record<string, string>;
  cwd?: string;
}

export interface McpHttpServerConfig {
  url: string;
  headers?: Record<string, string>;
}

export type McpServerConfig = McpStdioServerConfig | McpHttpServerConfig;

export interface InstructionFile {
  path: string;
  source: "global" | "project";
  content: string;
}

export interface AgentsContext {
  agentsDir: string;
  cwd: string;
  settings: Settings;
  instructions: InstructionFile[];
  skills: Skill[];
  mcpServers: Record<string, McpServerConfig>;
  customToolPaths: string[];
}
