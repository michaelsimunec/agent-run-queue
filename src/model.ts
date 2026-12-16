import type { ModelLabel } from "./types.ts";

export interface ToolCall {
  name: string;
  args: Record<string, unknown>;
}

export interface ModelRequest {
  agent: string;
  model: ModelLabel;
  system: string;
  messages: Array<{ author: string; text: string }>;
}

export interface ModelReply {
  text: string;
  tokens: number;
  toolCalls?: ToolCall[];
}

/** The one place a model is called. A real model plugs in here; the stand-in below needs no network. */
export type ModelCall = (request: ModelRequest) => Promise<ModelReply>;

/** A refusal or bad input. The queue does not retry it. */
export class FinalError extends Error {}

export type Canned = string | { text: string; toolCalls?: ToolCall[] };

function fakeTokens(chars: number): number {
  return Math.ceil(chars / 4);
}

/**
 * A deterministic stand-in: each agent answers from its own list of canned replies in order,
 * repeating the last one when the list runs out. Token counts are derived from text length.
 */
export function standInModel(script: Record<string, Canned[]> = {}): ModelCall {
  const used = new Map<string, number>();
  return async (request) => {
    const lines = script[request.agent] ?? [`Noted. (stand-in reply from ${request.agent})`];
    const index = Math.min(used.get(request.agent) ?? 0, lines.length - 1);
    used.set(request.agent, (used.get(request.agent) ?? 0) + 1);
    const canned = lines[index] ?? "";
    const text = typeof canned === "string" ? canned : canned.text;
    const promptChars = request.system.length + request.messages.reduce((n, m) => n + m.text.length, 0);
    const reply: ModelReply = { text, tokens: fakeTokens(promptChars) + fakeTokens(text.length) };
    if (typeof canned !== "string" && canned.toolCalls) reply.toolCalls = canned.toolCalls;
    return reply;
  };
}
