import type { Agent, QuickTurnResult } from "../core/agent.ts";
import type { SessionData, SessionStore } from "../core/session.ts";
import type { SlashCommand } from "./registry.ts";

/**
 * Persists a quick-turn exchange. Reuses `targetSession` only when it is an
 * empty fresh session; otherwise creates a new separate session so existing
 * sessions are never overwritten.
 */
export async function saveQuickSession(
  sessionStore: SessionStore,
  agent: Agent,
  result: QuickTurnResult,
  targetSession?: SessionData,
): Promise<SessionData> {
  const session =
    targetSession && targetSession.messages.length === 0
      ? targetSession
      : sessionStore.create({
          cwd: agent.context.cwd,
          provider: agent.provider.name,
          model: result.model,
          profile: agent.profiles?.activeProfileName ?? undefined,
        });
  session.messages = result.messages;
  session.model = result.model;
  session.provider = agent.provider.name;
  session.profile = agent.profiles?.activeProfileName ?? undefined;
  await sessionStore.save(session).catch(() => {});
  return session;
}

export const quickCommand: SlashCommand = {
  name: "quick",
  aliases: ["btw"],
  usage: "<question>",
  description:
    "Ask a quick side question using the profile's lowest model (saved as its own session)",
  async run(args, ctx) {
    const question = args.trim();
    if (!question) {
      ctx.write("Usage: /quick <question> (alias: /btw)");
      return;
    }

    if (ctx.runQuick) {
      await ctx.runQuick(question);
      return;
    }

    const result = await ctx.agent.runQuick(question);
    await saveQuickSession(ctx.sessionStore, ctx.agent, result);
    ctx.write(result.content);
  },
};
