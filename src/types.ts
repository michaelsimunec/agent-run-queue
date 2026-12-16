export const MODEL_LABELS = ["small", "medium", "large"] as const;
export type ModelLabel = (typeof MODEL_LABELS)[number];

export type Trigger = "message" | "group" | "continue" | "task" | "schedule";
export type RunState = "queued" | "leased" | "done" | "failed" | "cancelled";

export interface Run {
  id: number;
  agent: string;
  conversationId: number;
  trigger: Trigger;
  state: RunState;
  capabilities: string[];
  pinnedRunner: string | null;
  preferredRunner: string | null;
  write: boolean;
  model: ModelLabel;
  runner: string | null;
  attempts: number;
  maxAttempts: number;
  runAfter: number;
  leaseExpires: number | null;
  heartbeat: number | null;
  result: string | null;
  error: string | null;
  unattended: boolean;
  routineId: number | null;
  messageId: number | null;
  createdAt: number;
  startedAt: number | null;
  finishedAt: number | null;
}

export interface Runner {
  name: string;
  rank: number;
  capabilities: string[];
  slots: number;
  enabled: boolean;
  lastSeen: number | null;
  down: boolean;
  notes: string;
}

export interface Message {
  id: number;
  conversationId: number;
  authorKind: "human" | "agent" | "system";
  author: string;
  text: string;
  clientId: string | null;
  createdAt: number;
}

export interface Conversation {
  id: number;
  kind: "direct" | "group";
  title: string;
  lead: string | null;
  hopCap: number | null;
  dailyBudget: number | null;
  hops: number;
  waiting: string[];
  paused: "hops" | "budget" | "failed" | null;
  pausedUntil: number | null;
  createdAt: number;
}
