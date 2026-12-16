import type { App } from "./app.ts";
import { requireAgent } from "./agents.ts";
import { all, exec, insert, one, tx } from "./db.ts";

/** System-control and roster tools can never be granted to an agent. */
const UNGRANTABLE_PREFIXES = ["system.", "roster."];
const TOOL = /^[a-z0-9_]+(\.[a-z0-9_]+)*$/;

export type Decider = "human" | "agent";

export interface Grant {
  id: number;
  agent: string;
  kind: string;
  name: string;
  grantedAt: number;
  revokedAt: number | null;
}

interface GrantRow {
  id: number;
  agent: string;
  kind: string;
  name: string;
  granted_at: number;
  revoked_at: number | null;
}

function toGrant(r: GrantRow): Grant {
  return { id: r.id, agent: r.agent, kind: r.kind, name: r.name, grantedAt: r.granted_at, revokedAt: r.revoked_at };
}

export function isGrantable(tool: string): boolean {
  return TOOL.test(tool) && !UNGRANTABLE_PREFIXES.some((p) => tool.startsWith(p));
}

export function grant(app: App, agent: string, tool: string): Grant {
  requireAgent(app, agent);
  if (!isGrantable(tool)) throw new Error(`tool cannot be granted: ${tool}`);
  if (hasGrant(app, agent, tool)) throw new Error(`${agent} already holds a grant for ${tool}`);
  const id = insert(app.db, "INSERT INTO grants (agent, kind, name, granted_at) VALUES (?, 'tool', ?, ?)", agent, tool, app.clock.now());
  return toGrant(one<GrantRow>(app.db, "SELECT * FROM grants WHERE id = ?", id) as GrantRow);
}

/** Revoking keeps the row, dated. Returns false when there was no live grant. */
export function revoke(app: App, agent: string, tool: string): boolean {
  return exec(app.db, "UPDATE grants SET revoked_at = ? WHERE agent = ? AND name = ? AND revoked_at IS NULL", app.clock.now(), agent, tool) === 1;
}

/** Checked again on every call: only a live grant for this exact agent and tool counts. */
export function hasGrant(app: App, agent: string, tool: string): boolean {
  return one(app.db, "SELECT 1 AS x FROM grants WHERE agent = ? AND name = ? AND revoked_at IS NULL", agent, tool) !== undefined;
}

export function listGrants(app: App, agent?: string): Grant[] {
  const rows = agent === undefined
    ? all<GrantRow>(app.db, "SELECT * FROM grants ORDER BY id")
    : all<GrantRow>(app.db, "SELECT * FROM grants WHERE agent = ? ORDER BY id", agent);
  return rows.map(toGrant);
}

export interface AccessRequest {
  id: number;
  agent: string;
  tool: string;
  reason: string;
  state: "pending" | "accepted" | "declined";
}

/** An agent may ask for a tool; only a human accepts or declines. */
export function fileAccessRequest(app: App, agent: string, tool: string, reason: string): AccessRequest {
  requireAgent(app, agent);
  if (!isGrantable(tool)) throw new Error(`tool cannot be granted: ${tool}`);
  const id = insert(
    app.db, "INSERT INTO access_requests (agent, tool, reason, created_at) VALUES (?, ?, ?, ?)", agent, tool, reason.slice(0, 500), app.clock.now(),
  );
  return getRequest(app, id) as AccessRequest;
}

export function getRequest(app: App, id: number): AccessRequest | undefined {
  return one<AccessRequest>(app.db, "SELECT id, agent, tool, reason, state FROM access_requests WHERE id = ?", id);
}

/** Decided once; accepting creates the grant. Returns false if it was already decided. */
export function decideRequest(app: App, id: number, decision: "accepted" | "declined", by: Decider): boolean {
  if (by !== "human") throw new Error("only a human can decide an access request");
  return tx(app.db, () => {
    const changed = exec(app.db, "UPDATE access_requests SET state = ?, decided_at = ? WHERE id = ? AND state = 'pending'", decision, app.clock.now(), id);
    if (!changed) return false;
    const req = getRequest(app, id) as AccessRequest;
    if (decision === "accepted" && !hasGrant(app, req.agent, req.tool)) grant(app, req.agent, req.tool);
    return true;
  });
}
