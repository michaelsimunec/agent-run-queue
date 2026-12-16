import type { App } from "./app.ts";
import { activeMembers, requireConversation, setHops, setPause, setWaiting } from "./conversations.ts";
import type { Member } from "./conversations.ts";
import { all, one, tx } from "./db.ts";
import { activeRun, enqueue } from "./queue.ts";
import type { Run } from "./types.ts";

const WORD = /[\p{L}\p{N}_]/u;

function aliasesFor(member: Member, members: Member[]): string[] {
  const name = member.name.trim().toLowerCase();
  const out = new Set<string>([member.slug, name, name.replace(/\s+/g, "")]);
  const first = name.split(/\s+/)[0] ?? "";
  const sharing = members.filter((m) => (m.name.trim().toLowerCase().split(/\s+/)[0] ?? "") === first).length;
  if (first && sharing === 1) out.add(first);
  return [...out].filter(Boolean);
}

/**
 * Finds the agents a message names with @ plus an alias: slug, full name, name without spaces,
 * or first word when unique. Case-insensitive, the longest alias wins, a name inside a longer
 * word or an email address does not count. Each agent once, in order of mention.
 */
export function parseMentions(text: string, members: Member[], self?: string): string[] {
  const table: Array<{ alias: string; slug: string }> = [];
  for (const m of members) for (const alias of aliasesFor(m, members)) table.push({ alias, slug: m.slug });
  table.sort((a, b) => b.alias.length - a.alias.length);
  const lower = text.toLowerCase();
  const found: string[] = [];
  for (let i = 0; i < lower.length; i++) {
    if (lower[i] !== "@") continue;
    const before = lower[i - 1];
    if (before !== undefined && WORD.test(before)) continue;
    const rest = lower.slice(i + 1);
    const hit = table.find(({ alias }) => {
      if (!rest.startsWith(alias)) return false;
      const next = rest[alias.length];
      if (next === undefined) return true;
      if (WORD.test(next)) return false;
      const after = rest[alias.length + 1];
      return !(next === "-" && after !== undefined && WORD.test(after));
    });
    if (hit && hit.slug !== self && !found.includes(hit.slug)) found.push(hit.slug);
  }
  return found;
}

/** Who answers a human message in a group: the agents named, else the lead, else nobody. */
export function speakersForHuman(app: App, conversationId: number, text: string): string[] {
  const conv = requireConversation(app, conversationId);
  const members = activeMembers(app, conversationId);
  const named = parseMentions(text, members);
  if (named.length > 0) return named;
  return conv.lead && members.some((m) => m.slug === conv.lead) ? [conv.lead] : [];
}

export function dayStart(app: App, at = app.clock.now()): number {
  return Math.floor(at / app.cfg.dayMs) * app.cfg.dayMs;
}

/** Tokens used by the chat's turns today, failed attempts included. */
export function tokensToday(app: App, conversationId: number): number {
  return one<{ n: number | null }>(
    app.db, "SELECT SUM(tokens) AS n FROM usage WHERE conversation_id = ? AND at >= ?", conversationId, dayStart(app),
  )?.n ?? 0;
}

export function overBudget(app: App, conversationId: number): boolean {
  const conv = requireConversation(app, conversationId);
  return tokensToday(app, conversationId) >= (conv.dailyBudget ?? app.cfg.dailyBudget);
}

function pauseForBudget(app: App, conversationId: number): void {
  setPause(app, conversationId, "budget", dayStart(app) + app.cfg.dayMs);
}

/** Clears a budget pause once the day boundary has passed. */
function refreshPause(app: App, conversationId: number): void {
  const conv = requireConversation(app, conversationId);
  if (conv.paused === "budget" && conv.pausedUntil !== null && app.clock.now() >= conv.pausedUntil) setPause(app, conversationId, null);
}

/**
 * Starts the next waiting agent if nothing is running and nothing blocks it.
 * One at a time; the hop cap and the daily budget pause the chat instead of letting it loop.
 */
export function advance(app: App, conversationId: number, trigger: "group" | "continue" = "group"): Run[] {
  return tx(app.db, () => {
    refreshPause(app, conversationId);
    const conv = requireConversation(app, conversationId);
    if (conv.paused || activeRun(app, conversationId)) return [];
    const members = activeMembers(app, conversationId).map((m) => m.slug);
    const waiting = conv.waiting.filter((slug) => members.includes(slug));
    if (waiting.length !== conv.waiting.length) setWaiting(app, conversationId, waiting);
    if (waiting.length === 0) return [];
    if (overBudget(app, conversationId)) {
      pauseForBudget(app, conversationId);
      return [];
    }
    if (conv.hops >= (conv.hopCap ?? app.cfg.hopCap)) {
      setPause(app, conversationId, "hops");
      return [];
    }
    const [next, ...rest] = waiting as [string, ...string[]];
    setWaiting(app, conversationId, rest);
    setHops(app, conversationId, conv.hops + 1);
    return [enqueue(app, { agent: next, conversationId, trigger })];
  });
}

/** After a human message: the new speakers wait their turn and the hop count starts over. */
export function startExchange(app: App, conversationId: number, speakers: string[]): Run[] {
  return tx(app.db, () => {
    const conv = requireConversation(app, conversationId);
    setHops(app, conversationId, 0);
    setWaiting(app, conversationId, speakers);
    if (conv.paused === "hops" || conv.paused === "failed") setPause(app, conversationId, null);
    return advance(app, conversationId);
  });
}

/** After an agent reply: agents it names join the waiting list; a reply naming nobody adds nothing. */
export function afterAgentReply(app: App, conversationId: number, agent: string, reply: string): Run[] {
  return tx(app.db, () => {
    const conv = requireConversation(app, conversationId);
    const named = parseMentions(reply, activeMembers(app, conversationId), agent);
    const waiting = [...conv.waiting];
    for (const slug of named) if (!waiting.includes(slug)) waiting.push(slug);
    setWaiting(app, conversationId, waiting);
    return advance(app, conversationId);
  });
}

/** The Continue action: lifts a hop or failure pause, resets the count and runs the next waiting agent. */
export function continueChat(app: App, conversationId: number): Run[] {
  return tx(app.db, () => {
    const conv = requireConversation(app, conversationId);
    if (conv.paused !== "hops" && conv.paused !== "failed") return [];
    setPause(app, conversationId, null);
    setHops(app, conversationId, 0);
    return advance(app, conversationId, "continue");
  });
}

/** Drops agents still waiting to speak. */
export function clearWaiting(app: App, conversationId: number): void {
  setWaiting(app, conversationId, []);
}

/** Budget pauses whose day has ended are lifted and the chat moves on. */
export function resumeBudgetPauses(app: App): Run[] {
  const ids = all<{ id: number }>(app.db, "SELECT id FROM conversations WHERE paused = 'budget'").map((r) => r.id);
  return ids.flatMap((id) => advance(app, id));
}
