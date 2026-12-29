import { randomBytes } from "node:crypto";
import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, join } from "node:path";
import type { Message } from "../providers/types.ts";

export interface SessionData {
  id: string;
  title: string;
  cwd: string;
  provider: string;
  model: string;
  createdAt: string;
  updatedAt: string;
  messages: Message[];
}

export interface SessionSummary {
  id: string;
  title: string;
  cwd: string;
  provider: string;
  model: string;
  createdAt: string;
  updatedAt: string;
  messageCount: number;
}

export function generateSessionId(now = new Date()): string {
  const pad = (n: number) => String(n).padStart(2, "0");
  const stamp = [
    now.getFullYear(),
    pad(now.getMonth() + 1),
    pad(now.getDate()),
    "-",
    pad(now.getHours()),
    pad(now.getMinutes()),
    pad(now.getSeconds()),
  ].join("");
  const suffix = randomBytes(2).toString("hex");
  return `${stamp}-${suffix}`;
}

export function deriveSessionTitle(messages: readonly Message[]): string {
  const firstUser = messages.find(
    (m) =>
      m.role === "user" &&
      (m.content.trim().length > 0 || (m.images?.length ?? 0) > 0),
  );
  if (!firstUser) return "(untitled session)";
  const text = firstUser.content.replace(/\s+/g, " ").trim();
  const base =
    text ||
    `[${firstUser.role === "user" ? (firstUser.images?.length ?? 0) : 0} image(s)]`;
  return base.length > 72 ? `${base.slice(0, 71)}…` : base;
}

export function formatRelativeTime(isoDate: string, nowMs = Date.now()): string {
  const thenMs = Date.parse(isoDate);
  if (Number.isNaN(thenMs)) return isoDate;
  const diffSec = Math.max(0, Math.floor((nowMs - thenMs) / 1000));
  if (diffSec < 60) return "just now";
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return `${diffMin}m ago`;
  const diffHr = Math.floor(diffMin / 60);
  if (diffHr < 24) return `${diffHr}h ago`;
  const diffDay = Math.floor(diffHr / 24);
  if (diffDay < 30) return `${diffDay}d ago`;
  return isoDate.slice(0, 10);
}

export function formatSessionLine(
  summary: SessionSummary,
  nowMs = Date.now(),
): string {
  const project = basename(summary.cwd) || summary.cwd;
  const when = formatRelativeTime(summary.updatedAt, nowMs);
  const turns = summary.messageCount;
  return `${summary.title} · ${project} · ${when} (${turns} msg${turns === 1 ? "" : "s"}) [${summary.id}]`;
}

export class SessionStore {
  readonly sessionsDir: string;

  constructor(options: { mcpDir?: string; homeDir?: string } = {}) {
    const base =
      options.mcpDir ??
      process.env.MCP_HOME ??
      join(options.homeDir ?? homedir(), ".mcp");
    this.sessionsDir = join(base, "sessions");
  }

  private filePath(id: string): string {
    const safeId = id.replace(/[^a-zA-Z0-9._-]/g, "_");
    return join(this.sessionsDir, `${safeId}.json`);
  }

  create(init: {
    cwd: string;
    provider: string;
    model: string;
    id?: string;
  }): SessionData {
    const now = new Date().toISOString();
    return {
      id: init.id ?? generateSessionId(),
      title: "(untitled session)",
      cwd: init.cwd,
      provider: init.provider,
      model: init.model,
      createdAt: now,
      updatedAt: now,
      messages: [],
    };
  }

  async save(session: SessionData): Promise<void> {
    await mkdir(this.sessionsDir, { recursive: true });
    session.updatedAt = new Date().toISOString();
    session.title = deriveSessionTitle(session.messages);
    await writeFile(
      this.filePath(session.id),
      JSON.stringify(session, null, 2),
      "utf8",
    );
  }

  async load(idOrPrefix: string): Promise<SessionData | null> {
    if (idOrPrefix === "latest") {
      const recent = await this.listRecent(1);
      if (recent.length === 0) return null;
      return this.loadByExactId(recent[0].id);
    }

    const exact = await this.loadByExactId(idOrPrefix);
    if (exact) return exact;

    const all = await this.listRecent(200);
    const matches = all.filter((s) => s.id.startsWith(idOrPrefix));
    if (matches.length === 1) {
      return this.loadByExactId(matches[0].id);
    }
    return null;
  }

  private async loadByExactId(id: string): Promise<SessionData | null> {
    try {
      const raw = await readFile(this.filePath(id), "utf8");
      const parsed = JSON.parse(raw) as SessionData;
      if (!parsed || typeof parsed.id !== "string" || !Array.isArray(parsed.messages)) {
        return null;
      }
      return parsed;
    } catch {
      return null;
    }
  }

  async listRecent(limit = 5): Promise<SessionSummary[]> {
    let entries;
    try {
      entries = await readdir(this.sessionsDir, { withFileTypes: true });
    } catch {
      return [];
    }

    const summaries: SessionSummary[] = [];
    for (const entry of entries) {
      if (!entry.isFile() || !entry.name.endsWith(".json")) continue;
      try {
        const raw = await readFile(join(this.sessionsDir, entry.name), "utf8");
        const parsed = JSON.parse(raw) as SessionData;
        if (!parsed?.id || !Array.isArray(parsed.messages)) continue;
        summaries.push({
          id: parsed.id,
          title: parsed.title || deriveSessionTitle(parsed.messages),
          cwd: parsed.cwd || "",
          provider: parsed.provider || "",
          model: parsed.model || "",
          createdAt: parsed.createdAt || "",
          updatedAt: parsed.updatedAt || parsed.createdAt || "",
          messageCount: parsed.messages.filter(
            (m) => m.role === "user" || m.role === "assistant",
          ).length,
        });
      } catch {
        continue;
      }
    }

    summaries.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
    return summaries.slice(0, limit);
  }
}
