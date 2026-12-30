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
| `~/.agents/mcp.json` | MCP server definitions (`{ "mcpServers": { ... } }`), using stdio or HTTP. Project overrides: `.agents/mcp.json`, then `.mcp.json`. |
| `~/.agents/tools/*.ts` | Drop-in custom tools exporting a `Tool` or `Tool[]`. |

## Decision-Model Safety Gate

Before running shell commands (`bash`), MCP tools, or writes outside the workspace, `mcp` sends the full command and arguments to a fast decision model (`safetyModel`, default `google/gemini-3.1-flash-lite`).

- If `risk === "safe"` and `confidence >= safetyConfidenceThreshold` (default `0.85`), the action runs automatically.
- If `risk === "risky"`, confidence is below the threshold, or the decision model fails, `mcp` prompts you inline (`[y/N/a(lways)]`).
- Your answers count as intent: the decision model sees what you approved this session and allows similar actions without asking again. `a(lways)` says you trust that kind of action; a clearly different or more destructive action still asks.

Adjust at runtime with `/safety [on|off|model <id>|threshold <0-1>]` or `--no-safety`.

## Sessions

Sessions are automatically saved to `~/.mcp/sessions/<id>.json` (override base dir with `MCP_HOME`).

- Launching `mcp` interactively starts a new session automatically.
- Resume saved work with `mcp --resume <id|latest>` (or `-r`), `/sessions`, or `/resume <id|latest>`.
- Run `/resume recent` to list the five most recent sessions, then enter a number to resume it (or leave blank to cancel).
- Run `/help` for all commands and their current usage. Built-in commands:

  | Command | Purpose |
  | --- | --- |
  | `/help` | List commands and discovered skills. |
  | `/cd [path]` | Change the session working directory (defaults to `~`). |
  | `/model [model-id\|browse\|providers]` | Show or switch models, browse provider models, or manage preferred providers. |
  | `/profile [id\|setup <id>\|edit]` | Show, select, configure, or edit model profiles. |
  | `/quick <question>` (`/btw`) | Ask a side question with the profile's `fast` or `default` model, without changing the main conversation. |
  | `/thinking [level\|default\|compact\|tail]` | Set reasoning effort or thinking display mode. |
  | `/compact [focus]` | Summarize earlier turns to shrink context. |
  | `/usage` | Show token usage and estimated context size. |
  | `/safety [on\|off\|model <id>\|threshold <0-1>]` | Show or adjust safety checks. |
  | `/memory [list\|clear\|modify <text>]` | Load, list, clear, or modify inherited memories. |
  | `/remember <text>` | Save a memory and choose its scope. |
  | `/skills`, `/tools` | List discovered skills or registered tools. |
  | `/mcp [tools [server]\|reload]` | Show MCP servers and tools, or reconnect them. |
  | `/sessions`, `/resume <id\|latest>`, `/new`, `/private` | Manage saved sessions; `/private` starts without memories. |
  | `/reload`, `/clear`, `/exit` | Reload code and config, clear the conversation, or exit. |

- Skills are also available as `/<skill-name> [prompt]`. Use `!<cmd>` for a direct local shell command.

## Model Profiles

Profiles are stored in `~/.mcp/profiles.json` (override the base directory with `MCP_HOME`). Each profile requires a `default` model and may define `fast` and `best` models, optional per-tier `thinking` settings, and optional `instructions` for a planning, triage, feedback, or other custom mode:

```json
{
  "defaultProfile": "hybrid",
  "routerModel": "google/gemini-3.1-flash-lite",
  "profiles": {
    "hybrid": {
      "fast": { "model": "provider/fast-model", "thinking": "low" },
      "default": { "model": "provider/default-model" },
      "best": { "model": "provider/best-model", "thinking": "high" },
      "instructions": "Create a plan before editing, then verify every change."
    }
  }
}
```

For multi-model profiles, `routerModel` classifies requests into a configured tier. The session ratchets upward: after moving to a stronger tier, later requests do not automatically move back down. A tier's optional `thinking` setting applies to normal and quick turns; tiers without one use the session reasoning effort. Classification is skipped for single-model profiles and after the session reaches its highest configured tier. Router failures suggest the `default` tier, subject to that ratchet.

Use `--profile <id>` at startup or `/profile <id>` to switch, `/profile setup <id>` for interactive setup, and `/profile edit` to edit and hot-reload the file. `--model` or `/model <id>` creates a session-only override and detaches from the profile. `/quick` uses the profile's `fast` model when configured, otherwise its `default` model.

Profile `instructions` are added to the system prompt for normal conversations and inherited by subagents. Switching or editing profiles refreshes them immediately; resuming a session uses the profile's current instructions. Quick questions and manual model overrides exclude profile instructions. Interactive profile setup preserves existing instructions; use `/profile edit` to change them.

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
