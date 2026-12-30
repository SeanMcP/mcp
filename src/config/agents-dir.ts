import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import type {
  AgentsContext,
  InstructionFile,
  McpServerConfig,
  Settings,
  Skill,
} from "./types.ts";

export const DEFAULT_SETTINGS: Settings = {
  defaultProvider: "openrouter",
  defaultModel: "google/gemini-4-hydrogen",
  defaultThinking: "medium",
  thinkingDisplay: "compact",
  safetyEnabled: true,
  safetyModel: "google/gemini-3.1-flash-lite",
  safetyConfidenceThreshold: 0.85,
  maxToolIterations: 40,
  preferredModelProviders: [],
};

export function normalizePreferredModelProviders(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const seen = new Set<string>();
  const result: string[] = [];
  for (const item of value) {
    if (typeof item !== "string") continue;
    const normalized = item.trim().toLowerCase();
    if (!normalized || seen.has(normalized)) continue;
    seen.add(normalized);
    result.push(normalized);
  }
  return result;
}

async function readJsonFile<T>(filePath: string): Promise<T | null> {
  try {
    const raw = await readFile(filePath, "utf8");
    return JSON.parse(raw) as T;
  } catch {
    return null;
  }
}

async function readTextFile(filePath: string): Promise<string | null> {
  try {
    return await readFile(filePath, "utf8");
  } catch {
    return null;
  }
}

export function parseSkillFrontmatter(content: string): {
  name?: string;
  description?: string;
} {
  const match = content.match(/^---\r?\n([\s\S]*?)\r?\n---/);
  if (!match) return {};

  const result: { name?: string; description?: string } = {};
  for (const line of match[1].split(/\r?\n/)) {
    const sep = line.indexOf(":");
    if (sep === -1) continue;
    const key = line.slice(0, sep).trim();
    const rawValue = line.slice(sep + 1).trim();
    const value = rawValue.replace(/^["']|["']$/g, "");
    if (key === "name" && value) result.name = value;
    if (key === "description" && value) result.description = value;
  }
  return result;
}

async function loadSkillsFromDir(
  skillsDir: string,
  source: "global" | "project",
): Promise<Skill[]> {
  let entries;
  try {
    entries = await readdir(skillsDir, { withFileTypes: true });
  } catch {
    return [];
  }

  const skills: Skill[] = [];
  for (const entry of entries) {
    if (!entry.isDirectory() && !entry.isSymbolicLink()) continue;
    const filePath = join(skillsDir, entry.name, "SKILL.md");
    const content = await readTextFile(filePath);
    if (!content) continue;

    const fm = parseSkillFrontmatter(content);
    skills.push({
      name: fm.name || entry.name,
      description: fm.description || "",
      filePath,
      source,
    });
  }
  return skills.sort((a, b) => a.name.localeCompare(b.name));
}

async function loadMcpServers(
  filePath: string,
): Promise<Record<string, McpServerConfig>> {
  const data = await readJsonFile<{
    mcpServers?: Record<string, McpServerConfig>;
  }>(filePath);
  if (!data?.mcpServers || typeof data.mcpServers !== "object") return {};
  return data.mcpServers;
}

export interface LoadMcpConfigOptions {
  cwd?: string;
  homeDir?: string;
  agentsDir?: string;
}

/** Loads only MCP server config, without rereading settings, skills, or tools. */
export async function loadMcpConfig(
  options: LoadMcpConfigOptions = {},
): Promise<Record<string, McpServerConfig>> {
  const home = options.homeDir ?? homedir();
  const cwd = resolve(options.cwd ?? process.cwd());
  const agentsDir = options.agentsDir ?? join(home, ".agents");
  const projectAgentsDir = join(cwd, ".agents");
  const [globalMcp, projectAgentsMcp, projectRootMcp] = await Promise.all([
    loadMcpServers(join(agentsDir, "mcp.json")),
    loadMcpServers(join(projectAgentsDir, "mcp.json")),
    loadMcpServers(join(cwd, ".mcp.json")),
  ]);
  return {
    ...globalMcp,
    ...projectAgentsMcp,
    ...projectRootMcp,
  };
}

async function listToolFiles(toolsDir: string): Promise<string[]> {
  let entries;
  try {
    entries = await readdir(toolsDir, { withFileTypes: true });
  } catch {
    return [];
  }
  return entries
    .filter(
      (e) =>
        (e.isFile() || e.isSymbolicLink()) &&
        (e.name.endsWith(".ts") ||
          e.name.endsWith(".js") ||
          e.name.endsWith(".mjs")) &&
        !e.name.startsWith("_"),
    )
    .map((e) => join(toolsDir, e.name))
    .sort();
}

export interface LoadAgentsOptions {
  cwd?: string;
  homeDir?: string;
  agentsDir?: string;
  piAgentDir?: string;
}

export async function loadAgentsContext(
  options: LoadAgentsOptions = {},
): Promise<AgentsContext> {
  const home = options.homeDir ?? homedir();
  const cwd = resolve(options.cwd ?? process.cwd());
  const agentsDir = options.agentsDir ?? join(home, ".agents");
  const piAgentDir = options.piAgentDir ?? join(home, ".pi", "agent");
  const projectAgentsDir = join(cwd, ".agents");

  // 1. Settings: defaults <- ~/.pi/agent/settings.json <- ~/.agents/settings.json <- <cwd>/.agents/settings.json
  const [piSettings, globalSettings, projectSettings] = await Promise.all([
    readJsonFile<Partial<Settings>>(join(piAgentDir, "settings.json")),
    readJsonFile<Partial<Settings>>(join(agentsDir, "settings.json")),
    readJsonFile<Partial<Settings>>(join(projectAgentsDir, "settings.json")),
  ]);

  const settings: Settings = {
    ...DEFAULT_SETTINGS,
    ...(piSettings?.defaultProvider
      ? { defaultProvider: piSettings.defaultProvider }
      : {}),
    ...(piSettings?.defaultModel
      ? { defaultModel: piSettings.defaultModel }
      : {}),
    ...(globalSettings ?? {}),
    ...(projectSettings ?? {}),
    preferredModelProviders: normalizePreferredModelProviders(
      projectSettings?.preferredModelProviders ??
        globalSettings?.preferredModelProviders ??
        DEFAULT_SETTINGS.preferredModelProviders,
    ),
    providerBaseUrls: {
      ...(globalSettings?.providerBaseUrls ?? {}),
      ...(projectSettings?.providerBaseUrls ?? {}),
    },
  };

  // 2. Instructions: ~/.agents/AGENTS.md, <cwd>/AGENTS.md, <cwd>/.agents/AGENTS.md
  const instructionCandidates: Array<{
    path: string;
    source: "global" | "project";
  }> = [
    { path: join(agentsDir, "AGENTS.md"), source: "global" },
    { path: join(cwd, "AGENTS.md"), source: "project" },
    { path: join(projectAgentsDir, "AGENTS.md"), source: "project" },
  ];

  const instructions: InstructionFile[] = [];
  for (const candidate of instructionCandidates) {
    const content = await readTextFile(candidate.path);
    if (content && content.trim().length > 0) {
      instructions.push({
        path: candidate.path,
        source: candidate.source,
        content: content.trim(),
      });
    }
  }

  // 3. Skills: global + project (project overrides global by name)
  const [globalSkills, projectSkills] = await Promise.all([
    loadSkillsFromDir(join(agentsDir, "skills"), "global"),
    loadSkillsFromDir(join(projectAgentsDir, "skills"), "project"),
  ]);
  const skillMap = new Map<string, Skill>();
  for (const s of globalSkills) skillMap.set(s.name, s);
  for (const s of projectSkills) skillMap.set(s.name, s);
  const skills = [...skillMap.values()].sort((a, b) =>
    a.name.localeCompare(b.name),
  );

  // 4. MCP servers: global ~/.agents/mcp.json -> project .agents/mcp.json -> project .mcp.json
  const [globalMcp, projectAgentsMcp, projectRootMcp] = await Promise.all([
    loadMcpServers(join(agentsDir, "mcp.json")),
    loadMcpServers(join(projectAgentsDir, "mcp.json")),
    loadMcpServers(join(cwd, ".mcp.json")),
  ]);
  const mcpServers: Record<string, McpServerConfig> = {
    ...globalMcp,
    ...projectAgentsMcp,
    ...projectRootMcp,
  };

  // 5. Custom tool modules: ~/.agents/tools/*.{ts,js,mjs} + <cwd>/.agents/tools/*.{ts,js,mjs}
  const [globalTools, projectTools] = await Promise.all([
    listToolFiles(join(agentsDir, "tools")),
    listToolFiles(join(projectAgentsDir, "tools")),
  ]);

  return {
    agentsDir,
    cwd,
    settings,
    instructions,
    skills,
    mcpServers,
    customToolPaths: [...globalTools, ...projectTools],
  };
}

export async function updateGlobalSettings(
  patch: Partial<Settings>,
  options: { agentsDir?: string } = {},
): Promise<string> {
  const agentsDir = options.agentsDir ?? join(homedir(), ".agents");
  const settingsPath = join(agentsDir, "settings.json");
  const existing = (await readJsonFile<Record<string, unknown>>(settingsPath)) ?? {};
  const next = {
    ...existing,
    ...patch,
  };
  await mkdir(agentsDir, { recursive: true });
  await writeFile(settingsPath, `${JSON.stringify(next, null, 2)}\n`, "utf8");
  return settingsPath;
}

export async function updateDefaultModelSetting(
  model: string,
  options: { agentsDir?: string } = {},
): Promise<string> {
  return updateGlobalSettings({ defaultModel: model }, options);
}

export async function updateDefaultThinkingSetting(
  thinking: Settings["defaultThinking"],
  options: { agentsDir?: string } = {},
): Promise<string> {
  return updateGlobalSettings({ defaultThinking: thinking }, options);
}

export async function updateThinkingDisplaySetting(
  thinkingDisplay: Settings["thinkingDisplay"],
  options: { agentsDir?: string } = {},
): Promise<string> {
  return updateGlobalSettings({ thinkingDisplay }, options);
}

export async function updatePreferredModelProvidersSetting(
  providers: string[],
  options: { agentsDir?: string } = {},
): Promise<string> {
  return updateGlobalSettings(
    { preferredModelProviders: normalizePreferredModelProviders(providers) },
    options,
  );
}

const PROVIDER_ENV_VARS: Record<string, string[]> = {
  openrouter: ["OPENROUTER_API_KEY"],
  openai: ["OPENAI_API_KEY"],
  anthropic: ["ANTHROPIC_API_KEY"],
};

function extractKeyFromAuthEntry(entry: unknown): string | undefined {
  if (typeof entry === "string" && entry.trim()) return entry.trim();
  if (entry && typeof entry === "object") {
    const obj = entry as Record<string, unknown>;
    for (const field of ["apiKey", "key", "token"]) {
      if (typeof obj[field] === "string" && obj[field].trim()) {
        return obj[field].trim();
      }
    }
  }
  return undefined;
}

export async function resolveApiKey(
  provider: string,
  options: {
    env?: NodeJS.ProcessEnv;
    homeDir?: string;
    agentsDir?: string;
    piAgentDir?: string;
  } = {},
): Promise<string | undefined> {
  const env = options.env ?? process.env;
  const home = options.homeDir ?? homedir();
  const agentsDir = options.agentsDir ?? join(home, ".agents");
  const piAgentDir = options.piAgentDir ?? join(home, ".pi", "agent");

  const envVars = PROVIDER_ENV_VARS[provider] ?? [
    `${provider.toUpperCase().replace(/[^A-Z0-9]/g, "_")}_API_KEY`,
  ];
  for (const envVar of envVars) {
    const val = env[envVar];
    if (val && val.trim()) return val.trim();
  }

  for (const authPath of [
    join(agentsDir, "auth.json"),
    join(piAgentDir, "auth.json"),
  ]) {
    const auth = await readJsonFile<Record<string, unknown>>(authPath);
    if (!auth) continue;
    const key = extractKeyFromAuthEntry(auth[provider]);
    if (key) return key;
  }

  return undefined;
}
