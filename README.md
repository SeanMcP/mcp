# mcp

A simple, extendable terminal coding harness powered by OpenRouter (and pluggable providers) that reads conventions from `~/.agents/`.

## Setup

Requires **Node.js >= 22.18** (native TypeScript execution) and **pnpm**. Zero runtime dependencies.

Register the `mcp` command globally:

```bash
pnpm add -g link:.
```

Then run from any project:

```bash
mcp
mcp "explain the architecture of this repo"
```

## `~/.agents/` Conventions

`mcp` loads global config from `~/.agents/` and layers project overrides from `./.agents/`:

| Path | Purpose |
| --- | --- |
| `~/.agents/settings.json` | Defaults (`defaultProvider`, `defaultModel`, `safetyModel`, `safetyConfidenceThreshold`). Falls back to `~/.pi/agent/settings.json` if not set. |
| `~/.agents/auth.json` | Provider API keys. Resolution order: env var (`OPENROUTER_API_KEY`) → `~/.agents/auth.json` → `~/.pi/agent/auth.json`. |
| `~/.agents/AGENTS.md` | Global instructions, layered with `./AGENTS.md` and `./.agents/AGENTS.md`. |
| `~/.agents/skills/*/SKILL.md` | Skills (YAML frontmatter `name` & `description`). Loaded on demand via `load_skill`. |
| `~/.agents/mcp.json` | Stdio MCP server definitions (`{ "mcpServers": { ... } }`). |
| `~/.agents/tools/*.ts` | Drop-in custom tools exporting a `Tool` or `Tool[]`. |

## Decision-Model Safety Gate

Before running shell commands (`bash`), MCP tools, or writes outside the workspace, `mcp` sends the full command and arguments to a fast decision model (`safetyModel`, default `google/gemini-3.1-flash-lite`).

- If `risk === "safe"` and `confidence >= safetyConfidenceThreshold` (default `0.85`), the action runs automatically.
- If `risk === "risky"`, confidence is below the threshold, or the decision model fails, `mcp` prompts you inline (`[y/N/a(lways)]`).
- Your answers count as intent: the decision model sees what you approved this session and allows similar actions without asking again. `a(lways)` says you trust that kind of action; a clearly different or more destructive action still asks.

Adjust at runtime with `/safety [on|off|model <id>|threshold <0-1>]` or `--no-safety`.

## Sessions

Sessions are automatically saved to `~/.mcp/sessions/<id>.json` (override base dir with `MCP_HOME`).

- Launching `mcp` interactively lists your **5 most recent sessions** so you can pick one to resume or press Enter/`0` to start a new session.
- Optional flags: `mcp --resume <id|latest>` (or `-r`), `mcp --new`.
- In-session commands: `/help`, `/model`, `/thinking [off|low|medium|high|xhigh|default]`, `/compact [focus]`, `/usage`, `/safety`, `/memory [list|clear]`, `/sessions`, `/resume <id|latest>`, `/new`, `/reload`, `/clear`, `/exit`, plus `!<cmd>` for direct local shell commands.

## Memory

Memories are stored as topic-named Markdown files under `~/.mcp/memories/`:

- Global memories: `~/.mcp/memories/global/<topic>.md`
- Directory-scoped memories: `~/.mcp/memories/dirs/<encoded-path>/<topic>.md` (inherited by all subdirectories)

When the agent notices a durable preference or project convention, it calls `save_memory` and prompts you where to save it: **current directory**, a **parent directory**, **global**, or **skip**.

Inherited memories load when a session starts. Use `/memory list` to inspect them, `/memory clear` to unload them, or `/private` to start a session without them.

## Architecture & Extending

- `src/providers/` — Implement `Provider` and register in `ProviderRegistry`.
- `src/tools/` — Implement `Tool` and register in `ToolRegistry` (or drop a `.ts` file into `~/.agents/tools/`).
- `src/commands/` — Slash commands, grouped by topic. Add a command to the list in `commands/index.ts`.
- `src/core/session.ts` — Session persistence (`~/.mcp/sessions/`).
- `src/core/memory.ts` — Directory-mapped memory store with inheritance (`~/.mcp/memories/`).
- `src/core/subagent.ts` — Isolated child `Agent` delegation (`readonly` parallel fan-out or `full` mode).
- `src/core/safety.ts` — Decision-model risk evaluator.
- `src/core/agent.ts` — Provider- and UI-agnostic agent loop.
- `src/ui/terminal.ts` — Interactive REPL, session picker & one-shot renderer.
