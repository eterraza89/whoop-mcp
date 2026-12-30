import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import type { WhoopClient } from "../whoop/client.js";
import { V2 } from "../whoop/endpoints.js";
import { getRecoveries } from "../whoop/recovery.js";
import { MAX_WEEKS, getWeeklySummary } from "../whoop/weekly.js";

/** About a year of daily records. */
const MAX_RECORDS = 365;

// Shared input shape for the collection endpoints. `limit` is the total number
// of records to return; the client auto-paginates WHOOP's 25-per-page cursor
// under the hood, up to this many.
const rangeShape = {
  start: z
    .string()
    .optional()
    .describe("ISO 8601 start, e.g. 2026-06-01T00:00:00Z. A plain date (2026-06-01) is widened to that UTC day's start."),
  end: z
    .string()
    .optional()
    .describe("ISO 8601 end, e.g. 2026-06-28T00:00:00Z. A plain date (2026-06-28) is widened to that UTC day's end, so the range includes it."),
  limit: z
    .number()
    .int()
    .min(1)
    .max(MAX_RECORDS)
    .optional()
    .describe(
      `Max total records to return, up to ${MAX_RECORDS}. Omit it to get the whole range when start is given; without start the default is 25.`,
    ),
};

type RangeArgs = { start?: string; end?: string; limit?: number };

async function collection(whoop: WhoopClient, path: string, a: RangeArgs) {
  const maxRecords = a.limit ?? (a.start ? MAX_RECORDS : 25);
  const { records, truncated } = await whoop.getAll(path, { start: a.start, end: a.end, maxRecords });
  // Without a start this is "the latest N", so older records are expected to exist.
  return list(records, truncated && a.start !== undefined);
}

function text(value: string) {
  return { content: [{ type: "text" as const, text: value }] };
}

function json(data: unknown) {
  return text(JSON.stringify(data, null, 2));
}

/** One record per line: long ranges stay readable without the indentation cost. */
function list(records: unknown[], truncated: boolean) {
  const note = truncated
    ? '"truncated":true,"note":"More records exist in this range than were returned. Raise limit or split the range.",'
    : "";
  const lines = records.map((r) => JSON.stringify(r)).join(",\n");
  return text(`{"count":${records.length},${note}"records":[\n${lines}\n]}`);
}

/** Register all WHOOP tools onto a server. Shared by every transport. */
export function registerTools(server: McpServer, whoop: WhoopClient): void {
  server.registerTool(
    "whoop_get_recovery",
    {
      title: "Get recovery",
      description:
        "Recovery per day, newest first: date, state, recovery %, HRV (ms), resting heart rate (bpm), SpO2 (%) and skin temperature (°C). Defaults to the last 30 days. Only rows with state SCORED have final values.",
      inputSchema: rangeShape,
    },
    async (a) => {
      const { rows, truncated } = await getRecoveries(whoop, { ...a, limit: a.limit ?? MAX_RECORDS });
      return list(rows, truncated);
    },
  );

  server.registerTool(
    "whoop_get_sleep",
    {
      title: "Get sleep",
      description: "Sleep activities including stages (REM/deep/light) and sleep performance.",
      inputSchema: rangeShape,
    },
    async (a) => collection(whoop, V2.sleep, a),
  );

  server.registerTool(
    "whoop_get_cycles",
    {
      title: "Get cycles",
      description: "Physiological cycles including day strain and average heart rate.",
      inputSchema: rangeShape,
    },
    async (a) => collection(whoop, V2.cycle, a),
  );

  server.registerTool(
    "whoop_get_workouts",
    {
      title: "Get workouts",
      description: "Workout activities including strain, energy, and heart-rate zones.",
      inputSchema: rangeShape,
    },
    async (a) => collection(whoop, V2.workout, a),
  );

  server.registerTool(
    "whoop_get_weekly_summary",
    {
      title: "Get weekly summary",
      description: [
        "One row per week (Sunday to Saturday), newest first. Best choice for trends over weeks or months.",
        `Defaults to the last 4 weeks, up to ${MAX_WEEKS} per call. Weeks that start touches are returned whole; partial marks a week that is not over.`,
        "Averages per day: recovery_pct, hrv_ms, rhr_bpm, resp_rate, sleep_h (naps excluded), sleep_shortfall_h (hours below WHOOP's sleep need), sleep_performance_pct, sleep_consistency_pct, strain, steps.",
        "deep_pct and rem_pct are shares of time asleep. hrv_cv_pct is day-to-day HRV variation.",
        "load_ratio is mean strain over 7 days divided by mean strain over 28 days, null without enough history.",
        "Totals per week: workouts, strength_min, zone1_3_min and zone4_5_min. Zone minutes only cover recorded workouts.",
        "WHOOP Age, Pace of Aging, VO2 max and stress are not in WHOOP's API.",
      ].join(" "),
      inputSchema: { start: rangeShape.start, end: rangeShape.end },
    },
    async (a) => {
      const { weeks, truncated } = await getWeeklySummary(whoop, a);
      return list(weeks, truncated);
    },
  );

  server.registerTool(
    "whoop_get_profile",
    { title: "Get profile", description: "Basic WHOOP user profile.", inputSchema: {} },
    async () => json(await whoop.get(V2.profile)),
  );
}

export function buildServer(whoop: WhoopClient): McpServer {
  const server = new McpServer({ name: "whoop-mcp", version: "0.1.0" });
  registerTools(server, whoop);
  return server;
}
