import assert from "node:assert/strict";
import { test } from "node:test";
import { callTool, day, fakeWhoop } from "./helpers.js";

const FIRST = "2026-06-01T12:00:00.000Z";
// Ids overflow on 2026-12-15, and WHOOP returns them highest id first.
const recoveries = Array.from({ length: 212 }, (_, i) => {
  const created_at = day(FIRST, i);
  const id = 2_000_000_000 + i;
  return {
    cycle_id: created_at < "2026-12-15" ? id : id - 2 ** 32,
    sleep_id: `s${i}`,
    created_at,
    score_state: "SCORED",
    score: { recovery_score: i % 100, resting_heart_rate: 75, hrv_rmssd_milli: 30.123, spo2_percentage: 92.55, skin_temp_celsius: 34.01 },
  };
}).sort((a, b) => b.cycle_id - a.cycle_id);
const recovery = { "/v2/recovery": recoveries };
const created = (r: any) => r.created_at;

test("recovery with a small limit returns the newest days across the id overflow", async () => {
  fakeWhoop(recovery, created);
  const r = await callTool("whoop_get_recovery", { start: "2026-12-10", limit: 6 });
  assert.deepEqual(r.records.map((x: any) => x.date), ["2026-12-29", "2026-12-28", "2026-12-27", "2026-12-26", "2026-12-25", "2026-12-24"]);
  assert.equal(r.truncated, true);
});

test("six months of recovery come back whole, sorted and compact", async () => {
  const calls = fakeWhoop(recovery, created);
  const r = await callTool("whoop_get_recovery", { start: "2026-07-01", end: "2026-12-29" });
  assert.equal(r.count, 182);
  assert.equal(calls.length, 8);
  assert.equal(r.truncated, undefined);
  const dates = r.records.map((x: any) => x.date);
  assert.deepEqual(dates, [...dates].sort().reverse());
  assert.deepEqual(r.records[0], { date: "2026-12-29", state: "SCORED", recovery_pct: 11, hrv_ms: 30.1, rhr_bpm: 75, spo2_pct: 92.5, skin_temp_c: 34 });
});

test("recovery defaults to the 30 days before end", async () => {
  const calls = fakeWhoop(recovery, created);
  const r = await callTool("whoop_get_recovery", { end: "2026-12-29" });
  assert.equal(calls[0].searchParams.get("start"), "2026-11-29T23:59:59.999Z");
  assert.equal(r.count, 30);
});

test("an unscored recovery keeps its state and has no values", async () => {
  fakeWhoop({ "/v2/recovery": [{ cycle_id: 1, created_at: "2026-12-29T02:00:00Z", score_state: "PENDING_SCORE" }] }, created);
  const r = await callTool("whoop_get_recovery", { start: "2026-12-28" });
  assert.equal(r.records[0].state, "PENDING_SCORE");
  assert.equal(r.records[0].recovery_pct, null);
  assert.equal(r.records[0].date, "2026-12-28"); // 21:00 in Bogota
});

test("the other tools return the whole range when start is given, 25 otherwise", async () => {
  const rows = Array.from({ length: 400 }, (_, i) => ({ id: i, start: day("2026-12-29T00:00:00.000Z", -i), score: { strain: 5 } }));
  for (const [tool, path] of [["whoop_get_sleep", "/v2/activity/sleep"], ["whoop_get_cycles", "/v2/cycle"], ["whoop_get_workouts", "/v2/activity/workout"]]) {
    fakeWhoop({ [path]: rows }, (r) => r.start);
    const range = await callTool(tool, { start: "2026-10-01" });
    assert.equal(range.count, 90);
    assert.equal(range.truncated, undefined);
    assert.deepEqual(range.records[0], rows[0]);
    const latest = await callTool(tool);
    assert.equal(latest.count, 25);
    assert.equal(latest.truncated, undefined);
    const huge = await callTool(tool, { start: "2025-01-01" });
    assert.equal(huge.count, 365);
    assert.equal(huge.truncated, true);
  }
});
