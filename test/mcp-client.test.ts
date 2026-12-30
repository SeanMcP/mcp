import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  extractStderrSummary,
  loadMcpServerTools,
} from "../src/tools/mcp-client.ts";
import { VERSION } from "../src/version.ts";

describe("MCP client (stdio + HTTP)", () => {
  it("connects to a stdio MCP server, handles pagination, and executes tools", async () => {
    const serverScript = `
      const rl = require("node:readline").createInterface({ input: process.stdin });
      rl.on("line", (line) => {
        if (!line.trim()) return;
        const msg = JSON.parse(line);
        if (msg.id === undefined) return;
        if (msg.method === "initialize") {
          if (msg.params.clientInfo.version !== ${JSON.stringify(VERSION)}) {
            process.stdout.write(JSON.stringify({
              jsonrpc: "2.0",
              id: msg.id,
              error: { code: -32602, message: "unexpected client version" }
            }) + "\\n");
            return;
          }
          process.stdout.write(JSON.stringify({
            jsonrpc: "2.0",
            id: msg.id,
            result: { protocolVersion: "2024-11-05", capabilities: {}, serverInfo: { name: "mock", version: "1.0.0" } }
          }) + "\\n");
        } else if (msg.method === "tools/list") {
          if (!msg.params?.cursor) {
            process.stdout.write(JSON.stringify({
              jsonrpc: "2.0",
              id: msg.id,
              result: {
                tools: [{ name: "echo", description: "Echo text", inputSchema: { type: "object", properties: { text: { type: "string" } } } }],
                nextCursor: "page2"
              }
            }) + "\\n");
          } else {
            process.stdout.write(JSON.stringify({
              jsonrpc: "2.0",
              id: msg.id,
              result: {
                tools: [{ name: "ping", description: "Ping" }]
              }
            }) + "\\n");
          }
        } else if (msg.method === "tools/call") {
          process.stdout.write(JSON.stringify({
            jsonrpc: "2.0",
            id: msg.id,
            result: { content: [{ type: "text", text: "echo:" + (msg.params.arguments.text || "") }] }
          }) + "\\n");
        }
      });
    `;

    const { tools, clients, statuses } = await loadMcpServerTools({
      demo: { command: process.execPath, args: ["-e", serverScript] },
    });

    try {
      assert.equal(statuses.length, 1);
      assert.equal(statuses[0].connected, true);
      assert.equal(statuses[0].transport, "stdio");
      assert.equal(statuses[0].toolCount, 2);
      assert.deepEqual(
        tools.map((t) => t.name),
        ["mcp__demo__echo", "mcp__demo__ping"],
      );

      const res = await tools[0].execute({ text: "hello" }, { cwd: process.cwd(), skills: [] });
      assert.equal(res.isError, false);
      assert.equal(res.output, "echo:hello");
    } finally {
      for (const c of clients) c.close();
    }
  });

  it("initializes configured servers concurrently", async () => {
    const delays = { slow: 80, fast: 10 };
    const mockFetch = (name: keyof typeof delays): typeof fetch =>
      async (_url, init) => {
        const body = JSON.parse(String(init?.body)) as { id?: number; method: string };
        if (body.method === "notifications/initialized") {
          return new Response(null, { status: 202 });
        }
        await new Promise((resolve) => setTimeout(resolve, delays[name]));
        const result = body.method === "initialize"
          ? { capabilities: {} }
          : { tools: [{ name: `${name}-tool` }] };
        return new Response(
          JSON.stringify({ jsonrpc: "2.0", id: body.id, result }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      };

    const activeRequests = new Set<string>();
    let maxActiveRequests = 0;
    const trackedFetch = (name: keyof typeof delays): typeof fetch =>
      async (url, init) => {
        activeRequests.add(name);
        maxActiveRequests = Math.max(maxActiveRequests, activeRequests.size);
        try {
          return await mockFetch(name)(url, init);
        } finally {
          activeRequests.delete(name);
        }
      };

    const { clients, statuses } = await loadMcpServerTools(
      {
        slow: { url: "https://slow.test/mcp" },
        fast: { url: "https://fast.test/mcp" },
      },
      undefined,
      {
        fetchImpl: ((url, init) =>
          trackedFetch(String(url).includes("slow") ? "slow" : "fast")(url, init)) as typeof fetch,
      },
    );

    try {
      assert.equal(statuses.length, 2);
      assert.equal(maxActiveRequests, 2, "server requests should overlap");
    } finally {
      for (const client of clients) client.close();
    }
  });

  it("handles missing stdio binaries gracefully without uncaught errors", async () => {
    const warnings: string[] = [];
    const { tools, clients, statuses } = await loadMcpServerTools(
      {
        broken: { command: "nonexistent-mcp-binary-xyz-12345" },
      },
      (w) => warnings.push(w),
    );

    assert.equal(tools.length, 0);
    assert.equal(clients.length, 0);
    assert.equal(statuses.length, 1);
    assert.equal(statuses[0].connected, false);
    assert.ok(statuses[0].error?.includes("failed to start"));
    assert.equal(warnings.length, 1);
  });

  it("connects to an HTTP/SSE MCP server and forwards session headers", async () => {
    const seenSessions: Array<string | null> = [];
    let initializeVersion: string | undefined;
    const mockFetch: typeof fetch = async (_url, init) => {
      const headers = new Headers(init?.headers);
      seenSessions.push(headers.get("mcp-session-id"));
      const body = JSON.parse(String(init?.body)) as {
        id?: number;
        method: string;
        params?: {
          name?: string;
          arguments?: Record<string, unknown>;
          clientInfo?: { version?: string };
        };
      };

      if (body.method === "initialize") {
        initializeVersion = body.params?.clientInfo?.version;
        return new Response(
          JSON.stringify({
            jsonrpc: "2.0",
            id: body.id,
            result: {
              protocolVersion: "2024-11-05",
              capabilities: { resources: {} },
            },
          }),
          {
            status: 200,
            headers: {
              "content-type": "application/json",
              "mcp-session-id": "sess-42",
            },
          },
        );
      }
      if (body.method === "notifications/initialized") {
        return new Response(null, { status: 202 });
      }
      if (body.method === "tools/list") {
        // Test SSE response format
        const sse = `event: message\ndata: ${JSON.stringify({
          jsonrpc: "2.0",
          id: body.id,
          result: {
            tools: [{ name: "greet", description: "Greet user" }],
          },
        })}\n\n`;
        return new Response(sse, {
          status: 200,
          headers: { "content-type": "text/event-stream" },
        });
      }
      if (body.method === "tools/call") {
        return new Response(
          JSON.stringify({
            jsonrpc: "2.0",
            id: body.id,
            result: {
              content: [
                { type: "text", text: `hi ${body.params?.arguments?.who}` },
              ],
            },
          }),
          {
            status: 200,
            headers: { "content-type": "application/json" },
          },
        );
      } else if (body.method === "resources/list") {
        return new Response(
          JSON.stringify({
            jsonrpc: "2.0",
            id: body.id,
            result: {
              resources: [
                { uri: "doc://readme", name: "Readme", description: "Project docs" },
              ],
            },
          }),
          {
            status: 200,
            headers: { "content-type": "application/json" },
          },
        );
      } else if (body.method === "resources/read") {
        return new Response(
          JSON.stringify({
            jsonrpc: "2.0",
            id: body.id,
            result: {
              contents: [{ uri: "doc://readme", text: "# Hello MCP" }],
            },
          }),
          {
            status: 200,
            headers: { "content-type": "application/json" },
          },
        );
      }
      return new Response("not found", { status: 404 });
    };

    const { tools, statuses } = await loadMcpServerTools(
      {
        remote: {
          url: "https://example.test/mcp",
          headers: { authorization: "Bearer token" },
        },
      },
      undefined,
      { fetchImpl: mockFetch },
    );

    assert.equal(statuses.length, 1);
    assert.equal(statuses[0].connected, true);
    assert.equal(statuses[0].transport, "http");
    assert.equal(initializeVersion, VERSION);
    assert.equal(tools.length, 3);
    assert.deepEqual(
      tools.map((t) => t.name),
      [
        "mcp__remote__greet",
        "mcp__remote__list_resources",
        "mcp__remote__read_resource",
      ],
    );

    const res = await tools[0].execute({ who: "sean" }, { cwd: process.cwd(), skills: [] });
    assert.equal(res.isError, false);
    assert.equal(res.output, "hi sean");

    const listed = await tools[1].execute({}, { cwd: process.cwd(), skills: [] });
    assert.match(listed.output, /doc:\/\/readme/);

    const read = await tools[2].execute(
      { uri: "doc://readme" },
      { cwd: process.cwd(), skills: [] },
    );
    assert.equal(read.output, "# Hello MCP");

    assert.equal(seenSessions[0], null);
    assert.equal(seenSessions[seenSessions.length - 1], "sess-42");
  });

  it("extracts the actual error line instead of a Node stack frame from stderr", () => {
    const stderr = [
      "Error: Dynamic client registration is not supported",
      "    at registerClient (file:///tmp/mcp-remote/dist/chunk.js:100:11)",
      "    at async StreamableHTTPClientTransport._send (file:///tmp/mcp-remote/dist/chunk.js:37373:15)",
      "Node.js v22.14.0",
    ].join("\n");
    assert.equal(
      extractStderrSummary(stderr),
      "Error: Dynamic client registration is not supported",
    );
  });
});
