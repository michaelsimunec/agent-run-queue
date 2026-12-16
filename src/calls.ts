import type { App } from "./app.ts";
import { createCard, isAlwaysAllowed, runStored } from "./approvals.ts";
import { hasGrant, isGrantable } from "./grants.ts";
import { getTool } from "./tools.ts";
import type { ToolArgs } from "./tools.ts";

export type ToolOutcome =
  | { status: "ok"; output: string }
  | { status: "refused"; message: string }
  | { status: "pending"; cardId: number };

/**
 * The one door an agent's tool call goes through. The grant is checked on every call.
 * An outward tool files an approval card and the turn carries on; "always allow" skips the card.
 */
export function callTool(app: App, agent: string, tool: string, args: ToolArgs): ToolOutcome {
  if (!isGrantable(tool)) return { status: "refused", message: `${tool} is a system tool and cannot be used by an agent` };
  const def = getTool(tool);
  if (!def) return { status: "refused", message: `unknown tool: ${tool}` };
  if (!hasGrant(app, agent, tool)) {
    return { status: "refused", message: `${agent} has no grant for ${tool}; file an access request and a human can accept it` };
  }
  if (def.outward && !isAlwaysAllowed(app, agent, tool)) return { status: "pending", cardId: createCard(app, agent, tool, args).id };
  const output = runStored(app, agent, tool, args);
  return output.startsWith("error:") ? { status: "refused", message: output } : { status: "ok", output };
}
