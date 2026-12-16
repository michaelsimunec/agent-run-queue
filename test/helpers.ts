import type { TestContext } from "node:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createAgent } from "../src/agents.ts";
import type { AgentSettings, RoleFile } from "../src/agents.ts";
import { openApp } from "../src/app.ts";
import type { App } from "../src/app.ts";
import { manualClock } from "../src/clock.ts";
import type { ManualClock } from "../src/clock.ts";
import type { Config } from "../src/config.ts";
import { createConversation } from "../src/conversations.ts";
import type { Conversation } from "../src/types.ts";
import { registerRunner } from "../src/runners.ts";
import type { RunnerInput } from "../src/runners.ts";

export const T0 = Date.UTC(2026, 11, 1, 9, 0, 0);

export interface World {
  app: App;
  clock: ManualClock;
  dir: string;
}

/** A fresh app in a temp folder with a manual clock; closed and removed after the test. */
export function world(t: TestContext, config: Partial<Config> = {}): World {
  const dir = mkdtempSync(join(tmpdir(), "runq-"));
  const clock = manualClock(T0);
  const app = openApp({ home: dir, clock, config });
  t.after(() => {
    app.close();
    rmSync(dir, { recursive: true, force: true });
  });
  return { app, clock, dir };
}

export function role(name: string, over: Partial<RoleFile> = {}): RoleFile {
  return { name, description: `${name} agent`, tools: [], model: "medium", body: `You are ${name}.`, ...over };
}

export function addAgent(app: App, slug: string, name = slug, settings: AgentSettings = {}, over: Partial<RoleFile> = {}): void {
  createAgent(app, slug, role(name, over), settings);
}

export function addRunner(app: App, input: RunnerInput): void {
  registerRunner(app, input);
}

/** The three invented agents in one group, writer as lead. */
export function trio(app: App, config: { hopCap?: number } = {}): Conversation {
  addAgent(app, "researcher", "Ines Calder");
  addAgent(app, "writer", "Wes Harlan");
  addAgent(app, "reviewer", "Rue Okafor");
  return createConversation(app, { kind: "group", title: "Launch post", members: ["researcher", "writer", "reviewer"], lead: "writer", hopCap: config.hopCap });
}

export function direct(app: App, slug: string): Conversation {
  return createConversation(app, { kind: "direct", title: slug, members: [slug] });
}
