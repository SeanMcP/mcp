import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import type {
  McpHttpServerConfig,
  McpServerConfig,
  McpStdioServerConfig,
} from "../config/types.ts";
import { VERSION } from "../version.ts";
import type { Tool } from "./types.ts";

interface JsonRpcResponse {
  jsonrpc: "2.0";
  id?: number;
  result?: unknown;
  error?: { code: number; message: string; data?: unknown };
}

interface McpToolDescriptor {
  name: string;
  description?: string;
  inputSchema?: Record<string, unknown>;
}

export interface McpResourceDescriptor {
  uri: string;
  name?: string;
  description?: string;
  mimeType?: string;
}

export interface McpClient {
  readonly serverName: string;
  readonly transport: "stdio" | "http";
  initialize(): Promise<void>;
  supportsResources(): boolean;
  listTools(): Promise<Tool[]>;
  listResources(): Promise<McpResourceDescriptor[]>;
  readResource(uri: string): Promise<string>;
  close(): void;
}

export interface McpServerStatus {
  name: string;
  transport: "stdio" | "http";
  connected: boolean;
  connecting?: boolean;
  toolCount: number;
  tools: string[];
  error?: string;
}

export interface McpServerLoadResult {
  tools: Tool[];
  clients: McpClient[];
  statuses: McpServerStatus[];
}

export interface LoadMcpServerOptions {
  fetchImpl?: typeof fetch;
  onServerLoaded?: (result: McpServerLoadResult) => void;
  onClientCreated?: (client: McpClient) => void;
  onClientClosed?: (client: McpClient) => void;
}

function isHttpConfig(config: McpServerConfig): config is McpHttpServerConfig {
  return "url" in config && typeof config.url === "string";
}

function buildToolFromDescriptor(
  serverName: string,
  desc: McpToolDescriptor,
  callTool: (
    name: string,
    args: Record<string, unknown>,
  ) => Promise<{
    content?: Array<{ type: string; text?: string }>;
    isError?: boolean;
  }>,
): Tool {
  return {
    name: `mcp__${serverName}__${desc.name}`,
    source: "mcp",
    description: `[MCP:${serverName}] ${desc.description ?? desc.name}`,
    parameters: desc.inputSchema ?? { type: "object", properties: {} },
    requiresSafetyCheck: true,
    summarizeArgs: (args) => JSON.stringify(args).slice(0, 120),
    execute: async (args) => {
      try {
        const callRes = await callTool(desc.name, args);
        const text = (callRes?.content ?? [])
          .map((c) => c.text ?? JSON.stringify(c))
          .join("\n");
        return {
          output: text || "(empty response)",
          isError: Boolean(callRes?.isError),
        };
      } catch (err) {
        return {
          output: `MCP tool error: ${(err as Error).message}`,
          isError: true,
        };
      }
    },
  };
}

export function extractStderrSummary(stderr: string): string {
  const lines = stderr
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
  if (lines.length === 0) return "";

  const nonStack = lines.filter(
    (line) => !/^at\s+/.test(line) && !/^Node\.js\s+v/.test(line),
  );
  if (nonStack.length === 0) return lines[lines.length - 1];

  for (let i = nonStack.length - 1; i >= 0; i--) {
    if (/(?:^|\b)(?:\w*Error|ERR_[A-Z0-9_]+):/i.test(nonStack[i])) {
      return nonStack[i];
    }
  }
  return nonStack[nonStack.length - 1];
}

export class McpStdioClient implements McpClient {
  readonly serverName: string;
  readonly transport = "stdio" as const;
  private readonly child: ChildProcessWithoutNullStreams;
  private nextId = 1;
  private buffer = "";
  private stderrTail = "";
  private spawnError: Error | null = null;
  private readonly pending = new Map<
    number,
    { resolve: (value: unknown) => void; reject: (err: Error) => void }
  >();

  constructor(serverName: string, config: McpStdioServerConfig) {
    this.serverName = serverName;
    this.child = spawn(config.command, config.args ?? [], {
      cwd: config.cwd,
      env: { ...process.env, ...(config.env ?? {}) },
      stdio: ["pipe", "pipe", "pipe"],
    });

    this.child.on("error", (err) => {
      this.spawnError = err;
      this.rejectAll(
        new Error(`MCP server "${this.serverName}" failed to start: ${err.message}`),
      );
    });

    this.child.stderr.on("data", (chunk: Buffer) => {
      this.stderrTail = (this.stderrTail + chunk.toString("utf8")).slice(-4000);
    });

    this.child.stdout.on("data", (chunk: Buffer) => {
      this.buffer += chunk.toString("utf8");
      let newlineIdx = this.buffer.indexOf("\n");
      while (newlineIdx !== -1) {
        const line = this.buffer.slice(0, newlineIdx).trim();
        this.buffer = this.buffer.slice(newlineIdx + 1);
        if (line) this.handleLine(line);
        newlineIdx = this.buffer.indexOf("\n");
      }
    });

    this.child.on("exit", (code) => {
      const summary = extractStderrSummary(this.stderrTail);
      const detail = summary ? `: ${summary}` : "";
      this.rejectAll(
        new Error(
          `MCP server "${this.serverName}" exited (code ${code})${detail}`,
        ),
      );
    });
  }

  private rejectAll(err: Error): void {
    for (const [, waiter] of this.pending) {
      waiter.reject(err);
    }
    this.pending.clear();
  }

  private handleLine(line: string): void {
    let msg: JsonRpcResponse;
    try {
      msg = JSON.parse(line) as JsonRpcResponse;
    } catch {
      return;
    }
    if (msg.id === undefined) return;
    const waiter = this.pending.get(msg.id);
    if (!waiter) return;
    this.pending.delete(msg.id);
    if (msg.error) {
      waiter.reject(
        new Error(`MCP error (${msg.error.code}): ${msg.error.message}`),
      );
    } else {
      waiter.resolve(msg.result);
    }
  }

  private request(
    method: string,
    params?: Record<string, unknown>,
    timeoutMs = 15_000,
  ): Promise<unknown> {
    if (this.spawnError) {
      return Promise.reject(
        new Error(
          `MCP server "${this.serverName}" failed to start: ${this.spawnError.message}`,
        ),
      );
    }

    const id = this.nextId++;
    const payload = JSON.stringify({
      jsonrpc: "2.0",
      id,
      method,
      ...(params ? { params } : {}),
    });

    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(
          new Error(
            `MCP server "${this.serverName}" timed out on "${method}"`,
          ),
        );
      }, timeoutMs);

      this.pending.set(id, {
        resolve: (value) => {
          clearTimeout(timer);
          resolve(value);
        },
        reject: (err) => {
          clearTimeout(timer);
          reject(err);
        },
      });

      this.child.stdin.write(`${payload}\n`, (err) => {
        if (err) {
          const waiter = this.pending.get(id);
          if (waiter) {
            this.pending.delete(id);
            waiter.reject(err);
          }
        }
      });
    });
  }

  private notify(method: string, params?: Record<string, unknown>): void {
    if (this.spawnError || this.child.killed) return;
    const payload = JSON.stringify({
      jsonrpc: "2.0",
      method,
      ...(params ? { params } : {}),
    });
    this.child.stdin.write(`${payload}\n`);
  }

  private capabilities: Record<string, unknown> = {};

  async initialize(): Promise<void> {
    const res = (await this.request("initialize", {
      protocolVersion: "2024-11-05",
      capabilities: {},
      clientInfo: { name: "mcp", version: VERSION },
    })) as { capabilities?: Record<string, unknown> } | undefined;
    this.capabilities = res?.capabilities ?? {};
    this.notify("notifications/initialized");
  }

  supportsResources(): boolean {
    return Boolean(this.capabilities.resources);
  }

  async listTools(): Promise<Tool[]> {
    const descriptors: McpToolDescriptor[] = [];
    let cursor: string | undefined;
    do {
      const res = (await this.request(
        "tools/list",
        cursor ? { cursor } : undefined,
      )) as {
        tools?: McpToolDescriptor[];
        nextCursor?: string;
      };
      if (res?.tools) descriptors.push(...res.tools);
      cursor = res?.nextCursor;
    } while (cursor);

    return descriptors.map((desc) =>
      buildToolFromDescriptor(this.serverName, desc, (name, args) =>
        this.request("tools/call", { name, arguments: args }, 60_000) as Promise<{
          content?: Array<{ type: string; text?: string }>;
          isError?: boolean;
        }>,
      ),
    );
  }

  async listResources(): Promise<McpResourceDescriptor[]> {
    try {
      const resources: McpResourceDescriptor[] = [];
      let cursor: string | undefined;
      do {
        const res = (await this.request(
          "resources/list",
          cursor ? { cursor } : undefined,
        )) as {
          resources?: McpResourceDescriptor[];
          nextCursor?: string;
        };
        if (res?.resources) resources.push(...res.resources);
        cursor = res?.nextCursor;
      } while (cursor);
      return resources;
    } catch {
      return [];
    }
  }

  async readResource(uri: string): Promise<string> {
    const res = (await this.request("resources/read", { uri }, 30_000)) as {
      contents?: Array<{ uri?: string; text?: string; blob?: string; mimeType?: string }>;
    };
    const parts = (res?.contents ?? []).map((c) => {
      if (typeof c.text === "string") return c.text;
      if (typeof c.blob === "string") return `[binary ${c.mimeType ?? "data"}: ${c.blob.length} base64 chars]`;
      return JSON.stringify(c);
    });
    return parts.join("\n") || "(empty resource)";
  }

  close(): void {
    if (!this.child.killed) {
      this.child.kill("SIGTERM");
    }
  }
}

function parseSseJsonRpc(body: string, expectedId: number): JsonRpcResponse | null {
  let fallback: JsonRpcResponse | null = null;
  for (const rawLine of body.split(/\r?\n/)) {
    if (!rawLine.startsWith("data:")) continue;
    const data = rawLine.slice(5).trim();
    if (!data || data === "[DONE]") continue;
    try {
      const msg = JSON.parse(data) as JsonRpcResponse;
      if (msg.id === expectedId) return msg;
      if (msg.id !== undefined) fallback = msg;
    } catch {
      // Ignore non-JSON SSE data lines.
    }
  }
  return fallback;
}

export class McpHttpClient implements McpClient {
  readonly serverName: string;
  readonly transport = "http" as const;
  private readonly url: string;
  private readonly headers: Record<string, string>;
  private readonly fetchImpl: typeof fetch;
  private sessionId: string | undefined;
  private nextId = 1;

  constructor(
    serverName: string,
    config: McpHttpServerConfig,
    options: { fetchImpl?: typeof fetch } = {},
  ) {
    this.serverName = serverName;
    this.url = config.url;
    this.headers = config.headers ?? {};
    this.fetchImpl = options.fetchImpl ?? fetch;
  }

  private async request(
    method: string,
    params?: Record<string, unknown>,
    timeoutMs = 15_000,
  ): Promise<unknown> {
    const id = this.nextId++;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);

    try {
      const res = await this.fetchImpl(this.url, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
          ...(this.sessionId ? { "mcp-session-id": this.sessionId } : {}),
          ...this.headers,
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id,
          method,
          ...(params ? { params } : {}),
        }),
        signal: controller.signal,
      });

      const nextSession = res.headers.get("mcp-session-id");
      if (nextSession) this.sessionId = nextSession;

      if (!res.ok) {
        const text = await res.text().catch(() => "");
        throw new Error(
          `MCP HTTP ${res.status} on "${method}"${text ? `: ${text.slice(0, 200)}` : ""}`,
        );
      }

      const contentType = res.headers.get("content-type") ?? "";
      let msg: JsonRpcResponse | null;
      if (contentType.includes("text/event-stream")) {
        const text = await res.text();
        msg = parseSseJsonRpc(text, id);
      } else {
        msg = (await res.json()) as JsonRpcResponse;
      }

      if (!msg) {
        throw new Error(`Empty JSON-RPC response from "${this.serverName}"`);
      }
      if (msg.error) {
        throw new Error(`MCP error (${msg.error.code}): ${msg.error.message}`);
      }
      return msg.result;
    } catch (err) {
      if ((err as Error).name === "AbortError") {
        throw new Error(
          `MCP server "${this.serverName}" timed out on "${method}"`,
        );
      }
      throw err;
    } finally {
      clearTimeout(timer);
    }
  }

  private async notify(
    method: string,
    params?: Record<string, unknown>,
  ): Promise<void> {
    try {
      await this.fetchImpl(this.url, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
          ...(this.sessionId ? { "mcp-session-id": this.sessionId } : {}),
          ...this.headers,
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          method,
          ...(params ? { params } : {}),
        }),
      });
    } catch {
      // Best-effort notification.
    }
  }

  private capabilities: Record<string, unknown> = {};

  async initialize(): Promise<void> {
    const res = (await this.request("initialize", {
      protocolVersion: "2024-11-05",
      capabilities: {},
      clientInfo: { name: "mcp", version: VERSION },
    })) as { capabilities?: Record<string, unknown> } | undefined;
    this.capabilities = res?.capabilities ?? {};
    await this.notify("notifications/initialized");
  }

  supportsResources(): boolean {
    return Boolean(this.capabilities.resources);
  }

  async listTools(): Promise<Tool[]> {
    const descriptors: McpToolDescriptor[] = [];
    let cursor: string | undefined;
    do {
      const res = (await this.request(
        "tools/list",
        cursor ? { cursor } : undefined,
      )) as {
        tools?: McpToolDescriptor[];
        nextCursor?: string;
      };
      if (res?.tools) descriptors.push(...res.tools);
      cursor = res?.nextCursor;
    } while (cursor);

    return descriptors.map((desc) =>
      buildToolFromDescriptor(this.serverName, desc, (name, args) =>
        this.request("tools/call", { name, arguments: args }, 60_000) as Promise<{
          content?: Array<{ type: string; text?: string }>;
          isError?: boolean;
        }>,
      ),
    );
  }

  async listResources(): Promise<McpResourceDescriptor[]> {
    try {
      const resources: McpResourceDescriptor[] = [];
      let cursor: string | undefined;
      do {
        const res = (await this.request(
          "resources/list",
          cursor ? { cursor } : undefined,
        )) as {
          resources?: McpResourceDescriptor[];
          nextCursor?: string;
        };
        if (res?.resources) resources.push(...res.resources);
        cursor = res?.nextCursor;
      } while (cursor);
      return resources;
    } catch {
      return [];
    }
  }

  async readResource(uri: string): Promise<string> {
    const res = (await this.request("resources/read", { uri }, 30_000)) as {
      contents?: Array<{ uri?: string; text?: string; blob?: string; mimeType?: string }>;
    };
    const parts = (res?.contents ?? []).map((c) => {
      if (typeof c.text === "string") return c.text;
      if (typeof c.blob === "string") return `[binary ${c.mimeType ?? "data"}: ${c.blob.length} base64 chars]`;
      return JSON.stringify(c);
    });
    return parts.join("\n") || "(empty resource)";
  }

  close(): void {
    // Stateless HTTP transport; no child process to terminate.
  }
}

function buildResourceTools(client: McpClient): Tool[] {
  return [
    {
      name: `mcp__${client.serverName}__list_resources`,
      source: "mcp",
      description: `[MCP:${client.serverName}] List available resources exposed by this MCP server.`,
      parameters: { type: "object", properties: {} },
      requiresSafetyCheck: false,
      summarizeArgs: () => "",
      execute: async () => {
        const resources = await client.listResources();
        if (resources.length === 0) {
          return { output: "(no resources)", isError: false };
        }
        const lines = resources.map((r) =>
          [r.uri, r.name ? `(${r.name})` : "", r.description ? `— ${r.description}` : ""]
            .filter(Boolean)
            .join(" "),
        );
        return { output: lines.join("\n"), isError: false };
      },
    },
    {
      name: `mcp__${client.serverName}__read_resource`,
      source: "mcp",
      description: `[MCP:${client.serverName}] Read an MCP resource by URI.`,
      parameters: {
        type: "object",
        properties: {
          uri: { type: "string", description: "Resource URI to read" },
        },
        required: ["uri"],
      },
      requiresSafetyCheck: false,
      summarizeArgs: (args) => String(args.uri ?? ""),
      execute: async (args) => {
        const uri = String(args.uri ?? "");
        if (!uri) {
          return { output: "Missing required parameter: uri", isError: true };
        }
        try {
          const text = await client.readResource(uri);
          return { output: text, isError: false };
        } catch (err) {
          return {
            output: `MCP resource error: ${(err as Error).message}`,
            isError: true,
          };
        }
      },
    },
  ];
}

export async function loadMcpServerTools(
  configs: Record<string, McpServerConfig>,
  onWarning?: (msg: string) => void,
  options: LoadMcpServerOptions = {},
): Promise<McpServerLoadResult> {
  const entries = Object.entries(configs);
  const loaded = await Promise.all(
    entries.map(async ([name, config]): Promise<McpServerLoadResult> => {
      const transport: "stdio" | "http" = isHttpConfig(config) ? "http" : "stdio";
      const client: McpClient = isHttpConfig(config)
        ? new McpHttpClient(name, config, { fetchImpl: options.fetchImpl })
        : new McpStdioClient(name, config);
      options.onClientCreated?.(client);

      try {
        await client.initialize();
        const serverTools = await client.listTools();
        if (client.supportsResources()) {
          const resources = await client.listResources();
          if (resources.length > 0) {
            serverTools.push(...buildResourceTools(client));
          }
        }
        const result = {
          tools: serverTools,
          clients: [client],
          statuses: [{
            name,
            transport,
            connected: true,
            toolCount: serverTools.length,
            tools: serverTools.map((t) => t.name),
          }],
        } satisfies McpServerLoadResult;
        options.onServerLoaded?.(result);
        return result;
      } catch (err) {
        client.close();
        options.onClientClosed?.(client);
        const message = (err as Error).message;
        const result = {
          tools: [],
          clients: [],
          statuses: [{
            name,
            transport,
            connected: false,
            toolCount: 0,
            tools: [],
            error: message,
          }],
        } satisfies McpServerLoadResult;
        options.onServerLoaded?.(result);
        onWarning?.(`Skipped MCP server "${name}": ${message}`);
        return result;
      }
    }),
  );

  return {
    tools: loaded.flatMap((result) => result.tools),
    clients: loaded.flatMap((result) => result.clients),
    statuses: loaded.flatMap((result) => result.statuses),
  };
}
