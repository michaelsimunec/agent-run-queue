import { test } from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { openApp } from "../src/app.ts";
import { listMessages } from "../src/conversations.ts";
import { one } from "../src/db.ts";
import {
  appendEvent, claim, closeRuns, complete, enqueue, eventsAfter, fail, getRun, heartbeat, requireRun, serverEvent, sweep, tryLease,
} from "../src/queue.ts";
import { checkIn, getRunner, setEnabled } from "../src/runners.ts";
import { completeTurn, sendHumanMessage } from "../src/router.ts";
import { addAgent, addRunner, direct, world } from "./helpers.ts";

function turn(app: Parameters<typeof enqueue>[0], agent: string, conversationId: number, extra: Partial<Parameters<typeof enqueue>[1]> = {}) {
  return enqueue(app, { agent, conversationId, trigger: "message", ...extra });
}

test("enqueue copies the agent's settings into the turn", (t) => {
  const { app } = world(t);
  addAgent(app, "scribe", "Scribe", { capabilities: ["gpu"], write: true, preferredRunner: "alpha", pinnedRunner: "beta" });
  const run = turn(app, "scribe", direct(app, "scribe").id);
  assert.deepEqual(run.capabilities, ["gpu"]);
  assert.equal(run.write, true);
  assert.equal(run.preferredRunner, "alpha");
  assert.equal(run.pinnedRunner, "beta");
  assert.equal(run.maxAttempts, app.cfg.maxAttempts);
  assert.equal(run.state, "queued");
});

test("claim leases the turn, counts the attempt and sets the lease expiry", (t) => {
  const { app, clock } = world(t);
  addAgent(app, "scribe");
  addRunner(app, { name: "main" });
  turn(app, "scribe", direct(app, "scribe").id);
  const run = claim(app, "main");
  assert.ok(run);
  assert.equal(run.state, "leased");
  assert.equal(run.attempts, 1);
  assert.equal(run.runner, "main");
  assert.equal(run.leaseExpires, clock.now() + app.cfg.leaseMs);
  assert.equal(claim(app, "main"), null);
});

test("two workers racing for one turn get exactly one winner", (t) => {
  const { app, dir } = world(t);
  addAgent(app, "scribe");
  addRunner(app, { name: "alpha", rank: 1 });
  addRunner(app, { name: "beta", rank: 1 });
  const run = turn(app, "scribe", direct(app, "scribe").id);
  const second = openApp({ home: dir, clock: app.clock });
  t.after(() => second.close());
  const results = [claim(app, "alpha"), claim(second, "beta")];
  assert.equal(results.filter((r) => r !== null).length, 1);
  assert.equal(requireRun(app, run.id).attempts, 1);
});

test("the conditional update lets only one of two stale claims through", (t) => {
  const { app, dir } = world(t);
  addAgent(app, "scribe");
  const run = turn(app, "scribe", direct(app, "scribe").id);
  const second = openApp({ home: dir, clock: app.clock });
  t.after(() => second.close());
  assert.equal(tryLease(app, run.id, "alpha"), true);
  assert.equal(tryLease(second, run.id, "beta"), false);
  assert.equal(requireRun(app, run.id).runner, "alpha");
});

test("a disabled runner claims nothing", (t) => {
  const { app } = world(t);
  addAgent(app, "scribe");
  addRunner(app, { name: "main" });
  turn(app, "scribe", direct(app, "scribe").id);
  setEnabled(app, "main", false);
  assert.equal(claim(app, "main"), null);
  setEnabled(app, "main", true);
  assert.ok(claim(app, "main"));
});

test("an unknown runner claims nothing", (t) => {
  const { app } = world(t);
  addAgent(app, "scribe");
  turn(app, "scribe", direct(app, "scribe").id);
  assert.equal(claim(app, "ghost"), null);
});

test("a turn waits for its run-after time", (t) => {
  const { app, clock } = world(t);
  addAgent(app, "scribe");
  addRunner(app, { name: "main" });
  turn(app, "scribe", direct(app, "scribe").id, { runAfter: clock.now() + 5000 });
  assert.equal(claim(app, "main"), null);
  clock.advance(5000);
  assert.ok(claim(app, "main"));
});

test("only one turn per conversation runs at a time", (t) => {
  const { app } = world(t);
  addAgent(app, "scribe");
  addRunner(app, { name: "a", rank: 1, slots: 2 });
  const chat = direct(app, "scribe");
  turn(app, "scribe", chat.id);
  turn(app, "scribe", chat.id);
  const first = claim(app, "a");
  assert.ok(first);
  assert.equal(claim(app, "a"), null);
  assert.ok(complete(app, first.id, "a", 1, "ok"));
  assert.ok(claim(app, "a"));
});

test("an earlier message held back by a future run-after blocks later ones in that chat", (t) => {
  const { app, clock } = world(t);
  addAgent(app, "scribe");
  addRunner(app, { name: "a" });
  const chat = direct(app, "scribe");
  const early = turn(app, "scribe", chat.id, { runAfter: clock.now() + 10_000 });
  const later = turn(app, "scribe", chat.id);
  assert.equal(claim(app, "a"), null);
  clock.advance(10_000);
  assert.equal(claim(app, "a")?.id, early.id);
  assert.ok(later.id > early.id);
});

test("human-triggered turns go first, then continue, then the rest, oldest first", (t) => {
  const { app } = world(t);
  for (const slug of ["a1", "a2", "a3", "a4", "a5"]) addAgent(app, slug);
  addRunner(app, { name: "main", slots: 5 });
  const make = (slug: string, trigger: "schedule" | "task" | "continue" | "group" | "message") =>
    enqueue(app, { agent: slug, conversationId: direct(app, slug).id, trigger }).id;
  const ids = [make("a1", "schedule"), make("a2", "continue"), make("a3", "task"), make("a4", "message"), make("a5", "group")];
  const order: number[] = [];
  for (let i = 0; i < 5; i++) order.push(claim(app, "main")?.id ?? -1);
  assert.deepEqual(order, [ids[3], ids[4], ids[1], ids[0], ids[2]]);
});

test("a runner needs every required capability and any pin", (t) => {
  const { app } = world(t);
  addAgent(app, "gpu-agent", "G", { capabilities: ["gpu", "net"] });
  addAgent(app, "pinned-agent", "P", { pinnedRunner: "beta" });
  addRunner(app, { name: "alpha", capabilities: ["gpu"], rank: 1 });
  addRunner(app, { name: "beta", capabilities: ["gpu", "net"], rank: 2 });
  const g = turn(app, "gpu-agent", direct(app, "gpu-agent").id);
  const p = turn(app, "pinned-agent", direct(app, "pinned-agent").id);
  assert.equal(claim(app, "alpha"), null);
  assert.equal(claim(app, "beta")?.id, g.id);
  const next = claim(app, "alpha");
  assert.equal(next, null);
  assert.equal(requireRun(app, p.id).state, "queued");
});

test("a claim can pass its own capabilities", (t) => {
  const { app } = world(t);
  addAgent(app, "gpu-agent", "G", { capabilities: ["gpu"] });
  addRunner(app, { name: "alpha" });
  turn(app, "gpu-agent", direct(app, "gpu-agent").id);
  assert.equal(claim(app, "alpha"), null);
  assert.ok(claim(app, "alpha", ["gpu"]));
});

test("a writing turn waits while another turn of the same agent is leased", (t) => {
  const { app } = world(t);
  addAgent(app, "scribe", "Scribe", { write: true });
  addRunner(app, { name: "a", slots: 2 });
  const first = turn(app, "scribe", direct(app, "scribe").id);
  const secondChat = direct(app, "scribe");
  const second = turn(app, "scribe", secondChat.id);
  assert.equal(claim(app, "a")?.id, first.id);
  assert.equal(claim(app, "a"), null);
  complete(app, first.id, "a", 1, "done");
  assert.equal(claim(app, "a")?.id, second.id);
});

test("a non-writing turn is not held by another turn of the same agent", (t) => {
  const { app } = world(t);
  addAgent(app, "scribe");
  addRunner(app, { name: "a", slots: 2 });
  turn(app, "scribe", direct(app, "scribe").id);
  turn(app, "scribe", direct(app, "scribe").id);
  assert.ok(claim(app, "a"));
  assert.ok(claim(app, "a"));
});

test("a runner with no free slot claims nothing", (t) => {
  const { app } = world(t);
  addAgent(app, "a1");
  addAgent(app, "a2");
  addRunner(app, { name: "main", slots: 1 });
  turn(app, "a1", direct(app, "a1").id);
  turn(app, "a2", direct(app, "a2").id);
  assert.ok(claim(app, "main"));
  assert.equal(claim(app, "main"), null);
});

test("a runner that is not the best place leaves the turn for a better live runner", (t) => {
  const { app } = world(t);
  addAgent(app, "scribe");
  addRunner(app, { name: "fast", rank: 1 });
  addRunner(app, { name: "spare", rank: 2 });
  claim(app, "fast");
  turn(app, "scribe", direct(app, "scribe").id);
  assert.equal(claim(app, "spare"), null);
  assert.ok(claim(app, "fast"));
});

test("after the grace period any fitting runner may take the turn", (t) => {
  const { app, clock } = world(t);
  addAgent(app, "scribe");
  addRunner(app, { name: "fast", rank: 1 });
  addRunner(app, { name: "spare", rank: 2 });
  claim(app, "fast");
  turn(app, "scribe", direct(app, "scribe").id);
  clock.advance(app.cfg.graceMs - 1);
  checkIn(app, "fast");
  assert.equal(claim(app, "spare"), null);
  clock.advance(1);
  assert.ok(claim(app, "spare"));
});

test("a runner that has gone quiet does not hold a turn back", (t) => {
  const { app, clock } = world(t);
  addAgent(app, "scribe");
  addRunner(app, { name: "fast", rank: 1 });
  addRunner(app, { name: "spare", rank: 2 });
  claim(app, "fast");
  clock.advance(app.cfg.liveMs + 1);
  turn(app, "scribe", direct(app, "scribe").id);
  assert.ok(claim(app, "spare"));
});

test("a disabled runner does not hold a turn back", (t) => {
  const { app } = world(t);
  addAgent(app, "scribe");
  addRunner(app, { name: "fast", rank: 1 });
  addRunner(app, { name: "spare", rank: 2 });
  claim(app, "fast");
  setEnabled(app, "fast", false);
  turn(app, "scribe", direct(app, "scribe").id);
  assert.ok(claim(app, "spare"));
});

test("a runner marked down is skipped until it checks in", (t) => {
  const { app, clock } = world(t);
  addAgent(app, "scribe");
  addRunner(app, { name: "fast", rank: 1 });
  addRunner(app, { name: "spare", rank: 2 });
  claim(app, "fast");
  clock.advance(app.cfg.downAfterMs + 1);
  const report = sweep(app);
  assert.deepEqual(report.down, ["fast"]);
  assert.deepEqual(sweep(app).down, [], "marked down once");
  turn(app, "scribe", direct(app, "scribe").id);
  assert.ok(claim(app, "spare"));
  claim(app, "fast");
  assert.equal(getRunner(app, "fast")?.down, false);
});

test("a runner holding a live lease is never marked down", (t) => {
  const { app, clock } = world(t, { leaseMs: 10 * 60_000 });
  addAgent(app, "scribe");
  addRunner(app, { name: "fast" });
  turn(app, "scribe", direct(app, "scribe").id);
  claim(app, "fast");
  clock.advance(app.cfg.downAfterMs + 1000);
  assert.deepEqual(sweep(app).down, []);
});

test("the preferred runner beats rank, and the session runner beats both", (t) => {
  const { app, clock } = world(t);
  addAgent(app, "scribe", "Scribe", { preferredRunner: "pref" });
  addRunner(app, { name: "low", rank: 1 });
  addRunner(app, { name: "pref", rank: 5 });
  addRunner(app, { name: "sticky", rank: 9 });
  const chat = direct(app, "scribe");
  for (const name of ["low", "pref", "sticky"]) claim(app, name);
  turn(app, "scribe", chat.id);
  assert.equal(claim(app, "low"), null, "preferred runner is the better place");
  app.db.prepare("UPDATE members SET session_id = 's', session_runner = 'sticky', session_at = ? WHERE agent = 'scribe'").run(clock.now());
  assert.equal(claim(app, "pref"), null, "session runner is better still");
  assert.ok(claim(app, "sticky"));
});

test("the session preference lapses after the sticky window", (t) => {
  const { app, clock } = world(t);
  addAgent(app, "scribe");
  addRunner(app, { name: "low", rank: 1 });
  addRunner(app, { name: "sticky", rank: 9 });
  const chat = direct(app, "scribe");
  app.db.prepare("UPDATE members SET session_id = 's', session_runner = 'sticky', session_at = ? WHERE agent = 'scribe'").run(clock.now());
  clock.advance(app.cfg.stickyMs + 1);
  claim(app, "sticky");
  claim(app, "low");
  turn(app, "scribe", chat.id);
  assert.equal(claim(app, "sticky"), null);
  assert.ok(claim(app, "low"));
});

test("heartbeat succeeds only for the holder of a leased turn", (t) => {
  const { app, clock } = world(t);
  addAgent(app, "scribe");
  addRunner(app, { name: "a" });
  addRunner(app, { name: "b" });
  turn(app, "scribe", direct(app, "scribe").id);
  const run = claim(app, "a");
  assert.ok(run);
  clock.advance(30_000);
  assert.equal(heartbeat(app, run.id, "b", 1), false);
  assert.equal(heartbeat(app, run.id, "a", 1), true);
  assert.equal(requireRun(app, run.id).leaseExpires, clock.now() + app.cfg.leaseMs);
  complete(app, run.id, "a", 1, "ok");
  assert.equal(heartbeat(app, run.id, "a", 1), false);
});

test("a late completion after the lease was reassigned changes nothing", (t) => {
  const { app, clock } = world(t);
  addAgent(app, "scribe");
  addRunner(app, { name: "a" });
  addRunner(app, { name: "b" });
  turn(app, "scribe", direct(app, "scribe").id);
  const first = claim(app, "a");
  assert.ok(first);
  clock.advance(app.cfg.leaseMs + 1);
  sweep(app);
  const second = claim(app, "b");
  assert.equal(second?.id, first.id);
  assert.equal(complete(app, first.id, "a", 1, "late"), false);
  assert.equal(requireRun(app, first.id).state, "leased");
  assert.equal(complete(app, first.id, "b", 2, "on time"), true);
  assert.equal(requireRun(app, first.id).result, "on time");
});

test("the same runner reclaiming a turn is not confused by its own stale report from the earlier attempt", (t) => {
  const { app, clock } = world(t);
  addAgent(app, "scribe");
  addRunner(app, { name: "a" });
  turn(app, "scribe", direct(app, "scribe").id);
  const first = claim(app, "a");
  assert.ok(first);
  clock.advance(app.cfg.leaseMs + 1);
  sweep(app);
  const second = claim(app, "a");
  assert.equal(second?.id, first.id);
  assert.equal(second?.attempts, 2);
  assert.equal(heartbeat(app, first.id, "a", 1), false);
  assert.equal(fail(app, first.id, "a", 1, "stale"), null);
  assert.equal(complete(app, first.id, "a", 1, "stale"), false);
  assert.equal(requireRun(app, first.id).state, "leased");
  assert.equal(complete(app, first.id, "a", 2, "fresh"), true);
  assert.equal(requireRun(app, first.id).result, "fresh");
});

test("a failure goes back to the queue while attempts remain, then fails", (t) => {
  const { app, clock } = world(t, { maxAttempts: 2 });
  addAgent(app, "scribe");
  addRunner(app, { name: "a" });
  const chat = direct(app, "scribe");
  const run = turn(app, "scribe", chat.id);
  claim(app, "a");
  assert.equal(fail(app, run.id, "a", 1, "timeout"), "requeued");
  assert.equal(claim(app, "a"), null, "waits out the retry delay");
  clock.advance(app.cfg.retryDelayMs);
  claim(app, "a");
  assert.equal(fail(app, run.id, "a", 2, "timeout again"), "failed");
  assert.equal(requireRun(app, run.id).state, "failed");
  assert.equal(requireRun(app, run.id).error, "timeout again");
  assert.match(listMessages(app, chat.id).at(-1)?.text ?? "", /failed: timeout again/);
});

test("a final failure skips retries", (t) => {
  const { app } = world(t);
  addAgent(app, "scribe");
  addRunner(app, { name: "a" });
  const run = turn(app, "scribe", direct(app, "scribe").id);
  claim(app, "a");
  assert.equal(fail(app, run.id, "a", 1, "refused", { final: true }), "failed");
  assert.equal(requireRun(app, run.id).attempts, 1);
});

test("a failure report from a non-holder is ignored", (t) => {
  const { app } = world(t);
  addAgent(app, "scribe");
  addRunner(app, { name: "a" });
  addRunner(app, { name: "b" });
  const run = turn(app, "scribe", direct(app, "scribe").id);
  claim(app, "a");
  assert.equal(fail(app, run.id, "b", 1, "nope"), null);
  assert.equal(requireRun(app, run.id).state, "leased");
});

test("the sweep requeues an expired lease with a note, then fails it after the last attempt", (t) => {
  const { app, clock } = world(t, { maxAttempts: 2 });
  addAgent(app, "scribe");
  addRunner(app, { name: "a" });
  const chat = direct(app, "scribe");
  const run = turn(app, "scribe", chat.id);
  claim(app, "a");
  clock.advance(app.cfg.leaseMs - 1);
  assert.deepEqual(sweep(app).requeued, []);
  clock.advance(1);
  assert.deepEqual(sweep(app).requeued, [run.id]);
  assert.match(requireRun(app, run.id).error ?? "", /lease lapsed: a went quiet during attempt 1 of 2/);
  claim(app, "a");
  clock.advance(app.cfg.leaseMs);
  assert.deepEqual(sweep(app).failed, [run.id]);
  const failed = requireRun(app, run.id);
  assert.equal(failed.state, "failed");
  assert.match(failed.error ?? "", /lease lapsed: a went quiet during attempt 2 of 2/);
  const last = listMessages(app, chat.id).at(-1);
  assert.equal(last?.authorKind, "system");
  assert.match(last?.text ?? "", /attempt 2 of 2/);
});

test("a completion that lands before the sweep wins the race", (t) => {
  const { app, clock } = world(t);
  addAgent(app, "scribe");
  addRunner(app, { name: "a" });
  const run = turn(app, "scribe", direct(app, "scribe").id);
  claim(app, "a");
  clock.advance(app.cfg.leaseMs + 1);
  assert.equal(complete(app, run.id, "a", 1, "just in time"), true);
  assert.deepEqual(sweep(app).requeued, []);
  assert.equal(requireRun(app, run.id).state, "done");
});

test("queued, leased or finished turns can be closed as failed or cancelled", (t) => {
  const { app } = world(t);
  addAgent(app, "a1");
  addAgent(app, "a2");
  addAgent(app, "a3");
  addRunner(app, { name: "a", slots: 2 });
  const one1 = turn(app, "a1", direct(app, "a1").id);
  const two = turn(app, "a2", direct(app, "a2").id);
  const three = turn(app, "a3", direct(app, "a3").id);
  claim(app, "a");
  const doneId = claim(app, "a")?.id;
  assert.ok(doneId);
  complete(app, doneId, "a", 1, "ok");
  const closed = closeRuns(app, [one1.id, two.id, three.id, doneId], "cancelled", "owner stopped it");
  assert.equal(closed.length, 2);
  assert.equal(requireRun(app, doneId).state, "done");
  assert.equal(closeRuns(app, [three.id], "failed", "x").length, 0);
});

test("events are stored once per (run, seq), server events count down, and clients replay after an id", (t) => {
  const { app } = world(t);
  addAgent(app, "scribe");
  const chat = direct(app, "scribe");
  const run = turn(app, "scribe", chat.id);
  assert.equal(appendEvent(app, run.id, 1, "start", {}), true);
  assert.equal(appendEvent(app, run.id, 1, "start", {}), false, "a resend is harmless");
  assert.equal(appendEvent(app, run.id, 2, "text", { t: "hi" }), true);
  assert.equal(serverEvent(app, run.id, "note", {}), -1);
  assert.equal(serverEvent(app, run.id, "note", {}), -2);
  const all = eventsAfter(app, chat.id, 0);
  assert.deepEqual(all.map((e) => e.seq), [1, 2, -1, -2]);
  const afterSecond = eventsAfter(app, chat.id, all[1]?.id ?? 0);
  assert.deepEqual(afterSecond.map((e) => e.seq), [-1, -2]);
  assert.equal(one<{ n: number }>(app.db, "SELECT COUNT(*) AS n FROM run_events")?.n, 4);
});

test("a repeated client id returns the first message and starts no second turn", (t) => {
  const { app } = world(t);
  addAgent(app, "scribe");
  const chat = direct(app, "scribe");
  const first = sendHumanMessage(app, chat.id, "hello", "c-1");
  const again = sendHumanMessage(app, chat.id, "hello", "c-1");
  assert.equal(first.created, true);
  assert.equal(again.created, false);
  assert.equal(again.message.id, first.message.id);
  assert.equal(first.runs.length, 1);
  assert.equal(again.runs.length, 0);
  assert.equal(one<{ n: number }>(app.db, "SELECT COUNT(*) AS n FROM runs")?.n, 1);
});

test("completing a direct turn posts the agent's reply", (t) => {
  const { app } = world(t);
  addAgent(app, "scribe");
  addRunner(app, { name: "a" });
  const chat = direct(app, "scribe");
  sendHumanMessage(app, chat.id, "hello");
  const run = claim(app, "a");
  assert.ok(run);
  assert.equal(completeTurn(app, run.id, "a", 1, "hi there", 12, "sess-1"), true);
  assert.equal(completeTurn(app, run.id, "a", 1, "again", 12), false);
  const texts = listMessages(app, chat.id).map((m) => m.text);
  assert.deepEqual(texts, ["hello", "hi there"]);
  assert.equal(getRun(app, run.id)?.state, "done");
  assert.equal(one<{ session_id: string }>(app.db, "SELECT session_id FROM members")?.session_id, "sess-1");
});
