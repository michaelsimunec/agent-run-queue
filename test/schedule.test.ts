import { test } from "node:test";
import assert from "node:assert/strict";
import { one } from "../src/db.ts";
import { claim, requireRun } from "../src/queue.ts";
import { completeTurn } from "../src/router.ts";
import { ScheduleError, addRoutine, describe, listRoutines, nextFire, setRoutineEnabled, tick, toCron, validateShape } from "../src/schedule.ts";
import type { Shape } from "../src/schedule.ts";
import { T0, addAgent, addRunner, world } from "./helpers.ts";

const MIN = 2 * 3_600_000;
const HOUR = 3_600_000;
const DAY = 24 * HOUR;

// T0 is Tuesday 2026-12-01 09:00 UTC
const dayZero = T0 - 9 * HOUR;

test("each shape converts to a cron string and a plain description", () => {
  const cases: Array<[Shape, string, string]> = [
    [{ kind: "daily", at: "07:30" }, "30 7 * * *", "Every day at 07:30 UTC"],
    [{ kind: "weekdays", at: "09:00" }, "0 9 * * 1-5", "Every weekday at 09:00 UTC"],
    [{ kind: "weekly", day: "fri", at: "16:45" }, "45 16 * * 5", "Every Friday at 16:45 UTC"],
    [{ kind: "every", hours: 3, from: 8, to: 18 }, "0 8-18/3 * * *", "Every 3 hours between 08:00 and 18:00 UTC"],
  ];
  for (const [shape, cron, text] of cases) {
    assert.equal(toCron(shape), cron);
    assert.equal(describe(shape), text);
  }
});

test("invalid shapes are rejected", () => {
  const bad: unknown[] = [
    null, "daily", {}, { kind: "monthly" }, { kind: "daily", at: "9:00" }, { kind: "daily", at: "24:00" },
    { kind: "daily", at: "09:60" }, { kind: "weekly", day: "someday", at: "09:00" }, { kind: "weekly", at: "09:00" },
    { kind: "every", hours: 0, from: 8, to: 18 }, { kind: "every", hours: 13, from: 8, to: 18 },
    { kind: "every", hours: 3, from: 18, to: 8 }, { kind: "every", hours: 3, from: 8, to: 24 },
    { kind: "every", hours: 2.5, from: 8, to: 18 }, { kind: "every", hours: 3, from: -1, to: 8 },
  ];
  for (const shape of bad) assert.throws(() => validateShape(shape, MIN), ScheduleError, JSON.stringify(shape));
});

test("nothing fires more often than the minimum interval", () => {
  assert.throws(() => validateShape({ kind: "every", hours: 1, from: 8, to: 18 }, MIN), /more often/);
  assert.doesNotThrow(() => validateShape({ kind: "every", hours: 1, from: 8, to: 18 }, HOUR));
  assert.doesNotThrow(() => validateShape({ kind: "every", hours: 2, from: 8, to: 18 }, MIN));
});

test("next firing times follow each shape", () => {
  assert.equal(nextFire({ kind: "daily", at: "09:00" }, T0), T0 + DAY);
  assert.equal(nextFire({ kind: "daily", at: "09:00" }, T0 - 1), T0);
  // Tuesday 09:00 -> weekdays at 09:00 next is Wednesday; from Friday it is Monday
  assert.equal(nextFire({ kind: "weekdays", at: "09:00" }, T0), T0 + DAY);
  assert.equal(nextFire({ kind: "weekdays", at: "09:00" }, T0 + 3 * DAY), T0 + 6 * DAY);
  assert.equal(nextFire({ kind: "weekly", day: "mon", at: "08:00" }, T0), dayZero + 6 * DAY + 8 * HOUR);
  assert.equal(nextFire({ kind: "every", hours: 3, from: 8, to: 18 }, T0), dayZero + 11 * HOUR);
  assert.equal(nextFire({ kind: "every", hours: 3, from: 8, to: 18 }, dayZero + 17 * HOUR), dayZero + DAY + 8 * HOUR);
});

test("a routine fires once when due, as an unattended schedule turn", (t) => {
  const { app, clock } = world(t);
  addAgent(app, "scribe");
  addRoutine(app, "scribe", "morning", { kind: "daily", at: "10:00" }, "Summarise yesterday.");
  assert.deepEqual(tick(app), []);
  clock.advance(HOUR);
  const [report] = tick(app);
  assert.equal(report?.outcome, "enqueued");
  const run = requireRun(app, report?.runId ?? 0);
  assert.equal(run.trigger, "schedule");
  assert.equal(run.unattended, true);
  assert.deepEqual(tick(app), [], "not again in the same window");
  assert.equal(one<{ text: string }>(app.db, "SELECT text FROM messages")?.text, "Summarise yesterday.");
  assert.equal(listRoutines(app)[0]?.lastOutcome, "enqueued");
});

test("a firing is skipped and recorded when the previous turn is still queued or leased", (t) => {
  const { app, clock } = world(t);
  addAgent(app, "scribe");
  addRunner(app, { name: "main" });
  addRoutine(app, "scribe", "hourly-ish", { kind: "every", hours: 2, from: 0, to: 22 }, "Check in.");
  clock.advance(2 * HOUR);
  assert.equal(tick(app)[0]?.outcome, "enqueued");
  clock.advance(2 * HOUR);
  const skipped = tick(app)[0];
  assert.equal(skipped?.outcome, "skipped");
  assert.equal(listRoutines(app)[0]?.lastOutcome, "skipped");
  assert.equal(one<{ n: number }>(app.db, "SELECT COUNT(*) AS n FROM runs")?.n, 1, "never doubled");
  const run = claim(app, "main");
  assert.ok(run);
  clock.advance(2 * HOUR);
  assert.equal(tick(app)[0]?.outcome, "skipped", "leased counts too");
  completeTurn(app, run.id, "main", 1, "done", 1);
  clock.advance(2 * HOUR);
  assert.equal(tick(app)[0]?.outcome, "enqueued");
});

test("firings missed while nothing ticked collapse into one", (t) => {
  const { app, clock } = world(t);
  addAgent(app, "scribe");
  addRoutine(app, "scribe", "daily", { kind: "daily", at: "09:30" }, "Go.");
  clock.advance(5 * DAY);
  assert.equal(tick(app).length, 1);
  assert.equal(tick(app).length, 0);
});

test("a disabled routine does not fire", (t) => {
  const { app, clock } = world(t);
  addAgent(app, "scribe");
  const routine = addRoutine(app, "scribe", "daily", { kind: "daily", at: "09:30" }, "Go.");
  setRoutineEnabled(app, routine.id, false);
  clock.advance(DAY);
  assert.deepEqual(tick(app), []);
});

test("an unattended turn is never given the largest model label", (t) => {
  const { app, clock } = world(t);
  addAgent(app, "scribe", "Scribe", {}, { model: "large" });
  addAgent(app, "tiny", "Tiny", {}, { model: "small" });
  addRoutine(app, "scribe", "r1", { kind: "daily", at: "09:30" }, "Go.");
  addRoutine(app, "tiny", "r2", { kind: "daily", at: "09:30" }, "Go.");
  clock.advance(DAY);
  const runs = tick(app).map((r) => requireRun(app, r.runId ?? 0));
  assert.deepEqual(runs.map((r) => r.model), ["medium", "small"]);
});

test("a routine is refused for an unknown agent, a repeated name or an empty prompt", (t) => {
  const { app } = world(t);
  addAgent(app, "scribe");
  assert.throws(() => addRoutine(app, "ghost", "x", { kind: "daily", at: "09:00" }, "Go."), /unknown agent/);
  assert.throws(() => addRoutine(app, "scribe", "x", { kind: "daily", at: "09:00" }, " "), ScheduleError);
  addRoutine(app, "scribe", "x", { kind: "daily", at: "09:00" }, "Go.");
  assert.throws(() => addRoutine(app, "scribe", "x", { kind: "daily", at: "10:00" }, "Go."));
});
