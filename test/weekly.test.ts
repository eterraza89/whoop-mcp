import assert from "node:assert/strict";
import { beforeEach, mock, test } from "node:test";
import { callTool, day, fakeWhoop } from "./helpers.js";

const setNow = (iso: string) => {
  mock.timers.reset();
  mock.timers.enable({ apis: ["Date"], now: Date.parse(iso) });
};
beforeEach(() => setNow("2026-12-29T15:00:00Z"));

const H = 3_600_000;
const TZ = "-05:00";

/** `n` days ending with the wake-up of `last` (07:00 in Bogota). */
function history(last: string, n: number) {
  const cycles: any[] = [], sleeps: any[] = [], recs: any[] = [];
  for (let i = 0; i < n; i++) {
    const wake = day(`${last}T12:00:00.000Z`, -i);
    const start = new Date(Date.parse(wake) - 8 * H).toISOString(); // 23:00 the night before
    const id = i < 5 ? -1000 - i : 5000 - i;
    cycles.push({ id, start, end: i === 0 ? null : day(start, 1), timezone_offset: TZ, score_state: "SCORED", step_count: 8000, score: { strain: i <= 7 ? 12 : 8 } });
    sleeps.push({
      id: `s${i}`, cycle_id: id, start, end: wake, timezone_offset: TZ, nap: false, score_state: "SCORED",
      score: {
        stage_summary: { total_light_sleep_time_milli: 4 * H, total_slow_wave_sleep_time_milli: 1.5 * H, total_rem_sleep_time_milli: 2 * H },
        sleep_needed: { baseline_milli: 8 * H, need_from_sleep_debt_milli: H, need_from_recent_nap_milli: -0.5 * H },
        respiratory_rate: 14.5, sleep_performance_percentage: 80, sleep_consistency_percentage: 70,
      },
    });
    recs.push({ cycle_id: id, created_at: wake, score_state: "SCORED", score: { recovery_score: 60, resting_heart_rate: 75, hrv_rmssd_milli: i % 2 ? 28 : 32 } });
  }
  return { cycles, sleeps, recs };
}
const at = (r: any) => r.start ?? r.created_at;
const api = (h: ReturnType<typeof history>, workouts: any[] = []) =>
  fakeWhoop({ "/v2/cycle": h.cycles, "/v2/activity/sleep": h.sleeps, "/v2/recovery": h.recs, "/v2/activity/workout": workouts }, at);
const lift = (start: string, hours: number, sport: string) => ({
  start, end: new Date(Date.parse(start) + hours * H).toISOString(), timezone_offset: TZ, sport_name: sport, score_state: "SCORED",
  score: { zone_durations: { zone_zero_milli: 60_000, zone_one_milli: 600_000, zone_two_milli: 300_000, zone_three_milli: 0, zone_four_milli: 120_000, zone_five_milli: 60_000 } },
});

test("computes a finished week by hand-checked values", async () => {
  const h = history("2026-12-26", 60); // Saturday
  const nap = { ...h.sleeps[1], id: "nap", nap: true };
  h.sleeps.push(nap);
  api(h, [
    lift("2026-12-21T15:30:00.000Z", 1, "weightlifting"),
    lift("2026-12-27T04:30:00.000Z", 0.5, "walking"), // Saturday 23:30 in Bogota
    lift("2026-12-27T15:30:00.000Z", 1, "weightlifting"), // Sunday: next week
  ]);
  const r = await callTool("whoop_get_weekly_summary", { start: "2026-12-20", end: "2026-12-26" });
  const w = r.records.find((x: any) => x.week === "2026-12-20");
  assert.deepEqual(w, {
    week: "2026-12-20", days: 7, recovery_pct: 60, hrv_ms: 30.3, hrv_cv_pct: 7, rhr_bpm: 75, resp_rate: 14.5,
    sleep_h: 7.5, sleep_shortfall_h: 1, sleep_performance_pct: 80, sleep_consistency_pct: 70, deep_pct: 20, rem_pct: 27,
    strain: 12, load_ratio: 1.33, steps: 8000, workouts: 2, strength_min: 60, zone1_3_min: 30, zone4_5_min: 6,
  });
});

test("six months fit in one call and each week has seven days", async () => {
  const calls = api(history("2026-12-26", 230));
  const r = await callTool("whoop_get_weekly_summary", { start: "2026-06-28", end: "2026-12-26" });
  assert.equal(r.count, 26);
  assert.ok(r.records.every((w: any) => w.days === 7));
  assert.equal(r.records[0].week, "2026-12-20");
  assert.ok(calls.length < 40, `${calls.length} calls`);
});

test("marks the current week as partial and ignores the unfinished day's strain", async () => {
  api(history("2026-12-29", 60));
  const r = await callTool("whoop_get_weekly_summary");
  assert.equal(r.count, 4);
  assert.equal(r.records[0].partial, true);
  assert.equal(r.records[0].days, 3);
  assert.equal(r.records[1].partial, undefined);
});

test("no load ratio without 21 days of history, and empty weeks are null", async () => {
  api(history("2026-12-26", 7));
  const r = await callTool("whoop_get_weekly_summary", { start: "2026-12-13", end: "2026-12-26" });
  assert.equal(r.records[0].load_ratio, null);
  assert.equal(r.records[1].days, 0);
  assert.equal(r.records[1].recovery_pct, null);
});

test("rejects ranges over 27 weeks", async () => {
  api(history("2026-12-26", 7));
  await assert.rejects(callTool("whoop_get_weekly_summary", { start: "2026-01-01", end: "2026-12-26" }), /maximum per call is 27/);
});

test("Saturday evening in Bogota still belongs to the week that is ending", async () => {
  setNow("2026-12-27T02:00:00Z"); // Saturday 21:00
  api(history("2026-12-26", 60));
  const r = await callTool("whoop_get_weekly_summary");
  assert.equal(r.records[0].week, "2026-12-20");
  assert.equal(r.records[0].partial, true);
});
