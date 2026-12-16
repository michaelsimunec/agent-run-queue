import type { App } from "./app.ts";
import { requireActiveAgent } from "./agents.ts";
import { directChatFor, postMessage } from "./conversations.ts";
import { all, exec, insert, one, tx } from "./db.ts";
import { overBudget } from "./groups.ts";
import { enqueue, getRun } from "./queue.ts";

const DAYS = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"] as const;
const DAY_NAMES = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];
const HOUR = 3_600_000;
const MINUTE = 60_000;

export type Day = (typeof DAYS)[number];

/** Four shapes. All times are UTC. */
export type Shape =
  | { kind: "daily"; at: string }
  | { kind: "weekdays"; at: string }
  | { kind: "weekly"; day: Day; at: string }
  | { kind: "every"; hours: number; from: number; to: number };

export class ScheduleError extends Error {}

function parseTime(at: unknown): { h: number; m: number } {
  const match = typeof at === "string" ? /^([01]\d|2[0-3]):([0-5]\d)$/.exec(at) : null;
  if (!match) throw new ScheduleError(`bad time of day: ${JSON.stringify(at)} (use HH:MM)`);
  return { h: Number(match[1]), m: Number(match[2]) };
}

/** Checks an untrusted value and returns it as a Shape, or throws. */
export function validateShape(value: unknown, minIntervalMs: number): Shape {
  const s = value as Record<string, unknown> | null;
  if (typeof s !== "object" || s === null) throw new ScheduleError("schedule must be an object");
  switch (s["kind"]) {
    case "daily":
    case "weekdays":
      parseTime(s["at"]);
      return { kind: s["kind"], at: s["at"] as string };
    case "weekly":
      parseTime(s["at"]);
      if (!DAYS.includes(s["day"] as Day)) throw new ScheduleError(`bad day: ${JSON.stringify(s["day"])}`);
      return { kind: "weekly", day: s["day"] as Day, at: s["at"] as string };
    case "every": {
      const { hours, from, to } = s as { hours: unknown; from: unknown; to: unknown };
      if (![hours, from, to].every((n) => Number.isInteger(n))) throw new ScheduleError("hours, from and to must be whole numbers");
      const h = hours as number, f = from as number, t = to as number;
      if (h < 1 || h > 12) throw new ScheduleError("hours must be between 1 and 12");
      if (f < 0 || t > 23 || f >= t) throw new ScheduleError("the range must satisfy 0 <= from < to <= 23");
      if (h * HOUR < minIntervalMs) throw new ScheduleError(`a schedule may not fire more often than every ${minIntervalMs / HOUR} hours`);
      return { kind: "every", hours: h, from: f, to: t };
    }
    default:
      throw new ScheduleError(`unknown schedule kind: ${JSON.stringify(s["kind"])}`);
  }
}

export function toCron(shape: Shape): string {
  switch (shape.kind) {
    case "daily": {
      const { h, m } = parseTime(shape.at);
      return `${m} ${h} * * *`;
    }
    case "weekdays": {
      const { h, m } = parseTime(shape.at);
      return `${m} ${h} * * 1-5`;
    }
    case "weekly": {
      const { h, m } = parseTime(shape.at);
      return `${m} ${h} * * ${DAYS.indexOf(shape.day)}`;
    }
    case "every":
      return `0 ${shape.from}-${shape.to}/${shape.hours} * * *`;
  }
}

export function describe(shape: Shape): string {
  switch (shape.kind) {
    case "daily": return `Every day at ${shape.at} UTC`;
    case "weekdays": return `Every weekday at ${shape.at} UTC`;
    case "weekly": return `Every ${DAY_NAMES[DAYS.indexOf(shape.day)]} at ${shape.at} UTC`;
    case "every": {
      const pad = (n: number) => String(n).padStart(2, "0");
      return `Every ${shape.hours} hours between ${pad(shape.from)}:00 and ${pad(shape.to)}:00 UTC`;
    }
  }
}

function firesOn(shape: Shape, dayStartMs: number): number[] {
  const weekday = new Date(dayStartMs).getUTCDay();
  switch (shape.kind) {
    case "daily":
    case "weekdays":
    case "weekly": {
      if (shape.kind === "weekdays" && (weekday === 0 || weekday === 6)) return [];
      if (shape.kind === "weekly" && weekday !== DAYS.indexOf(shape.day)) return [];
      const { h, m } = parseTime(shape.at);
      return [dayStartMs + h * HOUR + m * MINUTE];
    }
    case "every": {
      const out: number[] = [];
      for (let h = shape.from; h <= shape.to; h += shape.hours) out.push(dayStartMs + h * HOUR);
      return out;
    }
  }
}

/** The first firing strictly after a time, or null if none within eight days. */
export function nextFire(shape: Shape, afterMs: number): number | null {
  const day = 86_400_000;
  const first = Math.floor(afterMs / day) * day;
  for (let d = 0; d < 9; d++) {
    const hit = firesOn(shape, first + d * day).find((t) => t > afterMs);
    if (hit !== undefined) return hit;
  }
  return null;
}

export interface Routine {
  id: number;
  agent: string;
  name: string;
  shape: Shape;
  cron: string;
  description: string;
  prompt: string;
  enabled: boolean;
  lastRunAt: number | null;
  lastOutcome: string | null;
}

interface RoutineRow {
  id: number;
  agent: string;
  name: string;
  schedule: string;
  cron: string;
  prompt: string;
  enabled: number;
  cursor: number;
  last_run_at: number | null;
  last_outcome: string | null;
  last_run_id: number | null;
}

function toRoutine(r: RoutineRow): Routine {
  const shape = JSON.parse(r.schedule) as Shape;
  return {
    id: r.id, agent: r.agent, name: r.name, shape, cron: r.cron, description: describe(shape), prompt: r.prompt,
    enabled: r.enabled === 1, lastRunAt: r.last_run_at, lastOutcome: r.last_outcome,
  };
}

export function addRoutine(app: App, agent: string, name: string, shape: unknown, prompt: string): Routine {
  requireActiveAgent(app, agent);
  const valid = validateShape(shape, app.cfg.minScheduleIntervalMs);
  if (!name.trim() || !prompt.trim()) throw new ScheduleError("a routine needs a name and a prompt");
  const id = insert(
    app.db,
    "INSERT INTO routines (agent, name, schedule, cron, prompt, cursor) VALUES (?, ?, ?, ?, ?, ?)",
    agent, name, JSON.stringify(valid), toCron(valid), prompt, app.clock.now(),
  );
  return toRoutine(one<RoutineRow>(app.db, "SELECT * FROM routines WHERE id = ?", id) as RoutineRow);
}

export function listRoutines(app: App): Routine[] {
  return all<RoutineRow>(app.db, "SELECT * FROM routines ORDER BY id").map(toRoutine);
}

export function setRoutineEnabled(app: App, id: number, enabled: boolean): void {
  exec(app.db, "UPDATE routines SET enabled = ? WHERE id = ?", enabled ? 1 : 0, id);
}

export interface FiringReport {
  routine: string;
  outcome: "enqueued" | "skipped";
  runId?: number;
  reason?: string;
}

/**
 * Fires every enabled routine that came due since it was last looked at. A routine whose previous
 * turn is still queued or leased is skipped and recorded, never doubled. Missed firings collapse into one.
 */
export function tick(app: App): FiringReport[] {
  return tx(app.db, () => {
    const now = app.clock.now();
    const reports: FiringReport[] = [];
    for (const row of all<RoutineRow>(app.db, "SELECT * FROM routines WHERE enabled = 1 ORDER BY id")) {
      const shape = JSON.parse(row.schedule) as Shape;
      const due = nextFire(shape, row.cursor);
      if (due === null || due > now) continue;
      exec(app.db, "UPDATE routines SET cursor = ? WHERE id = ?", now, row.id);
      const previous = row.last_run_id === null ? undefined : getRun(app, row.last_run_id);
      const chat = directChatFor(app, row.agent);
      let skip: string | undefined;
      if (previous && (previous.state === "queued" || previous.state === "leased")) skip = "previous turn still running";
      else if (overBudget(app, chat.id)) skip = "daily budget reached";
      if (skip) {
        exec(app.db, "UPDATE routines SET last_run_at = ?, last_outcome = 'skipped' WHERE id = ?", now, row.id);
        reports.push({ routine: row.name, outcome: "skipped", reason: skip });
        continue;
      }
      const { message } = postMessage(app, chat.id, "system", `routine:${row.name}`, row.prompt);
      const run = enqueue(app, { agent: row.agent, conversationId: chat.id, trigger: "schedule", messageId: message.id, unattended: true, routineId: row.id });
      exec(app.db, "UPDATE routines SET last_run_at = ?, last_outcome = 'enqueued', last_run_id = ? WHERE id = ?", now, run.id, row.id);
      reports.push({ routine: row.name, outcome: "enqueued", runId: run.id });
    }
    return reports;
  });
}
