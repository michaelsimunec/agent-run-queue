import type { App } from "./app.ts";
import { getAgent, readRole } from "./agents.ts";
import { postMessage, setPause } from "./conversations.ts";
import { all, exec, insert, one, tx } from "./db.ts";
import { checkIn, fits, getRunner, leasedCount, liveRunners, markDownRunners } from "./runners.ts";
import type { ModelLabel, Run, Runner, Trigger } from "./types.ts";

interface RunRow {
  id: number;
  agent: string;
  conversation_id: number;
  trigger: Trigger;
  state: Run["state"];
  capabilities: string;
  pinned_runner: string | null;
  preferred_runner: string | null;
  write_flag: number;
  model: ModelLabel;
  runner: string | null;
  attempts: number;
  max_attempts: number;
  run_after: number;
  lease_expires: number | null;
  heartbeat: number | null;
  result: string | null;
  error: string | null;
  unattended: number;
  routine_id: number | null;
  message_id: number | null;
  created_at: number;
  started_at: number | null;
  finished_at: number | null;
}

function toRun(r: RunRow): Run {
  return {
    id: r.id, agent: r.agent, conversationId: r.conversation_id, trigger: r.trigger, state: r.state,
    capabilities: JSON.parse(r.capabilities) as string[], pinnedRunner: r.pinned_runner,
    preferredRunner: r.preferred_runner, write: r.write_flag === 1, model: r.model, runner: r.runner,
    attempts: r.attempts, maxAttempts: r.max_attempts, runAfter: r.run_after, leaseExpires: r.lease_expires,
    heartbeat: r.heartbeat, result: r.result, error: r.error, unattended: r.unattended === 1,
    routineId: r.routine_id, messageId: r.message_id, createdAt: r.created_at, startedAt: r.started_at,
    finishedAt: r.finished_at,
  };
}

export function getRun(app: App, id: number): Run | undefined {
  const row = one<RunRow>(app.db, "SELECT * FROM runs WHERE id = ?", id);
  return row ? toRun(row) : undefined;
}

export function requireRun(app: App, id: number): Run {
  const run = getRun(app, id);
  if (!run) throw new Error(`unknown run: ${id}`);
  return run;
}

export function listRuns(app: App, conversationId?: number): Run[] {
  const rows = conversationId === undefined
    ? all<RunRow>(app.db, "SELECT * FROM runs ORDER BY id")
    : all<RunRow>(app.db, "SELECT * FROM runs WHERE conversation_id = ? ORDER BY id", conversationId);
  return rows.map(toRun);
}

/** The queued or leased turn of a conversation, if any. */
export function activeRun(app: App, conversationId: number): Run | undefined {
  const row = one<RunRow>(
    app.db, "SELECT * FROM runs WHERE conversation_id = ? AND state IN ('queued', 'leased') ORDER BY id LIMIT 1", conversationId,
  );
  return row ? toRun(row) : undefined;
}

export interface EnqueueInput {
  agent: string;
  conversationId: number;
  trigger: Trigger;
  messageId?: number;
  unattended?: boolean;
  routineId?: number;
  runAfter?: number;
  maxAttempts?: number;
}

/** Copies the agent's settings into the turn's needs, so later changes do not move a queued turn. */
export function enqueue(app: App, input: EnqueueInput): Run {
  const agent = getAgent(app, input.agent);
  if (!agent || agent.state !== "active") throw new Error(`cannot enqueue for ${input.agent}`);
  const unattended = input.unattended ?? false;
  let model = readRole(app, input.agent).model;
  if (unattended && model === "large") model = "medium";
  const now = app.clock.now();
  const id = insert(
    app.db,
    `INSERT INTO runs (agent, conversation_id, trigger, capabilities, pinned_runner, preferred_runner, write_flag,
       model, max_attempts, run_after, unattended, routine_id, message_id, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    input.agent, input.conversationId, input.trigger, JSON.stringify(agent.settings.capabilities ?? []),
    agent.settings.pinnedRunner ?? null, agent.settings.preferredRunner ?? null, agent.settings.write ? 1 : 0,
    model, input.maxAttempts ?? app.cfg.maxAttempts, input.runAfter ?? now, unattended ? 1 : 0,
    input.routineId ?? null, input.messageId ?? null, now,
  );
  return requireRun(app, id);
}

/** Human-triggered turns first, then continue, then the rest; oldest id first inside a class. */
const READY_SQL = `
SELECT r.* FROM runs r
WHERE r.state = 'queued' AND r.run_after <= ?
  AND NOT EXISTS (SELECT 1 FROM runs l WHERE l.conversation_id = r.conversation_id AND l.state = 'leased')
  AND NOT EXISTS (SELECT 1 FROM runs b WHERE b.conversation_id = r.conversation_id AND b.state = 'queued'
                  AND b.id < r.id AND b.trigger IN ('message', 'group') AND b.run_after > ?)
ORDER BY CASE WHEN r.trigger IN ('message', 'group') THEN 0 WHEN r.trigger = 'continue' THEN 1 ELSE 2 END, r.id`;

function stickyRunner(app: App, run: Run): string | null {
  const row = one<{ session_runner: string | null; session_at: number | null }>(
    app.db, "SELECT session_runner, session_at FROM members WHERE conversation_id = ? AND agent = ?", run.conversationId, run.agent,
  );
  if (!row || !row.session_runner || row.session_at === null) return null;
  return app.clock.now() - row.session_at <= app.cfg.stickyMs ? row.session_runner : null;
}

/** The live runner a turn belongs on: session runner, then preferred runner, then lowest rank. */
function bestRunner(app: App, run: Run, live: Runner[]): string | null {
  const sticky = stickyRunner(app, run);
  const candidates = live.filter((r) => fits(run, r.name, r.capabilities));
  candidates.sort((a, b) => {
    const pa = a.name === sticky ? 0 : 1;
    const pb = b.name === sticky ? 0 : 1;
    if (pa !== pb) return pa - pb;
    const qa = a.name === run.preferredRunner ? 0 : 1;
    const qb = b.name === run.preferredRunner ? 0 : 1;
    if (qa !== qb) return qa - qb;
    return a.rank - b.rank || a.name.localeCompare(b.name);
  });
  return candidates[0]?.name ?? null;
}

/** The conditional update at the heart of a claim: it only succeeds while the turn is still queued. */
export function tryLease(app: App, runId: number, runner: string): boolean {
  const now = app.clock.now();
  return exec(
    app.db,
    `UPDATE runs SET state = 'leased', runner = ?, attempts = attempts + 1, lease_expires = ?, heartbeat = ?,
       started_at = ?, error = NULL WHERE id = ? AND state = 'queued'`,
    runner, now + app.cfg.leaseMs, now, now, runId,
  ) === 1;
}

/** One transaction: pick the best ready turn this runner may take and lease it, or return null. */
export function claim(app: App, runnerName: string, capabilities?: string[]): Run | null {
  return tx(app.db, () => {
    const runner = getRunner(app, runnerName);
    if (!runner || !runner.enabled) return null;
    checkIn(app, runnerName);
    const caps = capabilities ?? runner.capabilities;
    if (leasedCount(app, runnerName) >= runner.slots) return null;
    const now = app.clock.now();
    const live = liveRunners(app).map((r) => (r.name === runnerName ? { ...r, capabilities: caps } : r));
    for (const row of all<RunRow>(app.db, READY_SQL, now, now)) {
      const run = toRun(row);
      if (!fits(run, runnerName, caps)) continue;
      if (run.write && one(app.db, "SELECT 1 AS x FROM runs WHERE state = 'leased' AND agent = ?", run.agent)) continue;
      const best = bestRunner(app, run, live);
      if (best !== null && best !== runnerName && now - run.runAfter < app.cfg.graceMs) continue;
      return tryLease(app, run.id, runnerName) ? requireRun(app, run.id) : null;
    }
    return null;
  });
}

/** True while the turn is leased to this runner on this attempt. */
export function holdsLease(app: App, runId: number, runner: string, attempt: number): boolean {
  return one(app.db, "SELECT 1 AS x FROM runs WHERE id = ? AND state = 'leased' AND runner = ? AND attempts = ?", runId, runner, attempt) !== undefined;
}

/** Extends the lease. Only the holder of the current attempt succeeds; a stale attempt number is refused. */
export function heartbeat(app: App, runId: number, runner: string, attempt: number): boolean {
  const now = app.clock.now();
  const changed = exec(
    app.db,
    "UPDATE runs SET lease_expires = ?, heartbeat = ? WHERE id = ? AND state = 'leased' AND runner = ? AND attempts = ?",
    now + app.cfg.leaseMs, now, runId, runner, attempt,
  ) === 1;
  if (changed) checkIn(app, runner);
  return changed;
}

function recordUsage(app: App, run: Run, tokens: number): void {
  if (tokens > 0) {
    insert(app.db, "INSERT INTO usage (run_id, conversation_id, tokens, at) VALUES (?, ?, ?, ?)", run.id, run.conversationId, tokens, app.clock.now());
  }
}

/** Only the holder of the current attempt can mark a turn done; a late completion changes nothing. */
export function complete(app: App, runId: number, runner: string, attempt: number, result: string, tokens = 0): boolean {
  return tx(app.db, () => {
    const changed = exec(
      app.db,
      "UPDATE runs SET state = 'done', result = ?, finished_at = ?, lease_expires = NULL WHERE id = ? AND state = 'leased' AND runner = ? AND attempts = ?",
      result, app.clock.now(), runId, runner, attempt,
    ) === 1;
    if (changed) recordUsage(app, requireRun(app, runId), tokens);
    return changed;
  });
}

export interface FailOptions {
  /** A refusal or bad input: no retries. */
  final?: boolean;
  tokens?: number;
}

function failForGood(app: App, run: Run, reason: string): void {
  postMessage(app, run.conversationId, "system", "queue", `Turn ${run.id} for ${run.agent} failed: ${reason}`);
  setPause(app, run.conversationId, "failed");
}

/** Back to queued while attempts remain, else failed. Anyone but the holder of this attempt is ignored (null). */
export function fail(app: App, runId: number, runner: string, attempt: number, error: string, opts: FailOptions = {}): "requeued" | "failed" | null {
  return tx(app.db, () => {
    const run = getRun(app, runId);
    if (!run || run.state !== "leased" || run.runner !== runner || run.attempts !== attempt) return null;
    recordUsage(app, run, opts.tokens ?? 0);
    const now = app.clock.now();
    if (opts.final || run.attempts >= run.maxAttempts) {
      exec(app.db, "UPDATE runs SET state = 'failed', error = ?, finished_at = ?, lease_expires = NULL WHERE id = ?", error, now, runId);
      failForGood(app, run, error);
      return "failed";
    }
    exec(
      app.db,
      "UPDATE runs SET state = 'queued', error = ?, runner = NULL, lease_expires = NULL, run_after = ? WHERE id = ?",
      error, now + app.cfg.retryDelayMs, runId,
    );
    return "requeued";
  });
}

export interface SweepReport {
  requeued: number[];
  failed: number[];
  down: string[];
}

/** Takes back every leased turn past its lease. A racing completion wins because updates check the state. */
export function sweep(app: App): SweepReport {
  return tx(app.db, () => {
    const now = app.clock.now();
    const report: SweepReport = { requeued: [], failed: [], down: [] };
    const expired = all<RunRow>(app.db, "SELECT * FROM runs WHERE state = 'leased' AND lease_expires <= ? ORDER BY id", now).map(toRun);
    for (const run of expired) {
      const note = `lease lapsed: ${run.runner} went quiet during attempt ${run.attempts} of ${run.maxAttempts}`;
      if (run.attempts < run.maxAttempts) {
        const changed = exec(
          app.db,
          "UPDATE runs SET state = 'queued', error = ?, runner = NULL, lease_expires = NULL, run_after = ? WHERE id = ? AND state = 'leased'",
          note, now, run.id,
        );
        if (changed) report.requeued.push(run.id);
      } else {
        const reason = `${note}; no attempts left`;
        const changed = exec(
          app.db,
          "UPDATE runs SET state = 'failed', error = ?, finished_at = ?, lease_expires = NULL WHERE id = ? AND state = 'leased'",
          reason, now, run.id,
        );
        if (changed) {
          failForGood(app, run, reason);
          report.failed.push(run.id);
        }
      }
    }
    report.down = markDownRunners(app);
    return report;
  });
}

/** Closes queued or leased turns as failed or cancelled with a reason. Returns the turns closed. */
export function closeRuns(app: App, ids: number[], state: "failed" | "cancelled", reason: string): number[] {
  return tx(app.db, () => {
    const closed: number[] = [];
    for (const id of ids) {
      const changed = exec(
        app.db,
        "UPDATE runs SET state = ?, error = ?, finished_at = ?, lease_expires = NULL WHERE id = ? AND state IN ('queued', 'leased')",
        state, reason, app.clock.now(), id,
      );
      if (changed) closed.push(id);
    }
    return closed;
  });
}

export interface RunEvent {
  id: number;
  runId: number;
  seq: number;
  kind: string;
  data: unknown;
}

/** The same (run, seq) is stored once, so a resend is harmless. Returns false for a repeat. */
export function appendEvent(app: App, runId: number, seq: number, kind: string, data: unknown): boolean {
  return exec(app.db, "INSERT OR IGNORE INTO run_events (run_id, seq, kind, data) VALUES (?, ?, ?, ?)", runId, seq, kind, JSON.stringify(data)) === 1;
}

/** Server-written events count down from -1 so they never collide with a streaming runner. */
export function serverEvent(app: App, runId: number, kind: string, data: unknown): number {
  return tx(app.db, () => {
    const low = one<{ m: number | null }>(app.db, "SELECT MIN(seq) AS m FROM run_events WHERE run_id = ?", runId)?.m ?? 0;
    const seq = Math.min(low, 0) - 1;
    appendEvent(app, runId, seq, kind, data);
    return seq;
  });
}

/** Replays a conversation's events after an event id. */
export function eventsAfter(app: App, conversationId: number, afterId: number): RunEvent[] {
  const rows = all<{ id: number; run_id: number; seq: number; kind: string; data: string }>(
    app.db,
    `SELECT e.* FROM run_events e JOIN runs r ON r.id = e.run_id
     WHERE r.conversation_id = ? AND e.id > ? ORDER BY e.id`,
    conversationId, afterId,
  );
  return rows.map((r) => ({ id: r.id, runId: r.run_id, seq: r.seq, kind: r.kind, data: JSON.parse(r.data) as unknown }));
}

export function queueCounts(app: App): Record<Run["state"], number> {
  const counts: Record<Run["state"], number> = { queued: 0, leased: 0, done: 0, failed: 0, cancelled: 0 };
  for (const row of all<{ state: Run["state"]; n: number }>(app.db, "SELECT state, COUNT(*) AS n FROM runs GROUP BY state")) {
    counts[row.state] = row.n;
  }
  return counts;
}

/** Saves a member's session, unless sessions were cleared after the turn began. */
export function saveSession(app: App, run: Run, sessionId: string, runner: string): boolean {
  const agent = getAgent(app, run.agent);
  if (!agent || (run.startedAt ?? 0) < agent.sessionsClearedAt) return false;
  return exec(
    app.db,
    "UPDATE members SET session_id = ?, session_runner = ?, session_at = ? WHERE conversation_id = ? AND agent = ?",
    sessionId, runner, app.clock.now(), run.conversationId, run.agent,
  ) === 1;
}
