import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { App } from "./app.ts";
import { all, exec, insert, one } from "./db.ts";
import { MODEL_LABELS } from "./types.ts";
import type { ModelLabel } from "./types.ts";

const SLUG = /^[a-z0-9]+(-[a-z0-9]+)*$/;
const TOOL = /^[a-z0-9_]+(\.[a-z0-9_]+)*$/;
const KEYS = ["name", "description", "tools", "model"];

export interface RoleFile {
  name: string;
  description: string;
  tools: string[];
  model: ModelLabel;
  body: string;
}

export interface AgentSettings {
  /** Capabilities every turn of this agent needs from a runner. */
  capabilities?: string[];
  /** Turns of this agent write, so two of them never run at once. */
  write?: boolean;
  pinnedRunner?: string | null;
  preferredRunner?: string | null;
}

export interface Agent {
  slug: string;
  name: string;
  state: "active" | "archived";
  settings: AgentSettings;
  dir: string;
  createdAt: number;
  sessionsClearedAt: number;
}

interface AgentRow {
  slug: string;
  name: string;
  state: "active" | "archived";
  settings: string;
  dir: string;
  created_at: number;
  sessions_cleared_at: number;
}

export function validateSlug(slug: string): void {
  if (slug.length > 40 || !SLUG.test(slug)) throw new Error(`bad agent slug: ${JSON.stringify(slug)}`);
}

export function validateRole(role: RoleFile): void {
  if (!role.name.trim() || /[\r\n]/.test(role.name)) throw new Error("role name is required and must be one line");
  if (/[\r\n]/.test(role.description)) throw new Error("role description must be one line");
  if (!(MODEL_LABELS as readonly string[]).includes(role.model)) throw new Error(`bad model label: ${role.model}`);
  const seen = new Set<string>();
  for (const tool of role.tools) {
    if (!TOOL.test(tool)) throw new Error(`bad tool name: ${JSON.stringify(tool)}`);
    if (seen.has(tool)) throw new Error(`duplicate tool: ${tool}`);
    seen.add(tool);
  }
}

export function formatRole(role: RoleFile): string {
  validateRole(role);
  const head = [
    "---",
    `name: ${role.name}`,
    `description: ${role.description}`,
    `tools: ${role.tools.join(", ")}`,
    `model: ${role.model}`,
    "---",
  ];
  return `${head.join("\n")}\n${role.body}`;
}

/** Parses a role file: simple front matter between two --- lines, then the role text. */
export function parseRole(text: string): RoleFile {
  const lines = text.replace(/\r\n/g, "\n").split("\n");
  if (lines[0] !== "---") throw new Error("role file must start with front matter");
  const end = lines.indexOf("---", 1);
  if (end < 0) throw new Error("front matter is not closed");
  const values = new Map<string, string>();
  for (const line of lines.slice(1, end)) {
    if (!line.trim()) continue;
    const cut = line.indexOf(":");
    if (cut < 0) throw new Error(`bad front matter line: ${line}`);
    const key = line.slice(0, cut).trim();
    if (!KEYS.includes(key)) throw new Error(`unknown front matter key: ${key}`);
    if (values.has(key)) throw new Error(`repeated front matter key: ${key}`);
    values.set(key, line.slice(cut + 1).trim());
  }
  const rawTools = (values.get("tools") ?? "").replace(/^\[|\]$/g, "");
  const role: RoleFile = {
    name: values.get("name") ?? "",
    description: values.get("description") ?? "",
    tools: rawTools.split(",").map((t) => t.trim()).filter(Boolean),
    model: (values.get("model") ?? "medium") as ModelLabel,
    body: lines.slice(end + 1).join("\n"),
  };
  validateRole(role);
  return role;
}

function toAgent(row: AgentRow): Agent {
  return {
    slug: row.slug,
    name: row.name,
    state: row.state,
    settings: JSON.parse(row.settings) as AgentSettings,
    dir: row.dir,
    createdAt: row.created_at,
    sessionsClearedAt: row.sessions_cleared_at,
  };
}

export function getAgent(app: App, slug: string): Agent | undefined {
  const row = one<AgentRow>(app.db, "SELECT * FROM agents WHERE slug = ?", slug);
  return row ? toAgent(row) : undefined;
}

export function requireAgent(app: App, slug: string): Agent {
  const agent = getAgent(app, slug);
  if (!agent) throw new Error(`unknown agent: ${slug}`);
  return agent;
}

export function requireActiveAgent(app: App, slug: string): Agent {
  const agent = requireAgent(app, slug);
  if (agent.state !== "active") throw new Error(`agent is archived: ${slug}`);
  return agent;
}

export function listAgents(app: App, includeArchived = false): Agent[] {
  const sql = includeArchived ? "SELECT * FROM agents ORDER BY slug" : "SELECT * FROM agents WHERE state = 'active' ORDER BY slug";
  return all<AgentRow>(app.db, sql).map(toAgent);
}

/** Creates the folder and the row together; a failure leaves neither behind. */
export function createAgent(app: App, slug: string, role: RoleFile, settings: AgentSettings = {}): Agent {
  validateSlug(slug);
  const text = formatRole(role);
  if (one(app.db, "SELECT 1 AS x FROM agents WHERE slug = ?", slug)) throw new Error(`slug already taken: ${slug}`);
  const dir = join(app.home, "agents", slug);
  if (existsSync(dir)) throw new Error(`folder already exists: ${slug}`);
  try {
    mkdirSync(join(dir, "workspace"), { recursive: true });
    writeFileSync(join(dir, "role.md"), text);
    writeFileSync(join(dir, "lessons.md"), "");
    insert(
      app.db,
      "INSERT INTO agents (slug, name, state, settings, dir, created_at) VALUES (?, ?, 'active', ?, ?, ?)",
      slug, role.name, JSON.stringify(settings), dir, app.clock.now(),
    );
  } catch (err) {
    rmSync(dir, { recursive: true, force: true });
    throw err;
  }
  return requireAgent(app, slug);
}

export function readRole(app: App, slug: string): RoleFile {
  return parseRole(readFileSync(join(requireAgent(app, slug).dir, "role.md"), "utf8"));
}

export function readLessons(app: App, slug: string): string {
  return readFileSync(join(requireAgent(app, slug).dir, "lessons.md"), "utf8");
}

export function setRole(app: App, slug: string, role: RoleFile): void {
  const agent = requireActiveAgent(app, slug);
  writeFileSync(join(agent.dir, "role.md"), formatRole(role));
  exec(app.db, "UPDATE agents SET name = ? WHERE slug = ?", role.name, slug);
  clearSessions(app, slug);
}

export function setLessons(app: App, slug: string, text: string): void {
  writeFileSync(join(requireActiveAgent(app, slug).dir, "lessons.md"), text);
  clearSessions(app, slug);
}

/** Drops every saved session so the next turn starts fresh, and records when. */
export function clearSessions(app: App, slug: string): void {
  exec(app.db, "UPDATE agents SET sessions_cleared_at = ? WHERE slug = ?", app.clock.now(), slug);
  exec(app.db, "UPDATE members SET session_id = NULL, session_runner = NULL, session_at = NULL WHERE agent = ?", slug);
}

export function workspaceRoot(app: App, slug: string): string {
  return join(requireAgent(app, slug).dir, "workspace");
}

/** Moves the folder aside and marks the row. Nothing is deleted and the slug stays taken. */
export function archiveAgent(app: App, slug: string): Agent {
  const agent = requireActiveAgent(app, slug);
  let target = join(app.home, "archive", slug);
  for (let n = 2; existsSync(target); n++) target = join(app.home, "archive", `${slug}-${n}`);
  renameSync(agent.dir, target);
  exec(app.db, "UPDATE agents SET state = 'archived', dir = ? WHERE slug = ?", target, slug);
  exec(app.db, "UPDATE members SET left_at = ? WHERE agent = ? AND left_at IS NULL", app.clock.now(), slug);
  return requireAgent(app, slug);
}
