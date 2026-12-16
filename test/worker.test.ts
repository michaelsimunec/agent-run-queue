import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { getCard, listCards } from "../src/approvals.ts";
import { main } from "../src/cli.ts";
import { grant } from "../src/grants.ts";
import { getConversation, listMessages } from "../src/conversations.ts";
import { FinalError, standInModel } from "../src/model.ts";
import type { ModelCall } from "../src/model.ts";
import { eventsAfter, listRuns, requireRun, sweep } from "../src/queue.ts";
import { sendHumanMessage } from "../src/router.ts";
import { drain, runOnce } from "../src/worker.ts";
import { addAgent, addRunner, direct, trio, world } from "./helpers.ts";

test("a worker claims a turn, calls the model and posts the reply", async (t) => {
  const { app } = world(t);
  addAgent(app, "scribe");
  addRunner(app, { name: "main" });
  const chat = direct(app, "scribe");
  sendHumanMessage(app, chat.id, "hello");
  const report = await runOnce(app, "main", standInModel({ scribe: ["Hello back."] }));
  assert.equal(report?.outcome, "done");
  assert.deepEqual(listMessages(app, chat.id).map((m) => m.text), ["hello", "Hello back."]);
  assert.ok(requireRun(app, report?.run.id ?? 0).state === "done");
  assert.deepEqual(eventsAfter(app, chat.id, 0).map((e) => e.kind), ["start", "reply"]);
  assert.equal(await runOnce(app, "main", standInModel()), null);
});

test("the stand-in model is deterministic, per agent, and repeats its last line", async () => {
  const model = standInModel({ a: ["one", "two"] });
  const req = { agent: "a", model: "small" as const, system: "role", messages: [{ author: "human", text: "hi" }] };
  const replies = [await model(req), await model(req), await model(req)];
  assert.deepEqual(replies.map((r) => r.text), ["one", "two", "two"]);
  assert.equal(replies[0]?.tokens, (await standInModel({ a: ["one"] })(req)).tokens);
  assert.match((await model({ ...req, agent: "other" })).text, /stand-in reply from other/);
});

test("a model error sends the turn back, and a final error fails it without retries", async (t) => {
  const { app, clock } = world(t);
  addAgent(app, "scribe");
  addRunner(app, { name: "main" });
  const chat = direct(app, "scribe");
  sendHumanMessage(app, chat.id, "hello");
  const flaky: ModelCall = async () => {
    throw new Error("upstream timeout");
  };
  assert.equal((await runOnce(app, "main", flaky))?.outcome, "requeued");
  clock.advance(app.cfg.retryDelayMs);
  const refusing: ModelCall = async () => {
    throw new FinalError("refused");
  };
  assert.equal((await runOnce(app, "main", refusing))?.outcome, "failed");
  const run = listRuns(app, chat.id)[0];
  assert.equal(run?.state, "failed");
  assert.equal(run?.attempts, 2);
  assert.equal(getConversation(app, chat.id)?.paused, "failed");
});

test("a model call that outlasts its lease does not overwrite the turn", async (t) => {
  const { app, clock } = world(t);
  addAgent(app, "scribe");
  addRunner(app, { name: "slow" });
  addRunner(app, { name: "quick" });
  const chat = direct(app, "scribe");
  sendHumanMessage(app, chat.id, "hello");
  const slow: ModelCall = async () => {
    clock.advance(app.cfg.leaseMs + 1);
    sweep(app);
    assert.equal((await runOnce(app, "quick", standInModel({ scribe: ["quick reply"] })))?.outcome, "done");
    return { text: "slow reply", tokens: 1 };
  };
  assert.equal((await runOnce(app, "slow", slow))?.outcome, "lost");
  assert.deepEqual(listMessages(app, chat.id).map((m) => m.text), ["hello", "quick reply"]);
});

test("a stale worker runs no tool call after its lease moved on", async (t) => {
  const { app, clock } = world(t);
  addAgent(app, "scribe");
  addRunner(app, { name: "slow" });
  grant(app, "scribe", "email.send");
  const chat = direct(app, "scribe");
  sendHumanMessage(app, chat.id, "please email");
  const mail = { name: "email.send", args: { to: "a@example.com", subject: "Hi", body: "Hello" } };
  const slow: ModelCall = async () => {
    clock.advance(app.cfg.leaseMs + 1);
    sweep(app);
    return { text: "Sending.", tokens: 1, toolCalls: [mail] };
  };
  assert.equal((await runOnce(app, "slow", slow))?.outcome, "lost");
  assert.equal(listCards(app).length, 0, "no approval card was filed");
  assert.equal(eventsAfter(app, chat.id, 0).some((e) => e.kind === "tool"), false);
  assert.equal(requireRun(app, 1).state, "queued");
});

test("tool calls go through the grant check and the approval card", async (t) => {
  const { app } = world(t);
  addAgent(app, "scribe");
  addRunner(app, { name: "main" });
  const chat = direct(app, "scribe");
  const mail = { name: "email.send", args: { to: "a@example.com", subject: "Hi", body: "Hello" } };
  const model = standInModel({ scribe: [{ text: "Sending.", toolCalls: [mail] }, { text: "Sending again.", toolCalls: [mail] }] });
  sendHumanMessage(app, chat.id, "please email");
  const denied = await runOnce(app, "main", model);
  assert.match(denied?.reply ?? "", /no grant for email.send/);
  grant(app, "scribe", "email.send");
  sendHumanMessage(app, chat.id, "try again");
  const pending = await runOnce(app, "main", model);
  assert.match(pending?.reply ?? "", /waiting for approval card/);
  assert.equal(listCards(app, "pending").length, 1);
  assert.equal(getCard(app, 1)?.state, "pending");
});

test("a group hand-off runs end to end across two workers", async (t) => {
  const { app } = world(t);
  const chat = trio(app);
  addRunner(app, { name: "steady", rank: 1 });
  addRunner(app, { name: "spare", rank: 2 });
  const model = standInModel({
    writer: ["Draft done. @researcher please check."],
    researcher: ["Checked. @reviewer please read."],
    reviewer: ["Approved."],
  });
  sendHumanMessage(app, chat.id, "write the post");
  await drain(app, "steady", model);
  await drain(app, "spare", model);
  assert.deepEqual(listRuns(app, chat.id).map((r) => [r.agent, r.state, r.runner]), [
    ["writer", "done", "steady"], ["researcher", "done", "steady"], ["reviewer", "done", "steady"],
  ]);
  assert.equal(listMessages(app, chat.id).at(-1)?.text, "Approved.");
});

test("the CLI sets up agents, chats, grants and routines in a data folder", async (t) => {
  const { app, dir } = world(t);
  assert.match(await main(["init"], app), /initialised/);
  await main(["agent", "add", "scribe", "--name", "Scribe", "--tools", "workspace.read"], app);
  await main(["agent", "add", "editor", "--name", "Edi Torres"], app);
  assert.equal((await main(["agent", "list"], app)).split("\n").length, 2);
  assert.match(await main(["chat", "send", "scribe", "hello there"], app), /queued turns: 1/);
  assert.match(await main(["runner", "start", "main", "--once"], app), /1 turns run by main/);
  assert.match(await main(["queue", "status"], app), /done 1/);
  assert.match(await main(["group", "create", "Pair", "scribe", "editor", "--lead", "editor", "--hops", "2"], app), /created group/);
  assert.match(await main(["group", "send", "2", "hi both"], app), /queued turns: 2/);
  assert.match(await main(["group", "continue", "2"], app), /continued/);
  assert.match(await main(["grant", "add", "scribe", "email.send"], app), /granted/);
  await assert.rejects(main(["grant", "add", "scribe", "system.restart"], app), /cannot be granted/);
  assert.match(await main(["grant", "revoke", "scribe", "email.send"], app), /revoked/);
  assert.match(await main(["routine", "add", "scribe", "digest", "--weekly", "mon", "08:00", "--prompt", "Summarise."], app), /Every Monday at 08:00 UTC \(0 8 \* \* 1\)/);
  assert.equal(await main(["routine", "tick"], app), "nothing due");
  assert.match(await main(["sweep"], app), /requeued 0/);
  assert.match(await main(["agent", "archive", "editor"], app), /archived/);
  assert.ok(existsSync(join(dir, "archive", "editor")));
  await assert.rejects(main(["nonsense"], app), /usage/);
});
