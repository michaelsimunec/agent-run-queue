import type { App } from "./app.ts";
import { all, exec, insert, one, tx } from "./db.ts";
import { hasGrant } from "./grants.ts";
import type { Decider } from "./grants.ts";
import { getTool } from "./tools.ts";
import type { ToolArgs } from "./tools.ts";

export interface Card {
  id: number;
  agent: string;
  tool: string;
  args: ToolArgs;
  state: "pending" | "approved" | "denied" | "expired";
  result: string | null;
  createdAt: number;
}

interface CardRow {
  id: number;
  agent: string;
  tool: string;
  args: string;
  state: Card["state"];
  result: string | null;
  created_at: number;
}

function toCard(r: CardRow): Card {
  return { id: r.id, agent: r.agent, tool: r.tool, args: JSON.parse(r.args) as ToolArgs, state: r.state, result: r.result, createdAt: r.created_at };
}

export function createCard(app: App, agent: string, tool: string, args: ToolArgs): Card {
  const id = insert(app.db, "INSERT INTO approvals (agent, tool, args, created_at) VALUES (?, ?, ?, ?)", agent, tool, JSON.stringify(args), app.clock.now());
  return requireCard(app, id);
}

export function getCard(app: App, id: number): Card | undefined {
  const row = one<CardRow>(app.db, "SELECT * FROM approvals WHERE id = ?", id);
  return row ? toCard(row) : undefined;
}

function requireCard(app: App, id: number): Card {
  const card = getCard(app, id);
  if (!card) throw new Error(`unknown approval card: ${id}`);
  return card;
}

export function listCards(app: App, state?: Card["state"]): Card[] {
  const rows = state === undefined
    ? all<CardRow>(app.db, "SELECT * FROM approvals ORDER BY id")
    : all<CardRow>(app.db, "SELECT * FROM approvals WHERE state = ? ORDER BY id", state);
  return rows.map(toCard);
}

/** Pending cards older than the configured time expire. Returns how many. */
export function expireCards(app: App): number {
  return exec(app.db, "UPDATE approvals SET state = 'expired' WHERE state = 'pending' AND created_at <= ?", app.clock.now() - app.cfg.approvalTtlMs);
}

export function isAlwaysAllowed(app: App, agent: string, tool: string): boolean {
  return one(app.db, "SELECT 1 AS x FROM auto_allow WHERE agent = ? AND tool = ?", agent, tool) !== undefined;
}

export function setAlwaysAllow(app: App, agent: string, tool: string, on: boolean): void {
  if (on) exec(app.db, "INSERT OR IGNORE INTO auto_allow (agent, tool) VALUES (?, ?)", agent, tool);
  else exec(app.db, "DELETE FROM auto_allow WHERE agent = ? AND tool = ?", agent, tool);
}

/** Runs a stored call. The grant is checked again, since it may have been revoked while the card waited. */
export function runStored(app: App, agent: string, tool: string, args: ToolArgs): string {
  if (!hasGrant(app, agent, tool)) return `refused: ${agent} no longer holds a grant for ${tool}`;
  const def = getTool(tool);
  if (!def) return `refused: unknown tool ${tool}`;
  try {
    return def.run(app, agent, args);
  } catch (err) {
    return `error: ${err instanceof Error ? err.message : String(err)}`;
  }
}

export interface DecisionResult {
  /** False when the card was already decided or had expired: nothing ran. */
  changed: boolean;
  card: Card;
}

/** Only a human decides, once. An approval runs the stored call exactly once. */
export function decideCard(app: App, id: number, decision: "approved" | "denied", by: Decider, opts: { always?: boolean } = {}): DecisionResult {
  if (by !== "human") throw new Error("only a human can decide an approval card");
  return tx(app.db, () => {
    expireCards(app);
    const changed = exec(app.db, "UPDATE approvals SET state = ?, decided_at = ? WHERE id = ? AND state = 'pending'", decision, app.clock.now(), id) === 1;
    if (changed && decision === "approved") {
      const card = requireCard(app, id);
      if (opts.always) setAlwaysAllow(app, card.agent, card.tool, true);
      exec(app.db, "UPDATE approvals SET result = ? WHERE id = ?", runStored(app, card.agent, card.tool, card.args), id);
    }
    return { changed, card: requireCard(app, id) };
  });
}
