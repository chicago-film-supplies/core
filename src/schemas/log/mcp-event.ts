/**
 * MCP (Model Context Protocol) tool / bearer-auth archetype — MCP server
 * lifecycle and request-auth events that are NOT OAuth flows (which live
 * in `./oauth-event.ts`).
 *
 * **PII posture**: none today. The `mcp_legacy_bearer_used` msg includes
 * the bearer-token presence but never the raw token (denylist defends).
 */

import { z } from "zod";
import { baseLogFields, type LogLevelType } from "./base.ts";

/** Msg literals this archetype absorbs. */
export const MCP_EVENT_MSGS = [
  "mcp_autogen_tool_error",
  "mcp_autogen_tools_registered",
  "mcp_bearer_invalid",
  "mcp_bearer_unconfigured",
  "mcp_legacy_bearer_used",
  /**
   * A tool result exceeded the response budget and was refused whole
   * (`capToolResult`). Carries `tool`, `chars`, `budget_chars`.
   *
   * Worth watching in one direction only: a RISING rate means callers are not
   * narrowing their queries, which on `/db/*` usually means the connect-time
   * instructions have regressed past the client's 2 KB truncation again. A
   * steady rate is the bound doing its job.
   */
  "mcp_result_capped",
  "mcp_template_tool_error",
  /**
   * One tool call, on any of the three servers, whatever its outcome. Join on
   * `trace_id` for the request, transaction and propagation records it caused.
   * Argument NAMES only: the values hold customer data.
   */
  "mcp_tool_call",
  "mcp_template_tools_registered",
] as const;

const MCP_SERVERS = ["cfs", "xero", "templates"] as const;
/** Which MCP server a tool belongs to. */
export type McpServerName = (typeof MCP_SERVERS)[number];

const MCP_TOOL_OUTCOMES = ["ok", "error", "refused", "capped"] as const;
/**
 * How a tool call ended. `refused` is a 401 or 403 from the route; `capped` is
 * an answer too large to return; `error` is every other failure.
 */
export type McpToolOutcome = (typeof MCP_TOOL_OUTCOMES)[number];

/** Discriminated msg union for MCP-archetype log records. */
export type McpEventMsg = (typeof MCP_EVENT_MSGS)[number];

/** Structured log entry for any MCP tool / bearer-auth event. */
export interface McpEventLogRecord {
  level: LogLevelType;
  msg: McpEventMsg;
  ts: string;
  tool?: string;
  server?: McpServerName;
  outcome?: McpToolOutcome;
  /** HTTP status of the inner request. */
  status?: number;
  duration_ms?: number;
  /** Length of the result text, before any cap. */
  chars?: number;
  /** Names of the arguments sent, limited to those the tool declares. */
  arg_names?: string[];
  error_code?: string;
  request_id?: string;
  method?: string;
  path?: string;
  route?: string;
  user_id?: string;
  trace_id?: string;
  span_id?: string;
  [key: string]: unknown;
}

/** Zod schema for {@link McpEventLogRecord}. */
export const McpEventLogRecordSchema: z.ZodType<McpEventLogRecord> = z.object({
  ...baseLogFields,
  msg: z.enum(MCP_EVENT_MSGS),
  tool: z.string().optional(),
  server: z.enum(MCP_SERVERS).optional(),
  outcome: z.enum(MCP_TOOL_OUTCOMES).optional(),
  status: z.number().optional(),
  chars: z.number().optional(),
  arg_names: z.array(z.string()).optional(),
  error_code: z.string().optional(),
}).passthrough().meta({ title: "McpEventLogRecord" });
