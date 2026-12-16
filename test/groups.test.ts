import { test } from "node:test";
import assert from "node:assert/strict";
import { createConversation, getConversation, leaveConversation, listMessages } from "../src/conversations.ts";
import type { Member } from "../src/conversations.ts";
import { parseMentions, tokensToday } from "../src/groups.ts";
import { claim, listRuns } from "../src/queue.ts";
import { completeTurn, continueGroup, failTurn, sendHumanMessage, sweepAll } from "../src/router.ts";
import { addAgent, addRunner, trio, world } from "./helpers.ts";

const members: Member[] = [
  { slug: "researcher", name: "Ines Calder" },
  { slug: "writer", name: "Wes Harlan" },
  { slug: "reviewer", name: "Rue Okafor" },
  { slug: "wes-b", name: "Wes Brandt" },
];

test("mentions match slug, full name, name without spaces and a unique first word", () => {
  assert.deepEqual(parseMentions("@researcher go", members), ["researcher"]);
  assert.deepEqual(parseMentions("@Ines Calder go", members), ["researcher"]);
  assert.deepEqual(parseMentions("@InesCalder go", members), ["researcher"]);
  assert.deepEqual(parseMentions("@ines go", members), ["researcher"]);
  assert.deepEqual(parseMentions("@rue, please", members), ["reviewer"]);
});

test("a first word shared by two members does not match, but the other aliases do", () => {
  assert.deepEqual(parseMentions("@wes hello", members), []);
  assert.deepEqual(parseMentions("@wes harlan hello", members), ["writer"]);
  assert.deepEqual(parseMentions("@wesbrandt hello", members), ["wes-b"]);
});

test("matching is case-insensitive and the longest alias wins", () => {
  assert.deepEqual(parseMentions("@RESEARCHER", members), ["researcher"]);
  const close: Member[] = [{ slug: "ann", name: "Ann" }, { slug: "ann-lee", name: "Lee" }];
  assert.deepEqual(parseMentions("@ann-lee please", close), ["ann-lee"]);
  assert.deepEqual(parseMentions("@ann please", close), ["ann"]);
});

test("a name inside a longer word or an email address does not count", () => {
  assert.deepEqual(parseMentions("@researchers are great", members), []);
  assert.deepEqual(parseMentions("write to bob@writer.example.com", members), []);
  assert.deepEqual(parseMentions("see foo@researcher", members), []);
  assert.deepEqual(parseMentions("@writer_two is not writer", members), []);
  assert.deepEqual(parseMentions("hey writer, no at sign", members), []);
});

test("self-mentions are ignored and each agent counts once, in order of mention", () => {
  assert.deepEqual(parseMentions("@writer then @researcher then @writer", members, "writer"), ["researcher"]);
  assert.deepEqual(parseMentions("@reviewer @researcher @reviewer.", members), ["reviewer", "researcher"]);
});

test("punctuation after a name still counts", () => {
  assert.deepEqual(parseMentions("(@writer) and @reviewer!", members), ["writer", "reviewer"]);
});

test("an unnamed human message goes to the lead, and nobody answers if there is no lead", (t) => {
  const { app } = world(t);
  const chat = trio(app);
  const sent = sendHumanMessage(app, chat.id, "Please draft a post.");
  assert.deepEqual(sent.runs.map((r) => r.agent), ["writer"]);
  addAgent(app, "b1");
  addAgent(app, "b2");
  const leaderless = createConversation(app, { kind: "group", title: "x", members: ["b1", "b2"] });
  assert.deepEqual(sendHumanMessage(app, leaderless.id, "anyone?").runs, []);
});

test("named agents answer one at a time, in order of mention", (t) => {
  const { app } = world(t);
  addRunner(app, { name: "main", slots: 3 });
  const chat = trio(app);
  const sent = sendHumanMessage(app, chat.id, "@reviewer and @researcher, look at this");
  assert.deepEqual(sent.runs.map((r) => r.agent), ["reviewer"]);
  assert.deepEqual(getConversation(app, chat.id)?.waiting, ["researcher"]);
  const first = claim(app, "main");
  assert.ok(first);
  assert.equal(claim(app, "main"), null);
  completeTurn(app, first.id, "main", 1, "Looks fine.", 10);
  assert.deepEqual(listRuns(app, chat.id).map((r) => r.agent), ["reviewer", "researcher"]);
});

test("agents named in a reply join the waiting list; a reply naming nobody ends the exchange", (t) => {
  const { app } = world(t);
  addRunner(app, { name: "main" });
  const chat = trio(app);
  sendHumanMessage(app, chat.id, "draft please");
  const writer = claim(app, "main");
  assert.ok(writer);
  completeTurn(app, writer.id, "main", 1, "Draft ready. @researcher can you check it?", 10);
  const researcher = claim(app, "main");
  assert.equal(researcher?.agent, "researcher");
  completeTurn(app, researcher.id, "main", 1, "Checked, all good.", 10);
  assert.equal(claim(app, "main"), null);
  assert.deepEqual(getConversation(app, chat.id)?.waiting, []);
  assert.equal(listRuns(app, chat.id).length, 2);
});

test("a member who left cannot be named", (t) => {
  const { app } = world(t);
  const chat = trio(app);
  leaveConversation(app, chat.id, "reviewer");
  const sent = sendHumanMessage(app, chat.id, "@reviewer hi");
  assert.deepEqual(sent.runs.map((r) => r.agent), ["writer"], "the name does not count, so the lead answers");
  sendHumanMessage(app, chat.id, "@reviewer and @researcher hi");
  assert.deepEqual(getConversation(app, chat.id)?.waiting, ["researcher"]);
});

test("the hop cap pauses the chat and Continue resets the count", (t) => {
  const { app } = world(t);
  addRunner(app, { name: "main" });
  const chat = trio(app, { hopCap: 2 });
  sendHumanMessage(app, chat.id, "@writer start");
  const a = claim(app, "main");
  assert.ok(a);
  completeTurn(app, a.id, "main", 1, "@researcher your turn", 5);
  const b = claim(app, "main");
  assert.ok(b);
  completeTurn(app, b.id, "main", 1, "@writer back to you", 5);
  assert.equal(claim(app, "main"), null);
  const paused = getConversation(app, chat.id);
  assert.equal(paused?.paused, "hops");
  assert.deepEqual(paused?.waiting, ["writer"]);
  const resumed = continueGroup(app, chat.id);
  assert.deepEqual(resumed.map((r) => [r.agent, r.trigger]), [["writer", "continue"]]);
  const after = getConversation(app, chat.id);
  assert.equal(after?.paused, null);
  assert.equal(after?.hops, 1);
});

test("a loop that would never end always stops", (t) => {
  const { app } = world(t);
  addRunner(app, { name: "main" });
  const chat = trio(app, { hopCap: 5 });
  sendHumanMessage(app, chat.id, "@writer ping");
  let turns = 0;
  for (let run = claim(app, "main"); run && turns < 50; run = claim(app, "main")) {
    turns++;
    completeTurn(app, run.id, "main", 1, run.agent === "writer" ? "@researcher ping" : "@writer pong", 1);
  }
  assert.equal(turns, 5);
  assert.equal(getConversation(app, chat.id)?.paused, "hops");
});

test("a new human message resets the hop count and lifts a hop pause", (t) => {
  const { app } = world(t);
  addRunner(app, { name: "main" });
  const chat = trio(app, { hopCap: 1 });
  sendHumanMessage(app, chat.id, "@writer one");
  const a = claim(app, "main");
  assert.ok(a);
  completeTurn(app, a.id, "main", 1, "@reviewer next", 1);
  assert.equal(getConversation(app, chat.id)?.paused, "hops");
  const sent = sendHumanMessage(app, chat.id, "@researcher fresh start");
  assert.deepEqual(sent.runs.map((r) => r.agent), ["researcher"]);
  assert.equal(getConversation(app, chat.id)?.paused, null);
});

test("Continue does nothing when the chat is not paused", (t) => {
  const { app } = world(t);
  const chat = trio(app);
  assert.deepEqual(continueGroup(app, chat.id), []);
});

test("the daily budget pauses the chat until the next day boundary", (t) => {
  const { app, clock } = world(t);
  addRunner(app, { name: "main" });
  const chat = trio(app);
  app.db.prepare("UPDATE conversations SET daily_budget = 100 WHERE id = ?").run(chat.id);
  sendHumanMessage(app, chat.id, "@writer go");
  const a = claim(app, "main");
  assert.ok(a);
  completeTurn(app, a.id, "main", 1, "@researcher over to you", 100);
  assert.equal(tokensToday(app, chat.id), 100);
  assert.equal(getConversation(app, chat.id)?.paused, "budget");
  assert.equal(claim(app, "main"), null);
  clock.advance(5 * 3_600_000);
  sweepAll(app);
  assert.equal(getConversation(app, chat.id)?.paused, "budget", "still the same day");
  clock.advance(24 * 3_600_000);
  const report = sweepAll(app);
  assert.equal(report.resumed.length, 1);
  assert.equal(getConversation(app, chat.id)?.paused, null);
  assert.equal(claim(app, "main")?.agent, "researcher");
});

test("failed attempts count against the budget", (t) => {
  const { app } = world(t);
  addRunner(app, { name: "main" });
  const chat = trio(app);
  sendHumanMessage(app, chat.id, "@writer go");
  const a = claim(app, "main");
  assert.ok(a);
  failTurn(app, a.id, "main", 1, "model timeout", false, 70);
  assert.equal(tokensToday(app, chat.id), 70);
});

test("a turn that fails for good pauses the chat with reason failed", (t) => {
  const { app } = world(t);
  addRunner(app, { name: "main" });
  const chat = trio(app);
  sendHumanMessage(app, chat.id, "@writer go");
  const a = claim(app, "main");
  assert.ok(a);
  failTurn(app, a.id, "main", 1, "refused", true);
  assert.equal(getConversation(app, chat.id)?.paused, "failed");
  assert.match(listMessages(app, chat.id).at(-1)?.text ?? "", /refused/);
});

test("in a direct chat a budget at the limit pauses instead of queueing", (t) => {
  const { app } = world(t);
  addAgent(app, "scribe");
  addRunner(app, { name: "main" });
  const chat = createConversation(app, { kind: "direct", title: "scribe", members: ["scribe"], dailyBudget: 10 });
  sendHumanMessage(app, chat.id, "one");
  const run = claim(app, "main");
  assert.ok(run);
  completeTurn(app, run.id, "main", 1, "ok", 10);
  const second = sendHumanMessage(app, chat.id, "two");
  assert.deepEqual(second.runs, []);
  assert.equal(getConversation(app, chat.id)?.paused, "budget");
});
