import { config } from "../config.js";
import { type WhoopClient, normalizeParam } from "./client.js";
import { V2 } from "./endpoints.js";

const DAY_MS = 24 * 60 * 60 * 1000;
const DEFAULT_DAYS = 30;
/** Upper bound on what we read before sorting: 30 pages of 25. */
const FETCH_CAP = 750;

export interface RecoveryRecord {
  cycle_id: number;
  created_at: string;
  score_state: string;
  score?: {
    user_calibrating?: boolean;
    recovery_score?: number;
    resting_heart_rate?: number;
    hrv_rmssd_milli?: number;
    spo2_percentage?: number;
    skin_temp_celsius?: number;
  } | null;
}

const round = (n: number | undefined, digits = 1): number | null =>
  n === undefined || n === null ? null : Number(n.toFixed(digits));

/** Calendar date (YYYY-MM-DD) of an instant in the configured time zone. */
export function localDate(iso: string): string {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: config.timezone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(new Date(iso));
}

function toRow(r: RecoveryRecord) {
  const s = r.score ?? {};
  return {
    date: localDate(r.created_at),
    state: r.score_state,
    recovery_pct: round(s.recovery_score, 0),
    hrv_ms: round(s.hrv_rmssd_milli),
    rhr_bpm: round(s.resting_heart_rate, 0),
    spo2_pct: round(s.spo2_percentage),
    skin_temp_c: round(s.skin_temp_celsius),
    ...(s.user_calibrating ? { calibrating: true } : {}),
  };
}

/**
 * Recoveries, newest first.
 *
 * WHOOP appears to order /v2/recovery by cycle id, and cycle ids went negative
 * on 2026-12-15 (32-bit overflow), so recoveries from before that date come back
 * ahead of newer ones. Taking the first N of WHOOP's order therefore returns
 * stale days. Read the whole range, sort by date, and only then apply the limit.
 */
export async function getRecoveries(
  whoop: WhoopClient,
  a: { start?: string; end?: string; limit: number },
) {
  let start = a.start;
  if (!start) {
    const until = a.end ? Date.parse(normalizeParam("end", a.end)) : Date.now();
    if (Number.isNaN(until)) throw new Error(`Invalid end date: ${a.end}`);
    start = new Date(until - DEFAULT_DAYS * DAY_MS).toISOString();
  }
  const { records, truncated } = await whoop.getAll<RecoveryRecord>(V2.recovery, {
    start,
    end: a.end,
    maxRecords: FETCH_CAP,
  });
  records.sort((x, y) => Date.parse(y.created_at) - Date.parse(x.created_at));
  return {
    rows: records.slice(0, a.limit).map(toRow),
    truncated: truncated || records.length > a.limit,
  };
}
