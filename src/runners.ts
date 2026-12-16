import type { App } from "./app.ts";
import { all, exec, one } from "./db.ts";
import type { Run, Runner } from "./types.ts";

interface RunnerRow {
  name: string;
  rank: number;
  capabilities: string;
  slots: number;
  enabled: number;
  last_seen: number | null;
  down: number;
  notes: string;
}

function toRunner(r: RunnerRow): Runner {
  return {
    name: r.name, rank: r.rank, capabilities: JSON.parse(r.capabilities) as string[], slots: r.slots,
    enabled: r.enabled === 1, lastSeen: r.last_seen, down: r.down === 1, notes: r.notes,
  };
}

export interface RunnerInput {
  name: string;
  rank?: number;
  capabilities?: string[];
  slots?: number;
  enabled?: boolean;
}

/** A named worker. Lower rank wins when several runners could take a turn. */
export function registerRunner(app: App, input: RunnerInput): Runner {
  if (!/^[a-z0-9]+(-[a-z0-9]+)*$/.test(input.name)) throw new Error(`bad runner name: ${input.name}`);
  const slots = input.slots ?? 1;
  if (!Number.isInteger(slots) || slots < 1) throw new Error("slots must be a positive integer");
  exec(
    app.db,
    `INSERT INTO runners (name, rank, capabilities, slots, enabled) VALUES (?, ?, ?, ?, ?)
     ON CONFLICT (name) DO UPDATE SET rank = excluded.rank, capabilities = excluded.capabilities,
       slots = excluded.slots, enabled = excluded.enabled`,
    input.name, input.rank ?? 10, JSON.stringify(input.capabilities ?? []), slots, input.enabled === false ? 0 : 1,
  );
  return requireRunner(app, input.name);
}

export function getRunner(app: App, name: string): Runner | undefined {
  const row = one<RunnerRow>(app.db, "SELECT * FROM runners WHERE name = ?", name);
  return row ? toRunner(row) : undefined;
}

export function requireRunner(app: App, name: string): Runner {
  const runner = getRunner(app, name);
  if (!runner) throw new Error(`unknown runner: ${name}`);
  return runner;
}

export function listRunners(app: App): Runner[] {
  return all<RunnerRow>(app.db, "SELECT * FROM runners ORDER BY rank, name").map(toRunner);
}

export function setEnabled(app: App, name: string, enabled: boolean): void {
  exec(app.db, "UPDATE runners SET enabled = ? WHERE name = ?", enabled ? 1 : 0, name);
}

/** Any check-in records the time and clears a down mark. */
export function checkIn(app: App, name: string): void {
  exec(app.db, "UPDATE runners SET last_seen = ?, down = 0, notes = '' WHERE name = ?", app.clock.now(), name);
}

export function leasedCount(app: App, name: string): number {
  return one<{ n: number }>(app.db, "SELECT COUNT(*) AS n FROM runs WHERE state = 'leased' AND runner = ?", name)?.n ?? 0;
}

/** A turn fits a runner when the runner has every needed capability and any pin matches. */
export function fits(run: Pick<Run, "capabilities" | "pinnedRunner">, name: string, capabilities: string[]): boolean {
  if (run.pinnedRunner !== null && run.pinnedRunner !== name) return false;
  return run.capabilities.every((c) => capabilities.includes(c));
}

/** Live means seen recently, enabled, not marked down and with a free slot. */
export function liveRunners(app: App): Runner[] {
  const since = app.clock.now() - app.cfg.liveMs;
  return listRunners(app).filter(
    (r) => r.enabled && !r.down && r.lastSeen !== null && r.lastSeen >= since && leasedCount(app, r.name) < r.slots,
  );
}

/**
 * Marks silent runners down, once each. A runner that holds a live lease is never marked down.
 * Returns the names newly marked.
 */
export function markDownRunners(app: App): string[] {
  const now = app.clock.now();
  const marked: string[] = [];
  for (const r of listRunners(app)) {
    if (r.down || r.lastSeen === null || now - r.lastSeen < app.cfg.downAfterMs) continue;
    const holding = one<{ n: number }>(
      app.db,
      "SELECT COUNT(*) AS n FROM runs WHERE state = 'leased' AND runner = ? AND lease_expires > ?",
      r.name, now,
    )?.n ?? 0;
    if (holding > 0) continue;
    exec(app.db, "UPDATE runners SET down = 1, notes = ? WHERE name = ?", `silent since ${new Date(r.lastSeen).toISOString()}`, r.name);
    marked.push(r.name);
  }
  return marked;
}
