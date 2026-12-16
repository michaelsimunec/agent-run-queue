import { test } from "node:test";
import assert from "node:assert/strict";
import { decideCard, expireCards, getCard, isAlwaysAllowed, listCards } from "../src/approvals.ts";
import { callTool } from "../src/calls.ts";
import { decideRequest, fileAccessRequest, grant, hasGrant, isGrantable, listGrants, revoke } from "../src/grants.ts";
import { one } from "../src/db.ts";
import { addAgent, world } from "./helpers.ts";

const mail = { to: "someone@example.com", subject: "Hello", body: "Hi." };

test("a tool needs a live grant for that exact agent and tool", (t) => {
  const { app } = world(t);
  addAgent(app, "scribe");
  addAgent(app, "editor");
  const refused = callTool(app, "scribe", "workspace.write", { path: "a.txt", content: "x" });
  assert.equal(refused.status, "refused");
  assert.match(refused.status === "refused" ? refused.message : "", /no grant for workspace.write/);
  grant(app, "scribe", "workspace.write");
  assert.equal(callTool(app, "scribe", "workspace.write", { path: "a.txt", content: "x" }).status, "ok");
  assert.equal(callTool(app, "editor", "workspace.write", { path: "a.txt", content: "x" }).status, "refused");
  assert.equal(callTool(app, "scribe", "workspace.read", { path: "a.txt" }).status, "refused", "a different tool");
});

test("a revoked grant stops working at once, keeps its row, and can be granted again", (t) => {
  const { app, clock } = world(t);
  addAgent(app, "scribe");
  grant(app, "scribe", "workspace.list");
  assert.equal(callTool(app, "scribe", "workspace.list", {}).status, "ok");
  clock.advance(1000);
  assert.equal(revoke(app, "scribe", "workspace.list"), true);
  assert.equal(revoke(app, "scribe", "workspace.list"), false);
  assert.equal(callTool(app, "scribe", "workspace.list", {}).status, "refused");
  grant(app, "scribe", "workspace.list");
  const rows = listGrants(app, "scribe");
  assert.equal(rows.length, 2);
  assert.equal(rows[0]?.revokedAt, clock.now());
  assert.equal(rows[1]?.revokedAt, null);
});

test("a second live grant for the same agent and tool is refused", (t) => {
  const { app } = world(t);
  addAgent(app, "scribe");
  grant(app, "scribe", "workspace.list");
  assert.throws(() => grant(app, "scribe", "workspace.list"), /already holds/);
});

test("system-control and roster tools can never be granted or called", (t) => {
  const { app } = world(t);
  addAgent(app, "scribe");
  for (const tool of ["system.restart", "roster.add_agent", "roster.archive_agent"]) {
    assert.equal(isGrantable(tool), false);
    assert.throws(() => grant(app, "scribe", tool), /cannot be granted/);
    assert.throws(() => fileAccessRequest(app, "scribe", tool, "please"), /cannot be granted/);
    assert.equal(callTool(app, "scribe", tool, {}).status, "refused");
  }
  assert.equal(isGrantable("Not A Tool"), false);
});

test("an access request is accepted or declined once, and only by a human", (t) => {
  const { app } = world(t);
  addAgent(app, "scribe");
  const req = fileAccessRequest(app, "scribe", "email.send", "I need to send the digest");
  assert.throws(() => decideRequest(app, req.id, "accepted", "agent"), /only a human/);
  assert.equal(hasGrant(app, "scribe", "email.send"), false);
  assert.equal(decideRequest(app, req.id, "accepted", "human"), true);
  assert.equal(hasGrant(app, "scribe", "email.send"), true);
  assert.equal(decideRequest(app, req.id, "declined", "human"), false);
  const other = fileAccessRequest(app, "scribe", "workspace.read", "read notes");
  assert.equal(decideRequest(app, other.id, "declined", "human"), true);
  assert.equal(hasGrant(app, "scribe", "workspace.read"), false);
});

test("an outward tool files a card and sends nothing until a human approves", (t) => {
  const { app } = world(t);
  addAgent(app, "scribe");
  grant(app, "scribe", "email.send");
  const outcome = callTool(app, "scribe", "email.send", mail);
  assert.equal(outcome.status, "pending");
  assert.equal(one<{ n: number }>(app.db, "SELECT COUNT(*) AS n FROM outbox")?.n, 0);
  const cardId = outcome.status === "pending" ? outcome.cardId : -1;
  assert.equal(getCard(app, cardId)?.state, "pending");
});

test("an approval runs the stored call once; a second decision does nothing", (t) => {
  const { app } = world(t);
  addAgent(app, "scribe");
  grant(app, "scribe", "email.send");
  const outcome = callTool(app, "scribe", "email.send", mail);
  const id = outcome.status === "pending" ? outcome.cardId : -1;
  assert.throws(() => decideCard(app, id, "approved", "agent"), /only a human/);
  const first = decideCard(app, id, "approved", "human");
  assert.equal(first.changed, true);
  assert.match(first.card.result ?? "", /recorded in the outbox/);
  const second = decideCard(app, id, "approved", "human");
  assert.equal(second.changed, false);
  assert.equal(decideCard(app, id, "denied", "human").changed, false);
  assert.equal(one<{ n: number }>(app.db, "SELECT COUNT(*) AS n FROM outbox")?.n, 1);
});

test("a denied card runs nothing", (t) => {
  const { app } = world(t);
  addAgent(app, "scribe");
  grant(app, "scribe", "email.send");
  const outcome = callTool(app, "scribe", "email.send", mail);
  const id = outcome.status === "pending" ? outcome.cardId : -1;
  assert.equal(decideCard(app, id, "denied", "human").card.state, "denied");
  assert.equal(one<{ n: number }>(app.db, "SELECT COUNT(*) AS n FROM outbox")?.n, 0);
});

test("a pending card expires after the configured time and cannot be approved late", (t) => {
  const { app, clock } = world(t, { approvalTtlMs: 1000 });
  addAgent(app, "scribe");
  grant(app, "scribe", "email.send");
  const outcome = callTool(app, "scribe", "email.send", mail);
  const id = outcome.status === "pending" ? outcome.cardId : -1;
  clock.advance(1000);
  assert.equal(expireCards(app), 1);
  assert.equal(decideCard(app, id, "approved", "human").changed, false);
  assert.equal(listCards(app, "expired").length, 1);
  assert.equal(one<{ n: number }>(app.db, "SELECT COUNT(*) AS n FROM outbox")?.n, 0);
});

test("the grant is checked again when a card is approved", (t) => {
  const { app } = world(t);
  addAgent(app, "scribe");
  grant(app, "scribe", "email.send");
  const outcome = callTool(app, "scribe", "email.send", mail);
  const id = outcome.status === "pending" ? outcome.cardId : -1;
  revoke(app, "scribe", "email.send");
  const result = decideCard(app, id, "approved", "human");
  assert.match(result.card.result ?? "", /no longer holds a grant/);
  assert.equal(one<{ n: number }>(app.db, "SELECT COUNT(*) AS n FROM outbox")?.n, 0);
});

test("always allow skips the card for that agent and tool only", (t) => {
  const { app } = world(t);
  addAgent(app, "scribe");
  addAgent(app, "editor");
  grant(app, "scribe", "email.send");
  grant(app, "editor", "email.send");
  const first = callTool(app, "scribe", "email.send", mail);
  decideCard(app, first.status === "pending" ? first.cardId : -1, "approved", "human", { always: true });
  assert.equal(isAlwaysAllowed(app, "scribe", "email.send"), true);
  assert.equal(callTool(app, "scribe", "email.send", mail).status, "ok");
  assert.equal(callTool(app, "editor", "email.send", mail).status, "pending");
});

test("workspace tools run inside the agent's own workspace only", (t) => {
  const { app } = world(t);
  addAgent(app, "scribe");
  grant(app, "scribe", "workspace.write");
  assert.equal(callTool(app, "scribe", "workspace.write", { path: "../other/x.txt", content: "x" }).status, "refused");
  assert.equal(callTool(app, "scribe", "workspace.write", { path: "n.txt" }).status, "refused");
});
