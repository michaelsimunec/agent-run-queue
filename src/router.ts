import type { App } from "./app.ts";
import { expireCards } from "./approvals.ts";
import { activeMembers, postMessage, requireConversation, setPause } from "./conversations.ts";
import type { PostResult } from "./conversations.ts";
import { tx } from "./db.ts";
import { afterAgentReply, continueChat, overBudget, resumeBudgetPauses, speakersForHuman, startExchange } from "./groups.ts";
import { complete, enqueue, fail, requireRun, saveSession, sweep } from "./queue.ts";
import type { SweepReport } from "./queue.ts";
import type { Run } from "./types.ts";

export interface SendResult extends PostResult {
  runs: Run[];
}

/**
 * A human message becomes turns. Direct chat: one turn. Group: the agents named (or the lead) wait
 * their turn and run one at a time. A repeated client id returns the first message and starts nothing.
 */
export function sendHumanMessage(app: App, conversationId: number, text: string, clientId?: string): SendResult {
  return tx(app.db, () => {
    const conv = requireConversation(app, conversationId);
    const posted = postMessage(app, conversationId, "human", "human", text, clientId);
    if (!posted.created) return { ...posted, runs: [] };
    if (conv.kind === "group") return { ...posted, runs: startExchange(app, conversationId, speakersForHuman(app, conversationId, text)) };
    const member = activeMembers(app, conversationId)[0];
    if (!member) return { ...posted, runs: [] };
    if (conv.paused === "failed") setPause(app, conversationId, null);
    if (overBudget(app, conversationId)) {
      setPause(app, conversationId, "budget", Math.floor(app.clock.now() / app.cfg.dayMs) * app.cfg.dayMs + app.cfg.dayMs);
      return { ...posted, runs: [] };
    }
    return { ...posted, runs: [enqueue(app, { agent: member.slug, conversationId, trigger: "message", messageId: posted.message.id })] };
  });
}

/** The Continue action for a paused group. */
export function continueGroup(app: App, conversationId: number): Run[] {
  return continueChat(app, conversationId);
}

/** Posts the reply, saves the session, and lets a group decide who speaks next. False if the lease was lost. */
export function completeTurn(
  app: App, runId: number, runner: string, attempt: number, reply: string, tokens: number, sessionId?: string,
): boolean {
  return tx(app.db, () => {
    if (!complete(app, runId, runner, attempt, reply, tokens)) return false;
    const run = requireRun(app, runId);
    postMessage(app, run.conversationId, "agent", run.agent, reply);
    if (sessionId) saveSession(app, run, sessionId, runner);
    if (requireConversation(app, run.conversationId).kind === "group") afterAgentReply(app, run.conversationId, run.agent, reply);
    return true;
  });
}

export function failTurn(app: App, runId: number, runner: string, attempt: number, error: string, final = false, tokens = 0): "requeued" | "failed" | null {
  return fail(app, runId, runner, attempt, error, { final, tokens });
}

export interface MaintenanceReport extends SweepReport {
  expiredCards: number;
  resumed: number[];
}

/** The periodic sweep: take back expired leases, mark silent runners down, expire cards, lift budget pauses. */
export function sweepAll(app: App): MaintenanceReport {
  return tx(app.db, () => {
    const report = sweep(app);
    const expiredCards = expireCards(app);
    const resumed = resumeBudgetPauses(app).map((r) => r.id);
    return { ...report, expiredCards, resumed };
  });
}
