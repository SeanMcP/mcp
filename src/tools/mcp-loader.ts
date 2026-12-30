import type { McpServerConfig } from "../config/types.ts";
import {
  loadMcpServerTools,
  type McpClient,
  type McpServerLoadResult,
  type McpServerStatus,
} from "./mcp-client.ts";
import type { ToolRegistry } from "./registry.ts";

export interface McpLoadEvents {
  onClientCreated?: (client: McpClient) => void;
  onServerLoaded?: (result: McpServerLoadResult) => void;
}

/** Loads all configured servers. Implementations call events as work finishes. */
export type LoadMcpServers = (
  configs: Record<string, McpServerConfig>,
  events: McpLoadEvents,
) => Promise<void>;

export interface McpConnectionLoaderOptions {
  tools: ToolRegistry;
  loadConfigs: () => Promise<Record<string, McpServerConfig>>;
  loadServers?: LoadMcpServers;
  onWarning?: (message: string) => void;
}

interface CurrentLoad {
  generation: number;
  promise: Promise<void>;
}

/**
 * Owns background MCP connections. `waitForTools` always follows the newest
 * load, so a turn never proceeds against a superseded set of tools.
 */
export class McpConnectionLoader {
  private readonly tools: ToolRegistry;
  private readonly loadConfigs: () => Promise<Record<string, McpServerConfig>>;
  private readonly loadServers: LoadMcpServers;
  private readonly onWarning?: (message: string) => void;
  private readonly clients = new Set<McpClient>();
  private generation = 0;
  private configs: Record<string, McpServerConfig> = {};
  private statuses: McpServerStatus[] = [];
  private statusCallback: (() => void) | undefined;
  private currentLoad: CurrentLoad = {
    generation: 0,
    promise: Promise.resolve(),
  };

  constructor(options: McpConnectionLoaderOptions) {
    this.tools = options.tools;
    this.loadConfigs = options.loadConfigs;
    this.onWarning = options.onWarning;
    this.loadServers = options.loadServers ?? ((configs, events) =>
      defaultLoadServers(configs, events, options.onWarning));
  }

  onStatusChange(callback: () => void): void {
    this.statusCallback = callback;
  }

  getStatuses(): McpServerStatus[] {
    return this.statuses;
  }

  async waitForTools(): Promise<void> {
    while (true) {
      const load = this.currentLoad;
      await load.promise;
      if (load === this.currentLoad) return;
    }
  }

  start(configs: Record<string, McpServerConfig>): void {
    this.beginLoad(configs, ++this.generation);
  }

  async reload(): Promise<McpServerStatus[]> {
    const generation = ++this.generation;
    this.replaceClientsAndTools();
    this.markStatusesConnecting(this.configs);
    this.newLoad(generation, async () => {
      const configs = await this.loadConfigs();
      if (generation !== this.generation) return;
      this.beginLoad(configs, generation);
    });
    await this.waitForTools();
    return this.statuses;
  }

  close(): void {
    this.generation++;
    this.currentLoad = {
      generation: this.generation,
      promise: Promise.resolve(),
    };
    this.closeClients();
    this.tools.unregisterBySource("mcp");
  }

  private beginLoad(
    configs: Record<string, McpServerConfig>,
    generation: number,
  ): void {
    this.configs = configs;
    this.replaceClientsAndTools();
    this.markStatusesConnecting(configs);
    this.newLoad(generation, async () => {
      await this.loadServers(configs, {
        onClientCreated: (client) => {
          if (generation !== this.generation) {
            client.close();
            return;
          }
          this.clients.add(client);
        },
        onServerLoaded: (loaded) => {
          if (generation !== this.generation) {
            for (const client of loaded.clients) client.close();
            return;
          }
          this.tools.registerAll(loaded.tools);
          for (const status of loaded.statuses) {
            const index = this.statuses.findIndex((item) => item.name === status.name);
            if (index === -1) this.statuses.push(status);
            else this.statuses[index] = status;
          }
          this.statusCallback?.();
        },
      });
    });
  }

  private replaceClientsAndTools(): void {
    this.closeClients();
    this.tools.unregisterBySource("mcp");
  }

  private closeClients(): void {
    for (const client of this.clients) client.close();
    this.clients.clear();
  }

  private markStatusesConnecting(
    configs: Record<string, McpServerConfig>,
  ): void {
    this.statuses = Object.entries(configs).map(([name, config]) => ({
      name,
      transport: "url" in config ? "http" : "stdio",
      connected: false,
      connecting: true,
      toolCount: 0,
      tools: [],
    }));
    this.statusCallback?.();
  }

  private failUnresolvedStatuses(message: string): void {
    let changed = false;
    for (const status of this.statuses) {
      if (!status.connected && status.connecting) {
        status.connected = false;
        status.connecting = false;
        status.toolCount = 0;
        status.tools = [];
        status.error = message;
        changed = true;
      }
    }
    if (changed) this.statusCallback?.();
  }

  private newLoad(
    generation: number,
    body: () => Promise<void> = async () => {},
  ): void {
    const promise = (async () => {
      let finished = false;
      try {
        await body();
        finished = true;
      } catch (err) {
        // Per-server failures arrive as statuses. Ignore stale failures so an
        // old load cannot mark the newest load's servers as failed.
        if (generation !== this.generation) return;
        const message = (err as Error).message;
        this.onWarning?.(`MCP server loading failed: ${message}`);
        this.failUnresolvedStatuses(message);
        finished = true;
      }
      if (!finished) return;
    })();
    this.currentLoad = { generation, promise };
  }
}

async function defaultLoadServers(
  configs: Record<string, McpServerConfig>,
  events: McpLoadEvents,
  onWarning?: (message: string) => void,
): Promise<void> {
  await loadMcpServerTools(configs, onWarning, {
    onClientCreated: events.onClientCreated,
    onServerLoaded: events.onServerLoaded,
    onClientClosed: (client) => client.close(),
  });
}
