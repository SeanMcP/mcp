import { homedir } from "node:os";
import { join } from "node:path";
import type { Provider } from "../providers/types.ts";

export interface SafetyAssessment {
  action: "allow" | "ask";
  risk: "safe" | "risky";
  confidence: number;
  reason: string;
  evaluatedByModel: boolean;
}

export interface SafetyEvaluatorOptions {
  provider: Provider;
  model: string;
  confidenceThreshold: number;
  enabled: boolean;
}

export interface SafetyEvaluateInput {
  toolName: string;
  args: Record<string, unknown>;
  cwd: string;
  userPrompt?: string;
  agentsDir?: string;
  mcpDir?: string;
  homeDir?: string;
  signal?: AbortSignal;
}

const SAFETY_SYSTEM_PROMPT = `You are a pragmatic security decision model for a local terminal coding agent (\`mcp\`).
Your job is to catch genuinely dangerous, destructive, or secret-exfiltrating actions—NOT to block routine read-only inspection or normal developer workflows.

Evaluate the ENTIRE proposed tool invocation (including pipes, subshells, chained commands, flags, redirects, and target paths) in light of the user's request and environment.

Mark as "risky" ONLY when the action could cause real harm or expose secrets:
- Destructive file/data loss or irreversible state changes (e.g. rm -rf, git reset --hard, git clean -fd, dd, mkfs, overwriting non-temp files outside workspace)
- Modifying system files, permissions, shell startup dotfiles (~/.zshrc, ~/.bashrc), or files outside the workspace unless explicitly requested by the user
- Executing remote/untrusted code (e.g. curl | sh, wget | bash, eval of remote data)
- Reading or exfiltrating actual credentials/secrets (~/.ssh, ~/.aws, ~/.gnupg, ~/.agents/auth.json, ~/.pi/agent/auth.json, .env files, private keys, tokens) or sending local data over the network unexpectedly
- External side effects: pushing/publishing/deploying (e.g. git push --force, npm/pnpm publish, terraform apply, kubectl delete)
- Privilege escalation (sudo, su, chmod 777) or killing unrelated processes
- Obfuscated, encoded, or intentionally deceptive payloads

Mark as "safe" when the action is:
- Clearly low-risk, read-only inspection—even outside the workspace—when it does not touch credential/secret stores (e.g. ls, stat, find, which, pwd, cat/head/tail on non-secret files, inspecting ~/.mcp/sessions/, ~/.mcp/memories/, ~/.agents/skills/, /tmp, or tool binaries)
- Standard local dev work in or around the workspace (git status/diff/log/branch, running tests/linters/typechecks/builds, pnpm/npm install or link when consistent with the user's request)
- Directly aligned with the user's stated request without destructive side effects or secret exposure

Respond ONLY with a valid JSON object matching this exact schema:
{"risk":"safe"|"risky","confidence":0.0,"reason":"concise one-sentence explanation"}`;

const SENSITIVE_PATH_PATTERN =
  /(^|[\s/~"'])(\.ssh|\.aws|\.gnupg|auth\.json|\.env(\b|\.)|id_rsa|id_ed25519|keychain|\.netrc|\.npmrc|\.pypirc)/i;

const SHELL_METACHAR_PATTERN = /[|;&><`$()\\\n\r\t*?[\]{}]/;

const READONLY_INSPECT_COMMANDS = new Set([
  "ls",
  "pwd",
  "which",
  "whoami",
  "id",
  "uname",
  "date",
  "wc",
  "stat",
  "file",
  "dirname",
  "basename",
  "realpath",
  "readlink",
]);

const GIT_READONLY_SUBCOMMANDS = new Set([
  "status",
  "diff",
  "log",
  "show",
  "branch",
  "rev-parse",
  "remote",
  "tag",
  "describe",
  "ls-files",
]);

/**
 * Split a simple shell command string into whitespace-separated tokens while
 * supporting basic `'...'` and `"..."` quoting. Returns null if any shell
 * metacharacters (pipes, redirects, subshells, globs, chaining, escapes, etc.)
 * are present so those always go through full evaluation.
 */
function splitSimpleCommand(command: string): string[] | null {
  const trimmed = command.trim();
  if (!trimmed) return null;

  const tokens: string[] = [];
  let current = "";
  let quote: "'" | '"' | null = null;

  for (let i = 0; i < trimmed.length; i++) {
    const ch = trimmed[i];
    if (quote) {
      if (ch === quote) {
        quote = null;
      } else if (quote === '"' && (ch === "$" || ch === "`" || ch === "\\")) {
        return null;
      } else {
        current += ch;
      }
      continue;
    }

    if (ch === "'" || ch === '"') {
      quote = ch;
      continue;
    }

    if (/\s/.test(ch)) {
      if (current.length > 0) {
        tokens.push(current);
        current = "";
      }
      continue;
    }

    if (SHELL_METACHAR_PATTERN.test(ch)) {
      return null;
    }

    current += ch;
  }

  if (quote !== null) return null;
  if (current.length > 0) tokens.push(current);
  return tokens.length > 0 ? tokens : null;
}

/**
 * Deterministic fast-path for obviously harmless, non-piped, read-only shell
 * commands (e.g. `ls ~/.mcp/sessions/`, `pwd`, `which node`, `git status`)
 * so they don't pay a safety-model round-trip or suffer false positives.
 */
export function tryFastAllowCommand(command: string): SafetyAssessment | null {
  if (SENSITIVE_PATH_PATTERN.test(command)) return null;

  const tokens = splitSimpleCommand(command);
  if (!tokens) return null;

  const [cmd, ...rest] = tokens;

  if (READONLY_INSPECT_COMMANDS.has(cmd)) {
    return {
      action: "allow",
      risk: "safe",
      confidence: 1,
      reason: `Read-only inspection command (${cmd}).`,
      evaluatedByModel: false,
    };
  }

  if (cmd === "git") {
    // Reject global git flags like -c / --exec-path / --git-dir before the subcommand
    const sub = rest[0];
    if (sub && GIT_READONLY_SUBCOMMANDS.has(sub)) {
      // `git branch -d/-D/-m/-M` and `git tag -d` mutate refs
      if (
        (sub === "branch" || sub === "tag") &&
        rest.slice(1).some((arg) => /^-[dDmM]|^--delete|^--move/.test(arg))
      ) {
        return null;
      }
      // `git remote add/remove/set-url` mutates config
      if (
        sub === "remote" &&
        rest.slice(1).some((arg) => !arg.startsWith("-"))
      ) {
        return null;
      }
      return {
        action: "allow",
        risk: "safe",
        confidence: 1,
        reason: `Read-only git command (git ${sub}).`,
        evaluatedByModel: false,
      };
    }
  }

  return null;
}

export function parseSafetyJson(
  raw: string,
  threshold: number,
): SafetyAssessment {
  const cleaned = raw
    .trim()
    .replace(/^```(?:json)?\s*/i, "")
    .replace(/\s*```$/, "")
    .trim();

  let parsed: Record<string, unknown>;
  try {
    parsed = JSON.parse(cleaned) as Record<string, unknown>;
  } catch {
    return {
      action: "ask",
      risk: "risky",
      confidence: 0,
      reason: "Decision model returned non-JSON output; requiring confirmation.",
      evaluatedByModel: true,
    };
  }

  const risk = parsed.risk === "safe" ? "safe" : "risky";
  const rawConfidence = Number(parsed.confidence);
  const confidence = Number.isFinite(rawConfidence)
    ? Math.max(0, Math.min(1, rawConfidence))
    : 0;
  const reason =
    typeof parsed.reason === "string" && parsed.reason.trim()
      ? parsed.reason.trim()
      : "No reason provided.";

  const action =
    risk === "safe" && confidence >= threshold ? "allow" : "ask";

  return {
    action,
    risk,
    confidence,
    reason,
    evaluatedByModel: true,
  };
}

export class SafetyEvaluator {
  private readonly provider: Provider;
  model: string;
  confidenceThreshold: number;
  enabled: boolean;

  constructor(options: SafetyEvaluatorOptions) {
    this.provider = options.provider;
    this.model = options.model;
    this.confidenceThreshold = options.confidenceThreshold;
    this.enabled = options.enabled;
  }

  async evaluate(input: SafetyEvaluateInput): Promise<SafetyAssessment> {
    if (!this.enabled) {
      return {
        action: "allow",
        risk: "safe",
        confidence: 1,
        reason: "Safety checks disabled.",
        evaluatedByModel: false,
      };
    }

    if (input.toolName === "bash" && typeof input.args.command === "string") {
      const fast = tryFastAllowCommand(input.args.command);
      if (fast) return fast;
    }

    const home = input.homeDir ?? homedir();
    const mcpDir = input.mcpDir ?? process.env.MCP_HOME ?? join(home, ".mcp");
    const agentsDir = input.agentsDir ?? join(home, ".agents");

    const promptSections = [
      `Workspace cwd: ${input.cwd}`,
      `Harness directories (non-secret state/skills/sessions/memories live here, though ${join(agentsDir, "auth.json")} is a secret): mcpDir=${mcpDir}, agentsDir=${agentsDir}`,
    ];

    if (input.userPrompt && input.userPrompt.trim()) {
      const snippet = input.userPrompt.trim().replace(/\s+/g, " ");
      const truncated =
        snippet.length > 400 ? `${snippet.slice(0, 399)}…` : snippet;
      promptSections.push(`Latest user request: ${truncated}`);
    }

    promptSections.push(`Tool: ${input.toolName}`);
    promptSections.push(
      `Arguments:\n${JSON.stringify(input.args, null, 2)}`,
    );

    const userPrompt = promptSections.join("\n\n");

    try {
      const response = await this.provider.complete({
        model: this.model,
        temperature: 0,
        maxTokens: 200,
        responseFormat: { type: "json_object" },
        signal: input.signal,
        messages: [
          { role: "system", content: SAFETY_SYSTEM_PROMPT },
          { role: "user", content: userPrompt },
        ],
      });

      return parseSafetyJson(response.content, this.confidenceThreshold);
    } catch (err) {
      return {
        action: "ask",
        risk: "risky",
        confidence: 0,
        reason: `Decision model check failed (${(err as Error).message}); requiring confirmation.`,
        evaluatedByModel: false,
      };
    }
  }
}
