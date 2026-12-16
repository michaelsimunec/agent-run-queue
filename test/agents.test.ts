import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { archiveAgent, createAgent, formatRole, getAgent, listAgents, parseRole, readLessons, readRole, setLessons, setRole } from "../src/agents.ts";
import { enqueue, claim, saveSession } from "../src/queue.ts";
import { one } from "../src/db.ts";
import { addAgent, addRunner, direct, role, world } from "./helpers.ts";

test("a role file survives a round trip", () => {
  const original = role("Ines Calder", { tools: ["workspace.read", "email.send"], model: "large", body: "Line one.\n\nLine two." });
  assert.deepEqual(parseRole(formatRole(original)), original);
});

test("unknown front matter keys, bad models and duplicate tools are refused", () => {
  assert.throws(() => parseRole("---\nname: A\nmood: sunny\n---\nbody"), /unknown front matter key/);
  assert.throws(() => parseRole("---\nname: A\nmodel: huge\n---\nbody"), /bad model label/);
  assert.throws(() => parseRole("---\nname: A\ntools: a.b, a.b\n---\nbody"), /duplicate tool/);
  assert.throws(() => parseRole("---\nname: A\nname: B\n---\nbody"), /repeated/);
  assert.throws(() => parseRole("no front matter"), /front matter/);
  assert.throws(() => parseRole("---\nname: A\n"), /not closed/);
});

test("bad slugs are refused and leave nothing behind", (t) => {
  const { app, dir } = world(t);
  for (const slug of ["Bad", "two words", "-lead", "trail-", "a--b", "../x", "", "x".repeat(41)]) {
    assert.throws(() => createAgent(app, slug, role("X")), /bad agent slug/, slug);
  }
  assert.deepEqual(readdirSync(join(dir, "agents")), []);
});

test("a failed create leaves no folder and no row", (t) => {
  const { app, dir } = world(t);
  assert.throws(() => createAgent(app, "scribe", role("Scribe", { model: "huge" as never })), /bad model label/);
  assert.equal(existsSync(join(dir, "agents", "scribe")), false);
  assert.equal(getAgent(app, "scribe"), undefined);
  app.db.exec("CREATE TRIGGER boom BEFORE INSERT ON agents BEGIN SELECT RAISE(ABORT, 'boom'); END");
  assert.throws(() => createAgent(app, "scribe", role("Scribe")), /boom/);
  assert.equal(existsSync(join(dir, "agents", "scribe")), false);
});

test("a slug can be created once", (t) => {
  const { app } = world(t);
  addAgent(app, "scribe");
  assert.throws(() => addAgent(app, "scribe"), /already taken/);
});

test("create makes the role, lessons and workspace", (t) => {
  const { app, dir } = world(t);
  addAgent(app, "scribe", "Scribe", { write: true });
  for (const f of ["role.md", "lessons.md", "workspace"]) assert.ok(existsSync(join(dir, "agents", "scribe", f)));
  assert.equal(getAgent(app, "scribe")?.settings.write, true);
  assert.equal(readRole(app, "scribe").name, "Scribe");
});

test("archive moves the folder aside, keeps the row and keeps the slug taken", (t) => {
  const { app, dir } = world(t);
  addAgent(app, "scribe");
  const archived = archiveAgent(app, "scribe");
  assert.equal(archived.state, "archived");
  assert.equal(existsSync(join(dir, "agents", "scribe")), false);
  assert.ok(existsSync(join(dir, "archive", "scribe", "role.md")));
  assert.deepEqual(listAgents(app).map((a) => a.slug), []);
  assert.deepEqual(listAgents(app, true).map((a) => a.slug), ["scribe"]);
  assert.throws(() => addAgent(app, "scribe"), /already taken/);
  assert.throws(() => archiveAgent(app, "scribe"), /archived/);
});

test("changing a role or lessons clears sessions and a turn that began earlier cannot restore one", (t) => {
  const { app, clock } = world(t);
  addAgent(app, "scribe");
  addRunner(app, { name: "main" });
  const chat = direct(app, "scribe");
  enqueue(app, { agent: "scribe", conversationId: chat.id, trigger: "message" });
  const early = claim(app, "main");
  assert.ok(early);
  clock.advance(1000);
  setLessons(app, "scribe", "Keep it short.");
  assert.equal(readLessons(app, "scribe"), "Keep it short.");
  assert.equal(saveSession(app, early, "old-session", "main"), false);
  assert.equal(one<{ session_id: string | null }>(app.db, "SELECT session_id FROM members WHERE agent = 'scribe'")?.session_id, null);
});

test("a session saved after a role change sticks, and a later change clears it", (t) => {
  const { app, clock } = world(t);
  addAgent(app, "scribe");
  addRunner(app, { name: "main" });
  const chat = direct(app, "scribe");
  setRole(app, "scribe", role("Scribe", { body: "New role." }));
  clock.advance(1000);
  enqueue(app, { agent: "scribe", conversationId: chat.id, trigger: "message" });
  const run = claim(app, "main");
  assert.ok(run);
  assert.equal(saveSession(app, run, "s1", "main"), true);
  assert.equal(one<{ session_id: string | null }>(app.db, "SELECT session_id FROM members")?.session_id, "s1");
  clock.advance(1000);
  setRole(app, "scribe", role("Scribe", { body: "Newer role." }));
  assert.equal(one<{ session_id: string | null }>(app.db, "SELECT session_id FROM members")?.session_id, null);
});
