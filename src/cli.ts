import { mkdirSync } from "node:fs";
import { openApp } from "./app.ts";
import type { App } from "./app.ts";
import { archiveAgent, createAgent, listAgents } from "./agents.ts";
import { decideCard, listCards } from "./approvals.ts";
import { createConversation, directChatFor, getConversation, listMessages } from "./conversations.ts";
import { grant, listGrants, revoke } from "./grants.ts";
import { MODEL_LABELS } from "./types.ts";
import type { ModelLabel } from "./types.ts";
import { standInModel } from "./model.ts";
import { queueCounts } from "./queue.ts";
import { continueGroup, sendHumanMessage, sweepAll } from "./router.ts";
import { listRunners, registerRunner } from "./runners.ts";
import { addRoutine, listRoutines, tick } from "./schedule.ts";
import { drain } from "./worker.ts";

const USAGE = `usage: node src/cli.ts [--home DIR] <command>

  init
  agent add SLUG --name NAME [--description TEXT] [--model small|medium|large] [--tools a.b,c.d] [--role TEXT]
  agent list | agent archive SLUG
  chat send AGENT TEXT
  group create TITLE AGENT AGENT... [--lead SLUG] [--hops N]
  group send ID TEXT | group continue ID
  queue status
  runner start NAME [--rank N] [--caps a,b] [--once]
  sweep
  grant add AGENT TOOL | grant revoke AGENT TOOL
  approval list | approval approve ID [--always] | approval deny ID
  routine add AGENT NAME --daily HH:MM | --weekdays HH:MM | --weekly DAY HH:MM | --every N --from H --to H --prompt TEXT
  routine list | routine tick`;

interface Parsed {
  words: string[];
  flags: Map<string, string>;
}

const BOOLEAN_FLAGS = new Set(["once", "always"]);

function parseArgs(argv: string[]): Parsed {
  const words: string[] = [];
  const flags = new Map<string, string>();
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i] as string;
    if (!arg.startsWith("--")) {
      words.push(arg);
      continue;
    }
    const key = arg.slice(2);
    if (BOOLEAN_FLAGS.has(key)) flags.set(key, "true");
    else {
      const value = argv[++i];
      if (value === undefined) throw new Error(`--${key} needs a value`);
      flags.set(key, value);
    }
  }
  return { words, flags };
}

function need(words: string[], index: number, what: string): string {
  const word = words[index];
  if (word === undefined) throw new Error(`missing ${what}`);
  return word;
}

function num(value: string, what: string): number {
  const n = Number(value);
  if (!Number.isInteger(n)) throw new Error(`${what} must be a whole number`);
  return n;
}

function lines(...rows: string[]): string {
  return rows.join("\n");
}

async function run(app: App, parsed: Parsed): Promise<string> {
  const { words, flags } = parsed;
  const [cmd, sub] = words;
  switch (cmd) {
    case "init":
      return `initialised ${app.home}`;
    case "agent":
      if (sub === "add") {
        const slug = need(words, 2, "slug");
        const model = (flags.get("model") ?? "medium") as ModelLabel;
        if (!MODEL_LABELS.includes(model)) throw new Error(`model must be one of ${MODEL_LABELS.join(", ")}`);
        const tools = (flags.get("tools") ?? "").split(",").map((t) => t.trim()).filter(Boolean);
        createAgent(app, slug, {
          name: flags.get("name") ?? slug, description: flags.get("description") ?? "", tools, model,
          body: flags.get("role") ?? "You are a helpful assistant.",
        });
        return `added agent ${slug}`;
      }
      if (sub === "list") return lines(...listAgents(app).map((a) => `${a.slug}  ${a.name}`)) || "no agents";
      if (sub === "archive") return `archived ${archiveAgent(app, need(words, 2, "slug")).slug}`;
      break;
    case "chat":
      if (sub === "send") {
        const chat = directChatFor(app, need(words, 2, "agent"));
        const sent = sendHumanMessage(app, chat.id, need(words, 3, "text"));
        return `message ${sent.message.id} in chat ${chat.id}; queued turns: ${sent.runs.map((r) => r.id).join(", ") || "none"}`;
      }
      break;
    case "group":
      if (sub === "create") {
        const conv = createConversation(app, {
          kind: "group", title: need(words, 2, "title"), members: words.slice(3), lead: flags.get("lead"),
          hopCap: flags.has("hops") ? num(flags.get("hops") as string, "--hops") : undefined,
        });
        return `created group ${conv.id}`;
      }
      if (sub === "send") {
        const sent = sendHumanMessage(app, num(need(words, 2, "id"), "id"), need(words, 3, "text"));
        return `message ${sent.message.id}; queued turns: ${sent.runs.map((r) => `${r.id} (${r.agent})`).join(", ") || "none"}`;
      }
      if (sub === "continue") {
        const id = num(need(words, 2, "id"), "id");
        const runs = continueGroup(app, id);
        return `continued; queued turns: ${runs.map((r) => `${r.id} (${r.agent})`).join(", ") || "none"}`;
      }
      if (sub === "show") {
        const id = num(need(words, 2, "id"), "id");
        const conv = getConversation(app, id);
        if (!conv) throw new Error(`unknown conversation: ${id}`);
        return lines(`${conv.title}${conv.paused ? ` (paused: ${conv.paused})` : ""}`, ...listMessages(app, id).map((m) => `${m.author}: ${m.text}`));
      }
      break;
    case "queue":
      if (sub === "status") {
        const c = queueCounts(app);
        return lines(
          `queued ${c.queued}, leased ${c.leased}, done ${c.done}, failed ${c.failed}, cancelled ${c.cancelled}`,
          ...listRunners(app).map((r) => `runner ${r.name} rank ${r.rank}${r.enabled ? "" : " disabled"}${r.down ? " down" : ""}`),
        );
      }
      break;
    case "runner":
      if (sub === "start") {
        const name = need(words, 2, "name");
        registerRunner(app, { name, rank: flags.has("rank") ? num(flags.get("rank") as string, "--rank") : undefined, capabilities: (flags.get("caps") ?? "").split(",").filter(Boolean) });
        const model = standInModel();
        if (flags.has("once")) return `${(await drain(app, name, model)).length} turns run by ${name}`;
        for (;;) {
          await drain(app, name, model);
          await new Promise((resolve) => setTimeout(resolve, 1000));
        }
      }
      break;
    case "sweep": {
      const r = sweepAll(app);
      return `requeued ${r.requeued.length}, failed ${r.failed.length}, runners down ${r.down.length}, cards expired ${r.expiredCards}`;
    }
    case "grant":
      if (sub === "add") return (grant(app, need(words, 2, "agent"), need(words, 3, "tool")), "granted");
      if (sub === "revoke") return revoke(app, need(words, 2, "agent"), need(words, 3, "tool")) ? "revoked" : "no live grant";
      if (sub === "list") return lines(...listGrants(app).map((g) => `${g.agent} ${g.name}${g.revokedAt ? " (revoked)" : ""}`)) || "no grants";
      break;
    case "approval":
      if (sub === "list") return lines(...listCards(app).map((c) => `${c.id} ${c.state} ${c.agent} ${c.tool} ${JSON.stringify(c.args)}`)) || "no cards";
      if (sub === "approve" || sub === "deny") {
        const result = decideCard(app, num(need(words, 2, "id"), "id"), sub === "approve" ? "approved" : "denied", "human", { always: flags.has("always") });
        return result.changed ? `${result.card.state}${result.card.result ? `: ${result.card.result}` : ""}` : `nothing changed (${result.card.state})`;
      }
      break;
    case "routine":
      if (sub === "add") {
        const shape = shapeFromFlags(words, flags);
        const routine = addRoutine(app, need(words, 2, "agent"), need(words, 3, "name"), shape, flags.get("prompt") ?? "");
        return `added routine ${routine.id}: ${routine.description} (${routine.cron})`;
      }
      if (sub === "list") return lines(...listRoutines(app).map((r) => `${r.id} ${r.agent} ${r.name}: ${r.description} (${r.cron})`)) || "no routines";
      if (sub === "tick") {
        const out = tick(app);
        return lines(...out.map((o) => `${o.routine}: ${o.outcome}${o.reason ? ` (${o.reason})` : ""}`)) || "nothing due";
      }
      break;
  }
  throw new Error(USAGE);
}

function shapeFromFlags(words: string[], flags: Map<string, string>): unknown {
  if (flags.has("daily")) return { kind: "daily", at: flags.get("daily") };
  if (flags.has("weekdays")) return { kind: "weekdays", at: flags.get("weekdays") };
  if (flags.has("weekly")) return { kind: "weekly", day: flags.get("weekly"), at: need(words, 4, "time (HH:MM)") };
  if (flags.has("every")) {
    return { kind: "every", hours: num(flags.get("every") as string, "--every"), from: num(flags.get("from") ?? "0", "--from"), to: num(flags.get("to") ?? "23", "--to") };
  }
  throw new Error("give one of --daily, --weekdays, --weekly, --every");
}

/** Runs one command and returns what it prints. Pass an app to reuse one (tests do). */
export async function main(argv: string[], existing?: App): Promise<string> {
  const parsed = parseArgs(argv);
  const home = parsed.flags.get("home") ?? process.env["RUNQ_HOME"] ?? "data";
  parsed.flags.delete("home");
  if (!existing) mkdirSync(home, { recursive: true });
  const app = existing ?? openApp({ home });
  try {
    return await run(app, parsed);
  } finally {
    if (!existing) app.close();
  }
}

if (import.meta.main) {
  main(process.argv.slice(2)).then(
    (out) => console.log(out),
    (err: unknown) => {
      console.error(err instanceof Error ? err.message : String(err));
      process.exitCode = 1;
    },
  );
}
