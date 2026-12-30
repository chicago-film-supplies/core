/**
 * Cloud Tasks archetype — emitted by `api-cloudrun/src/lib/cloudTasks.ts` around queue
 * lifecycle (create / cancel / drain / configuration), and by the API's
 * job tracker about one background run: `job_waiting` (it is waiting to retry), `job_quiet` (it has
 * reported nothing for a while) and `job_past_limit` (it was stopped at its time limit).
 *
 * **PII posture**: none. Queue names, task ids, document paths are not PII.
 */

import { z } from "zod";
import { baseLogFields, type LogLevelType } from "./base.ts";

/** Msg literals this archetype absorbs. */
export const CLOUD_TASK_EVENT_MSGS = [
  "cloud_task_already_exists",
  "cloud_task_cancel_error",
  "cloud_task_cancel_failed",
  "cloud_task_canceled",
  "cloud_task_create_failed",
  "cloud_task_created",
  "cloud_task_not_configured",
  "cloud_task_payload_rejected",
  "cloud_task_sa_unavailable",
  "job_past_limit",
  "job_quiet",
  "job_waiting",
] as const;

/** Discriminated msg union for Cloud-Task-archetype log records. */
export type CloudTaskEventMsg = (typeof CLOUD_TASK_EVENT_MSGS)[number];

/** Structured log entry for any Cloud Tasks lifecycle event. */
export interface CloudTaskEventLogRecord {
  level: LogLevelType;
  msg: CloudTaskEventMsg;
  ts: string;
  queue?: string;
  task_name?: string;
  document_path?: string;
  /** The background route a `job_*` record is about, `POST /tasks/finalize-order`. */
  caller?: string;
  /** The last thing the run was seen to do, `write orders`. */
  doing?: string;
  /** What it is waiting to try again, and how long that wait is. */
  waiting_on?: string;
  wait_ms?: number;
  /** How long it has reported nothing. */
  quiet_ms?: number;
  /** How long it has run, and the limit it was given. */
  run_ms?: number;
  limit_ms?: number;
  request_id?: string;
  method?: string;
  path?: string;
  route?: string;
  user_id?: string;
  trace_id?: string;
  span_id?: string;
  [key: string]: unknown;
}

/** Zod schema for {@link CloudTaskEventLogRecord}. */
export const CloudTaskEventLogRecordSchema: z.ZodType<CloudTaskEventLogRecord> = z.object({
  ...baseLogFields,
  msg: z.enum(CLOUD_TASK_EVENT_MSGS),
  queue: z.string().optional(),
  task_name: z.string().optional(),
  document_path: z.string().optional(),
  caller: z.string().optional(),
  doing: z.string().optional(),
  waiting_on: z.string().optional(),
  wait_ms: z.number().optional(),
  quiet_ms: z.number().optional(),
  run_ms: z.number().optional(),
  limit_ms: z.number().optional(),
}).passthrough().meta({ title: "CloudTaskEventLogRecord" });
