import { DatabaseSync } from "node:sqlite";

export type Param = string | number | null;

const SCHEMA = `
CREATE TABLE IF NOT EXISTS agents (
  slug TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  state TEXT NOT NULL DEFAULT 'active',
  settings TEXT NOT NULL DEFAULT '{}',
  dir TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  sessions_cleared_at INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS conversations (
  id INTEGER PRIMARY KEY,
  kind TEXT NOT NULL,
  title TEXT NOT NULL,
  lead TEXT,
  hop_cap INTEGER,
  daily_budget INTEGER,
  hops INTEGER NOT NULL DEFAULT 0,
  waiting TEXT NOT NULL DEFAULT '[]',
  paused TEXT,
  paused_until INTEGER,
  created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS members (
  conversation_id INTEGER NOT NULL,
  agent TEXT NOT NULL,
  joined_at INTEGER NOT NULL,
  left_at INTEGER,
  session_id TEXT,
  session_runner TEXT,
  session_at INTEGER,
  PRIMARY KEY (conversation_id, agent)
);
CREATE TABLE IF NOT EXISTS messages (
  id INTEGER PRIMARY KEY,
  conversation_id INTEGER NOT NULL,
  author_kind TEXT NOT NULL,
  author TEXT NOT NULL,
  text TEXT NOT NULL,
  client_id TEXT,
  created_at INTEGER NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS messages_client ON messages (conversation_id, client_id) WHERE client_id IS NOT NULL;
CREATE TABLE IF NOT EXISTS runs (
  id INTEGER PRIMARY KEY,
  agent TEXT NOT NULL,
  conversation_id INTEGER NOT NULL,
  trigger TEXT NOT NULL,
  state TEXT NOT NULL DEFAULT 'queued',
  capabilities TEXT NOT NULL DEFAULT '[]',
  pinned_runner TEXT,
  preferred_runner TEXT,
  write_flag INTEGER NOT NULL DEFAULT 0,
  model TEXT NOT NULL,
  runner TEXT,
  attempts INTEGER NOT NULL DEFAULT 0,
  max_attempts INTEGER NOT NULL,
  run_after INTEGER NOT NULL,
  lease_expires INTEGER,
  heartbeat INTEGER,
  result TEXT,
  error TEXT,
  unattended INTEGER NOT NULL DEFAULT 0,
  routine_id INTEGER,
  message_id INTEGER,
  created_at INTEGER NOT NULL,
  started_at INTEGER,
  finished_at INTEGER
);
CREATE INDEX IF NOT EXISTS runs_state ON runs (state, run_after);
CREATE INDEX IF NOT EXISTS runs_conversation ON runs (conversation_id, state);
CREATE TABLE IF NOT EXISTS runners (
  name TEXT PRIMARY KEY,
  rank INTEGER NOT NULL,
  capabilities TEXT NOT NULL DEFAULT '[]',
  slots INTEGER NOT NULL DEFAULT 1,
  enabled INTEGER NOT NULL DEFAULT 1,
  last_seen INTEGER,
  down INTEGER NOT NULL DEFAULT 0,
  notes TEXT NOT NULL DEFAULT ''
);
CREATE TABLE IF NOT EXISTS run_events (
  id INTEGER PRIMARY KEY,
  run_id INTEGER NOT NULL,
  seq INTEGER NOT NULL,
  kind TEXT NOT NULL,
  data TEXT NOT NULL,
  UNIQUE (run_id, seq)
);
CREATE TABLE IF NOT EXISTS usage (
  id INTEGER PRIMARY KEY,
  run_id INTEGER NOT NULL,
  conversation_id INTEGER NOT NULL,
  tokens INTEGER NOT NULL,
  at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS grants (
  id INTEGER PRIMARY KEY,
  agent TEXT NOT NULL,
  kind TEXT NOT NULL,
  name TEXT NOT NULL,
  granted_at INTEGER NOT NULL,
  revoked_at INTEGER
);
CREATE UNIQUE INDEX IF NOT EXISTS grants_live ON grants (agent, name) WHERE revoked_at IS NULL;
CREATE TABLE IF NOT EXISTS access_requests (
  id INTEGER PRIMARY KEY,
  agent TEXT NOT NULL,
  tool TEXT NOT NULL,
  reason TEXT NOT NULL,
  state TEXT NOT NULL DEFAULT 'pending',
  created_at INTEGER NOT NULL,
  decided_at INTEGER
);
CREATE TABLE IF NOT EXISTS approvals (
  id INTEGER PRIMARY KEY,
  agent TEXT NOT NULL,
  tool TEXT NOT NULL,
  args TEXT NOT NULL,
  state TEXT NOT NULL DEFAULT 'pending',
  result TEXT,
  created_at INTEGER NOT NULL,
  decided_at INTEGER
);
CREATE TABLE IF NOT EXISTS auto_allow (
  agent TEXT NOT NULL,
  tool TEXT NOT NULL,
  PRIMARY KEY (agent, tool)
);
CREATE TABLE IF NOT EXISTS routines (
  id INTEGER PRIMARY KEY,
  agent TEXT NOT NULL,
  name TEXT NOT NULL,
  schedule TEXT NOT NULL,
  cron TEXT NOT NULL,
  prompt TEXT NOT NULL,
  enabled INTEGER NOT NULL DEFAULT 1,
  cursor INTEGER NOT NULL,
  last_run_at INTEGER,
  last_outcome TEXT,
  last_run_id INTEGER,
  UNIQUE (agent, name)
);
CREATE TABLE IF NOT EXISTS outbox (
  id INTEGER PRIMARY KEY,
  agent TEXT NOT NULL,
  recipient TEXT NOT NULL,
  subject TEXT NOT NULL,
  body TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
`;

export function openDb(path: string): DatabaseSync {
  const db = new DatabaseSync(path);
  db.exec("PRAGMA busy_timeout = 5000");
  if (path !== ":memory:") db.exec("PRAGMA journal_mode = WAL");
  db.exec(SCHEMA);
  return db;
}

/** Runs fn in one write transaction; joins the caller's transaction if one is open. */
export function tx<T>(db: DatabaseSync, fn: () => T): T {
  if (db.isTransaction) return fn();
  db.exec("BEGIN IMMEDIATE");
  try {
    const out = fn();
    db.exec("COMMIT");
    return out;
  } catch (err) {
    db.exec("ROLLBACK");
    throw err;
  }
}

export function one<T>(db: DatabaseSync, sql: string, ...p: Param[]): T | undefined {
  return db.prepare(sql).get(...p) as unknown as T | undefined;
}

export function all<T>(db: DatabaseSync, sql: string, ...p: Param[]): T[] {
  return db.prepare(sql).all(...p) as unknown as T[];
}

/** Returns the number of rows changed. */
export function exec(db: DatabaseSync, sql: string, ...p: Param[]): number {
  return Number(db.prepare(sql).run(...p).changes);
}

/** Returns the id of the inserted row. */
export function insert(db: DatabaseSync, sql: string, ...p: Param[]): number {
  return Number(db.prepare(sql).run(...p).lastInsertRowid);
}
