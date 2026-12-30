import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  McpConnectionLoader,
  type LoadMcpServers,
} from "../src/tools/mcp-loader.ts";
import type {
  McpServerLoadResult,
} from "../src/tools/mcp-client.ts";
import type { Tool } from "../src/tools/types.ts";
import { ToolRegistry } from "../src/tools/registry.ts";

function deferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

function tool(name: string): Tool {
  return {
    name,
    source: "mcp",
    description: name,
    parameters: { type: "object", properties: {} },
    execute: async () => ({ output: "ok", isError: false }),
  };
}

function result(name: string, extra?: Partial<McpServerLoadResult>): McpServerLoadResult {
  return {
    tools: [tool(`mcp__${name}__remote-tool`)],
    clients: [],
    statuses: [{
      name,
      transport: "http",
      connected: true,
      toolCount: 1,
      tools: [`mcp__${name}__remote-tool`],
    }],
    ...extra,
  };
}

describe("background MCP connection loader", () => {
  it("gates turns through config discovery and reconnection, then follows the newest reload", async () => {
    const configGate = deferred();
    const firstLoadGate = deferred();
    const secondLoadGate = deferred();
    const loads: string[] = [];
    const loadServers: LoadMcpServers = async (configs, events) => {
      for (const name of Object.keys(configs)) {
        loads.push(name);
        const gate = loads.length === 1 ? firstLoadGate : secondLoadGate;
        await gate.promise;
        events.onServerLoaded?.(result(name));
      }
    };
    const tools = new ToolRegistry();
    const loader = new McpConnectionLoader({
      tools,
      loadServers,
      loadConfigs: async () => {
        await configGate.promise;
        return { remote: { url: "https://example.test/mcp" } };
      },
    });

    loader.start({ remote: { url: "https://example.test/mcp" } });
    firstLoadGate.resolve();
    await loader.waitForTools();
    assert.ok(tools.get("mcp__remote__remote-tool"));

    const reload = loader.reload();
    let earlyWaiterDone = false;
    const earlyWaiter = loader.waitForTools().then(() => {
      earlyWaiterDone = true;
    });
    await Promise.resolve();
    assert.equal(earlyWaiterDone, false, "waiter passed before config discovery finished");
    assert.equal(tools.get("mcp__remote__remote-tool"), undefined);

    configGate.resolve();
    await Promise.resolve();
    let lateWaiterDone = false;
    const lateWaiter = loader.waitForTools().then(() => {
      lateWaiterDone = true;
    });
    await Promise.resolve();
    assert.equal(lateWaiterDone, false, "waiter passed before reconnection finished");

    // Supersede the reload. Waiters must follow the newest load, not the old gate.
    const supersededReload = loader.reload();
    await Promise.resolve();
    assert.equal(earlyWaiterDone, false, "old reload released an early waiter");
    assert.equal(lateWaiterDone, false, "old reload released a later waiter");
    secondLoadGate.resolve();
    await Promise.all([reload, supersededReload, earlyWaiter, lateWaiter]);
    assert.ok(earlyWaiterDone && lateWaiterDone);
    assert.ok(tools.get("mcp__remote__remote-tool"));
    loader.close();
  });

  it("finalizes statuses when reload config discovery fails", async () => {
    const loadServers: LoadMcpServers = async (_configs, events) => {
      events.onServerLoaded?.(result("remote"));
    };
    const tools = new ToolRegistry();
    const loader = new McpConnectionLoader({
      tools,
      loadServers,
      loadConfigs: async () => {
        throw new Error("bad config");
      },
    });
    loader.start({ remote: { url: "https://example.test/mcp" } });
    await loader.waitForTools();
    const statuses = await loader.reload();
    assert.deepEqual(
      statuses.map((status) => [status.name, status.connected, status.connecting, status.error]),
      [["remote", false, false, "bad config"]],
    );
    assert.equal(tools.get("mcp__remote__remote-tool"), undefined);
    loader.close();
  });

  it("ignores a stale load failure while a newer load is pending", async () => {
    const staleGate = deferred();
    const freshGate = deferred();
    const warnings: string[] = [];
    let loadServers: LoadMcpServers = async (_configs, _events) => {
      await staleGate.promise;
      throw new Error("stale failure");
    };
    const tools = new ToolRegistry();
    const loader = new McpConnectionLoader({
      tools,
      onWarning: (message) => warnings.push(message),
      loadServers: (configs, events) => loadServers(configs, events),
      loadConfigs: async () => ({ fresh: { url: "https://fresh.test/mcp" } }),
    });
    loader.start({ stale: { url: "https://stale.test/mcp" } });
    loadServers = async (configs, events) => {
      for (const name of Object.keys(configs)) {
        await freshGate.promise;
        events.onServerLoaded?.(result(name));
      }
    };
    loader.start({ fresh: { url: "https://fresh.test/mcp" } });
    staleGate.resolve();
    await Promise.resolve();
    assert.deepEqual(warnings, []);
    assert.deepEqual(
      loader.getStatuses().map((status) => [status.name, status.connecting, status.error]),
      [["fresh", true, undefined]],
    );
    freshGate.resolve();
    await loader.waitForTools();
    assert.ok(tools.get("mcp__fresh__remote-tool"));
    loader.close();
  });

  it("replaces a completed prior start with a disjoint config", async () => {
    const closed: string[] = [];
    const loadServers: LoadMcpServers = async (configs, events) => {
      for (const name of Object.keys(configs)) {
        events.onClientCreated?.({
          serverName: name,
          transport: "stdio",
          close: () => closed.push(name),
          async initialize() {},
          supportsResources: () => false,
          async listTools() { return []; },
          async listResources() { return []; },
          async readResource() { return ""; },
        });
        events.onServerLoaded?.(result(name));
      }
    };
    const tools = new ToolRegistry();
    const loader = new McpConnectionLoader({
      tools,
      loadServers,
      loadConfigs: async () => ({ fresh: { url: "https://fresh.test/mcp" } }),
    });
    loader.start({ old: { url: "https://old.test/mcp" } });
    await loader.waitForTools();
    assert.ok(tools.get("mcp__old__remote-tool"));
    loader.start({ fresh: { url: "https://fresh.test/mcp" } });
    await loader.waitForTools();
    assert.equal(tools.get("mcp__old__remote-tool"), undefined);
    assert.ok(tools.get("mcp__fresh__remote-tool"));
    assert.deepEqual(closed, ["old"]);
    loader.close();
  });

  it("ignores tools from a superseded load and closes stale clients", async () => {
    const staleGate = deferred();
    const closed: string[] = [];
    const makeLoad = (stale: boolean): LoadMcpServers => async (configs, events) => {
      for (const [name] of Object.entries(configs)) {
        if (stale) await staleGate.promise;
        events.onClientCreated?.({
          serverName: name,
          transport: "stdio",
          close: () => closed.push(name),
          async initialize() {},
          supportsResources: () => false,
          async listTools() { return []; },
          async listResources() { return []; },
          async readResource() { return ""; },
        });
        events.onServerLoaded?.(result(name));
      }
    };
    let loadServers = makeLoad(true);
    const tools = new ToolRegistry();
    const loader = new McpConnectionLoader({
      tools,
      loadServers: (configs, events) => loadServers(configs, events),
      loadConfigs: async () => ({ fresh: { url: "https://fresh.test/mcp" } }),
    });
    loader.start({ stale: { url: "https://stale.test/mcp" } });
    loadServers = makeLoad(false);
    loader.start({ fresh: { url: "https://fresh.test/mcp" } });
    staleGate.resolve();
    await loader.waitForTools();
    assert.equal(tools.get("mcp__stale__remote-tool"), undefined);
    assert.ok(tools.get("mcp__fresh__remote-tool"));
    assert.deepEqual(closed, ["stale"]);
    loader.close();
  });
});
