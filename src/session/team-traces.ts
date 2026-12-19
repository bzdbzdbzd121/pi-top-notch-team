import { isRecord } from "../process/rpc-types";
import { SESSION_TOOL_NAMES } from "./session-tool-visibility";
import { SET_TEAM_NAME_TOOL_NAME } from "../tools/team-name-tool-names";
import {
  START_TEAM_SESSION_TOOL_NAME,
  STOP_TEAM_SESSION_TOOL_NAME,
} from "../tools/agent-session-tool-names";
import { SESSION_ENTRY_NOTICE_CUSTOM_TYPE } from "../prompts/session-transition-notice";
import { TEAM_GATEWAY, TEAM_MODE_SNAPSHOT } from "../tools/team-gateway-names";

/**
 * Team-tool names that leave durable traces in the conversation history when
 * the TL orchestrates a team session. Used to decide whether the one-shot
 * "session ended" banner is relevant for the CURRENT conversation (see
 * before_agent_start).
 */
export const TEAM_TRACE_TOOL_NAMES: ReadonlySet<string> = new Set([
  ...SESSION_TOOL_NAMES,
  "add_dynamic_member",
  SET_TEAM_NAME_TOOL_NAME,
  START_TEAM_SESSION_TOOL_NAME,
  STOP_TEAM_SESSION_TOOL_NAME,
]);

export const SESSION_EXIT_NOTICE_CUSTOM_TYPE = "team-session-exit-notice";
export const SESSION_RESUME_NOTICE_CUSTOM_TYPE = "team-session-resume-notice";

/** custom_message types that indicate prior team activity in the current conversation. */
export const TEAM_TRACE_CUSTOM_TYPES: ReadonlySet<string> = new Set([
  "team-message",
  SESSION_ENTRY_NOTICE_CUSTOM_TYPE,
  SESSION_RESUME_NOTICE_CUSTOM_TYPE,
]);

/**
 * Whether the current conversation history contains team-session traces.
 *
 * Signals (any one suffices):
 * 1. An assistant message with a toolCall named after a team tool
 *    (start_member, team_send_and_wait, …) — the TL actively orchestrated.
 * 2. A custom_message entry with customType "team-message" — member replies
 *    routed to the TL via the message channel.
 * 3. An entry or resume notice — this may be the only trace if no team tools
 *    were called. An old exit notice alone is not evidence of team activity.
 *
 * Fail-open: when the session manager is unavailable (RPC mode, tests) the
 * check cannot be performed — treat as traced so the primary /team stop
 * → next-turn case keeps working. A fresh /new conversation has neither
 * signal, so the banner is correctly skipped there; /fork and /resume of a
 * team conversation copy/restore the entries, so the banner fires there too.
 */
export function historyHasTeamTraces(ctx: {
  sessionManager?: { getEntries?: () => unknown[] } | null;
} | null | undefined): boolean {
  const entries = ctx?.sessionManager?.getEntries?.() ?? null;
  if (!entries) return true; // no session manager → fail open (inject)
  return entries.some((entry) => {
    if (!isRecord(entry)) return false;
    if (entry.type === "custom_message") {
      if (typeof entry.customType === "string" && TEAM_TRACE_CUSTOM_TYPES.has(entry.customType)) return true;
      return entry.customType === TEAM_MODE_SNAPSHOT && isRecord(entry.details) && entry.details.sessionActive === true;
    }
    if (entry.type !== "message" || !isRecord(entry.message) || entry.message.role !== "assistant") return false;
    const content = entry.message.content;
    return Array.isArray(content) && content.some((c) => {
      if (!isRecord(c) || c.type !== "toolCall") return false;
      if (typeof c.name === "string" && TEAM_TRACE_TOOL_NAMES.has(c.name)) return true;
      return c.name === TEAM_GATEWAY && isRecord(c.arguments) && c.arguments.action === START_TEAM_SESSION_TOOL_NAME;
    });
  });
}
