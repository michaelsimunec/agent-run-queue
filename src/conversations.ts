import type { App } from "./app.ts";
import { requireActiveAgent } from "./agents.ts";
import { all, exec, insert, one, tx } from "./db.ts";
import type { Conversation, Message } from "./types.ts";

interface ConversationRow {
  id: number;
  kind: "direct" | "group";
  title: string;
  lead: string | null;
  hop_cap: number | null;
  daily_budget: number | null;
  hops: number;
  waiting: string;
  paused: Conversation["paused"];
  paused_until: number | null;
  created_at: number;
}

interface MessageRow {
  id: number;
  conversation_id: number;
  author_kind: Message["authorKind"];
  author: string;
  text: string;
  client_id: string | null;
  created_at: number;
}

function toConversation(r: ConversationRow): Conversation {
  return {
    id: r.id, kind: r.kind, title: r.title, lead: r.lead, hopCap: r.hop_cap, dailyBudget: r.daily_budget,
    hops: r.hops, waiting: JSON.parse(r.waiting) as string[], paused: r.paused, pausedUntil: r.paused_until,
    createdAt: r.created_at,
  };
}

function toMessage(r: MessageRow): Message {
  return {
    id: r.id, conversationId: r.conversation_id, authorKind: r.author_kind, author: r.author,
    text: r.text, clientId: r.client_id, createdAt: r.created_at,
  };
}

export interface ConversationInput {
  kind: "direct" | "group";
  title: string;
  members: string[];
  lead?: string;
  hopCap?: number;
  dailyBudget?: number;
}

export function createConversation(app: App, input: ConversationInput): Conversation {
  if (input.kind === "direct" && input.members.length !== 1) throw new Error("a direct chat has exactly one agent");
  if (input.kind === "group" && input.members.length < 2) throw new Error("a group needs at least two agents");
  if (new Set(input.members).size !== input.members.length) throw new Error("duplicate member");
  if (input.lead !== undefined && !input.members.includes(input.lead)) throw new Error("the lead must be a member");
  return tx(app.db, () => {
    for (const slug of input.members) requireActiveAgent(app, slug);
    const now = app.clock.now();
    const id = insert(
      app.db,
      "INSERT INTO conversations (kind, title, lead, hop_cap, daily_budget, created_at) VALUES (?, ?, ?, ?, ?, ?)",
      input.kind, input.title, input.lead ?? null, input.hopCap ?? null, input.dailyBudget ?? null, now,
    );
    for (const slug of input.members) {
      insert(app.db, "INSERT INTO members (conversation_id, agent, joined_at) VALUES (?, ?, ?)", id, slug, now);
    }
    return requireConversation(app, id);
  });
}

export function getConversation(app: App, id: number): Conversation | undefined {
  const row = one<ConversationRow>(app.db, "SELECT * FROM conversations WHERE id = ?", id);
  return row ? toConversation(row) : undefined;
}

export function requireConversation(app: App, id: number): Conversation {
  const conv = getConversation(app, id);
  if (!conv) throw new Error(`unknown conversation: ${id}`);
  return conv;
}

/** The agent's one-to-one chat, created on first use. */
export function directChatFor(app: App, slug: string): Conversation {
  const row = one<ConversationRow>(
    app.db,
    `SELECT c.* FROM conversations c JOIN members m ON m.conversation_id = c.id
     WHERE c.kind = 'direct' AND m.agent = ? ORDER BY c.id LIMIT 1`,
    slug,
  );
  if (row) return toConversation(row);
  return createConversation(app, { kind: "direct", title: slug, members: [slug] });
}

export interface Member {
  slug: string;
  name: string;
}

/** Members who have not left. */
export function activeMembers(app: App, conversationId: number): Member[] {
  return all<Member>(
    app.db,
    `SELECT a.slug AS slug, a.name AS name FROM members m JOIN agents a ON a.slug = m.agent
     WHERE m.conversation_id = ? AND m.left_at IS NULL ORDER BY m.joined_at, a.slug`,
    conversationId,
  );
}

export function leaveConversation(app: App, conversationId: number, slug: string): void {
  exec(app.db, "UPDATE members SET left_at = ? WHERE conversation_id = ? AND agent = ? AND left_at IS NULL", app.clock.now(), conversationId, slug);
}

export interface PostResult {
  message: Message;
  created: boolean;
}

/** A repeated client id returns the first message, so resends are safe. */
export function postMessage(
  app: App, conversationId: number, authorKind: Message["authorKind"], author: string, text: string, clientId?: string,
): PostResult {
  if (!text.trim()) throw new Error("message is empty");
  if (text.length > app.cfg.maxMessageChars) throw new Error(`message is longer than ${app.cfg.maxMessageChars} characters`);
  return tx(app.db, () => {
    requireConversation(app, conversationId);
    if (clientId !== undefined) {
      const first = one<MessageRow>(app.db, "SELECT * FROM messages WHERE conversation_id = ? AND client_id = ?", conversationId, clientId);
      if (first) return { message: toMessage(first), created: false };
    }
    const id = insert(
      app.db,
      "INSERT INTO messages (conversation_id, author_kind, author, text, client_id, created_at) VALUES (?, ?, ?, ?, ?, ?)",
      conversationId, authorKind, author, text, clientId ?? null, app.clock.now(),
    );
    return { message: toMessage(one<MessageRow>(app.db, "SELECT * FROM messages WHERE id = ?", id) as MessageRow), created: true };
  });
}

export function listMessages(app: App, conversationId: number, limit?: number): Message[] {
  const rows = all<MessageRow>(
    app.db,
    "SELECT * FROM (SELECT * FROM messages WHERE conversation_id = ? ORDER BY id DESC LIMIT ?) ORDER BY id",
    conversationId, limit ?? 1_000_000,
  );
  return rows.map(toMessage);
}

export function setPause(app: App, id: number, reason: Conversation["paused"], until: number | null = null): void {
  exec(app.db, "UPDATE conversations SET paused = ?, paused_until = ? WHERE id = ?", reason, until, id);
}

export function setWaiting(app: App, id: number, waiting: string[]): void {
  exec(app.db, "UPDATE conversations SET waiting = ? WHERE id = ?", JSON.stringify(waiting), id);
}

export function setHops(app: App, id: number, hops: number): void {
  exec(app.db, "UPDATE conversations SET hops = ? WHERE id = ?", hops, id);
}
