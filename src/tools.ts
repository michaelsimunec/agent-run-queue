import type { App } from "./app.ts";
import { workspaceRoot } from "./agents.ts";
import { insert } from "./db.ts";
import { listFiles, getFile, putFile } from "./workspace.ts";

export type ToolArgs = Record<string, unknown>;

export interface ToolDef {
  name: string;
  /** An outward tool leaves the system, so a human approves each call. */
  outward: boolean;
  run(app: App, agent: string, args: ToolArgs): string;
}

function text(args: ToolArgs, key: string): string {
  const value = args[key];
  if (typeof value !== "string") throw new Error(`argument ${key} must be a string`);
  return value;
}

const registry = new Map<string, ToolDef>();

export function registerTool(tool: ToolDef): void {
  registry.set(tool.name, tool);
}

export function getTool(name: string): ToolDef | undefined {
  return registry.get(name);
}

registerTool({
  name: "workspace.read",
  outward: false,
  run: (app, agent, args) => getFile(workspaceRoot(app, agent), text(args, "path"), app.cfg.workspace).text,
});

registerTool({
  name: "workspace.write",
  outward: false,
  run(app, agent, args) {
    putFile(workspaceRoot(app, agent), text(args, "path"), text(args, "content"), app.cfg.workspace);
    return `wrote ${text(args, "path")}`;
  },
});

registerTool({
  name: "workspace.list",
  outward: false,
  run: (app, agent) => listFiles(workspaceRoot(app, agent)).join("\n"),
});

/** A stand-in for an outward call: it records the email in an outbox table and sends nothing. */
registerTool({
  name: "email.send",
  outward: true,
  run(app, agent, args) {
    insert(
      app.db,
      "INSERT INTO outbox (agent, recipient, subject, body, created_at) VALUES (?, ?, ?, ?, ?)",
      agent, text(args, "to"), text(args, "subject"), text(args, "body"), app.clock.now(),
    );
    return `email to ${text(args, "to")} recorded in the outbox`;
  },
});
