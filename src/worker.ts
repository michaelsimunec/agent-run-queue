import type { App } from "./app.ts";
import { readLessons, readRole } from "./agents.ts";
import { callTool } from "./calls.ts";
import { listMessages } from "./conversations.ts";
import { FinalError } from "./model.ts";
import type { ModelCall, ModelRequest } from "./model.ts";
import { appendEvent, claim, heartbeat, holdsLease } from "./queue.ts";
import { completeTurn, failTurn } from "./router.ts";
import type { Run } from "./types.ts";

export interface TurnReport {
  run: Run;
  outcome: "done" | "requeued" | "failed" | "lost";
  reply?: string;
}

function buildRequest(app: App, run: Run): ModelRequest {
  const role = readRole(app, run.agent);
  const lessons = readLessons(app, run.agent).trim();
  const system = [role.body.trim(), lessons ? `Lessons:\n${lessons}` : ""].filter(Boolean).join("\n\n");
  const messages = listMessages(app, run.conversationId, app.cfg.recentMessages).map((m) => ({ author: m.author, text: m.text }));
  return { agent: run.agent, model: run.model, system, messages };
}

/**
 * One pass of a worker: claim a turn, call the model while a timer extends the lease, run the tool
 * calls the model asked for, then report. Returns null when there was nothing to claim.
 */
export async function runOnce(app: App, runner: string, model: ModelCall, capabilities?: string[]): Promise<TurnReport | null> {
  const run = claim(app, runner, capabilities);
  if (!run) return null;
  const timer = setInterval(() => heartbeat(app, run.id, runner, run.attempts), app.cfg.heartbeatMs);
  try {
    appendEvent(app, run.id, 1, "start", { runner, attempt: run.attempts });
    const reply = await model(buildRequest(app, run));
    let seq = 2;
    const notes: string[] = [];
    for (const call of reply.toolCalls ?? []) {
      // The lease may have moved on while the model ran; a stale worker must cause no side effects.
      if (!holdsLease(app, run.id, runner, run.attempts)) return { run, outcome: "lost" };
      const outcome = callTool(app, run.agent, call.name, call.args);
      appendEvent(app, run.id, seq++, "tool", { name: call.name, outcome });
      notes.push(outcome.status === "ok" ? `[${call.name}: ${outcome.output}]` : outcome.status === "pending" ? `[${call.name}: waiting for approval card ${outcome.cardId}]` : `[${call.name}: ${outcome.message}]`);
    }
    const text = notes.length > 0 ? `${reply.text}\n${notes.join("\n")}` : reply.text;
    appendEvent(app, run.id, seq, "reply", { tokens: reply.tokens });
    if (!completeTurn(app, run.id, runner, run.attempts, text, reply.tokens, `session-${run.agent}-${run.conversationId}`)) return { run, outcome: "lost" };
    return { run, outcome: "done", reply: text };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    const result = failTurn(app, run.id, runner, run.attempts, message, err instanceof FinalError);
    return { run, outcome: result ?? "lost" };
  } finally {
    clearInterval(timer);
  }
}

/** Runs turns until the queue has nothing this runner can take. Returns the reports in order. */
export async function drain(app: App, runner: string, model: ModelCall, limit = 50): Promise<TurnReport[]> {
  const reports: TurnReport[] = [];
  while (reports.length < limit) {
    const report = await runOnce(app, runner, model);
    if (!report) break;
    reports.push(report);
  }
  return reports;
}
