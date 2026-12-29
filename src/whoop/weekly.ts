import type { WhoopClient } from "./client.js";
import { V2 } from "./endpoints.js";
import { type RecoveryRecord, localDate } from "./recovery.js";

const DAY_MS = 24 * 60 * 60 * 1000;
const HOUR_MS = 60 * 60 * 1000;
const DEFAULT_WEEKS = 4;
/** About six months. Keeps one call well under WHOOP's request limit. */
export const MAX_WEEKS = 27;
/** Days read before the first week, so its 28-day load has history. */
const LOAD_DAYS = 28;
const MIN_LOAD_DAYS = 21;
const STRENGTH = /lifting|strength|functional/i;

interface Timed {
  start: string;
  end?: string | null;
  timezone_offset?: string;
  score_state: string;
}
interface CycleRecord extends Timed {
  id: number;
  step_count?: number | null;
  score?: { strain?: number } | null;
}
interface SleepRecord extends Timed {
  id: string;
  cycle_id?: number;
  nap: boolean;
  score?: {
    stage_summary: {
      total_light_sleep_time_milli: number;
      total_slow_wave_sleep_time_milli: number;
      total_rem_sleep_time_milli: number;
    };
    sleep_needed: Record<string, number>;
    respiratory_rate?: number;
    sleep_performance_percentage?: number;
    sleep_consistency_percentage?: number;
  } | null;
}
interface WorkoutRecord extends Timed {
  sport_name?: string;
  score?: { zone_durations?: Record<string, number> } | null;
}

const isoDay = (ms: number): string => new Date(ms).toISOString().slice(0, 10);
const dayMs = (date: string): number => Date.parse(`${date}T00:00:00Z`);
const addDays = (date: string, n: number): string => isoDay(dayMs(date) + n * DAY_MS);

function offsetMs(offset: string | undefined): number {
  const m = /^([+-])(\d{2}):?(\d{2})$/.exec(offset ?? "");
  return m ? (m[1] === "-" ? -1 : 1) * (Number(m[2]) * 60 + Number(m[3])) * 60_000 : 0;
}
/** Wall-clock time where the record was made, as a UTC-based number. */
const local = (iso: string, offset?: string): number => Date.parse(iso) + offsetMs(offset);
/** The Sunday that starts the week containing `date`. */
const weekOf = (date: string): string => addDays(date, -new Date(dayMs(date)).getUTCDay());

const mean = (xs: number[]): number | null => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : null);
const round = (n: number | null, digits = 1): number | null => (n === null ? null : Number(n.toFixed(digits)));
const nums = (xs: (number | null | undefined)[]): number[] => xs.filter((x): x is number => typeof x === "number");
const scored = <T extends { score_state: string }>(xs: T[]): T[] => xs.filter((x) => x.score_state === "SCORED");

/** Coefficient of variation (%), using the sample standard deviation. */
function cv(xs: number[]): number | null {
  const m = mean(xs);
  if (m === null || xs.length < 3 || m === 0) return null;
  return (Math.sqrt(xs.reduce((a, x) => a + (x - m) ** 2, 0) / (xs.length - 1)) / m) * 100;
}

function sleepHours(s: SleepRecord): { total: number; deep: number; rem: number; shortfall: number } | null {
  if (!s.score) return null;
  const st = s.score.stage_summary;
  const deep = st.total_slow_wave_sleep_time_milli / HOUR_MS;
  const rem = st.total_rem_sleep_time_milli / HOUR_MS;
  const total = st.total_light_sleep_time_milli / HOUR_MS + deep + rem;
  const needed = Object.values(s.score.sleep_needed ?? {}).reduce((a, b) => a + b, 0) / HOUR_MS;
  return { total, deep, rem, shortfall: Math.max(0, needed - total) };
}

/** Calendar day of a start/end argument. Plain dates are taken as written. */
function toDay(value: string, name: string): string {
  if (Number.isNaN(Date.parse(value))) throw new Error(`Invalid ${name} date: ${value}`);
  return /^\d{4}-\d{2}-\d{2}$/.test(value) ? value : localDate(value);
}

/** One row per week (Sunday to Saturday), newest first. */
export async function getWeeklySummary(whoop: WhoopClient, a: { start?: string; end?: string }) {
  const today = localDate(new Date().toISOString());
  const lastDay = a.end ? toDay(a.end, "end") : today;
  const lastWeek = weekOf(lastDay < today ? lastDay : today);
  const firstWeek = a.start ? weekOf(toDay(a.start, "start")) : addDays(lastWeek, -7 * (DEFAULT_WEEKS - 1));
  const count = Math.round((dayMs(lastWeek) - dayMs(firstWeek)) / (7 * DAY_MS)) + 1;
  if (count < 1) throw new Error("start must be before end.");
  if (count > MAX_WEEKS) {
    throw new Error(`That range covers ${count} weeks; the maximum per call is ${MAX_WEEKS} (about 6 months). Split it.`);
  }

  // One spare day on each side, because weeks follow local dates.
  const range = {
    start: new Date(dayMs(firstWeek) - (LOAD_DAYS + 1) * DAY_MS).toISOString(),
    end: new Date(Math.min(dayMs(lastWeek) + 8 * DAY_MS, Date.now())).toISOString(),
    maxRecords: 1000,
  };
  // The first call refreshes the token if needed, so the rest can run together.
  const cycles = await whoop.getAll<CycleRecord>(V2.cycle, range);
  const [sleeps, recoveries, workouts] = await Promise.all([
    whoop.getAll<SleepRecord>(V2.sleep, range),
    whoop.getAll<RecoveryRecord>(V2.recovery, range),
    whoop.getAll<WorkoutRecord>(V2.workout, range),
  ]);
  const truncated = [cycles, sleeps, recoveries, workouts].some((r) => r.truncated);

  // A cycle starts when you fall asleep, so it belongs to the day you wake up.
  const nights = sleeps.records.filter((s) => !s.nap && s.end);
  const wakeDay = new Map(nights.map((s) => [s.cycle_id, isoDay(local(s.end as string, s.timezone_offset))]));
  const cycleDay = new Map(
    cycles.records.map((c) => [c.id, wakeDay.get(c.id) ?? isoDay(local(c.start, c.timezone_offset) + 12 * HOUR_MS)]),
  );
  const finished = cycles.records.filter((c) => c.end);
  const strainByDay = new Map(
    scored(finished).flatMap((c) =>
      typeof c.score?.strain === "number" ? [[cycleDay.get(c.id) as string, c.score.strain] as const] : [],
    ),
  );
  const strainBetween = (from: string, to: string): number[] =>
    [...strainByDay].filter(([d]) => d >= from && d <= to).map(([, v]) => v);
  const lastFinishedDay = [...strainByDay.keys()].sort().at(-1);

  const weeks = [];
  for (let week = lastWeek; week >= firstWeek; week = addDays(week, -7)) {
    const saturday = addDays(week, 6);
    const inWeek = (date: string | undefined): boolean => date !== undefined && date >= week && date <= saturday;

    const rec = scored(recoveries.records).filter((r) => inWeek(cycleDay.get(r.cycle_id)));
    const hrv = nums(rec.map((r) => r.score?.hrv_rmssd_milli));
    const slept = scored(nights).filter((s) => inWeek(isoDay(local(s.end as string, s.timezone_offset))));
    const hours = slept.map(sleepHours).filter((h) => h !== null);
    const totalSleep = hours.reduce((sum, h) => sum + h.total, 0);
    const share = (k: "deep" | "rem"): number | null =>
      totalSleep ? (hours.reduce((sum, h) => sum + h[k], 0) / totalSleep) * 100 : null;
    const moved = workouts.records.filter((w) => inWeek(isoDay(local(w.start, w.timezone_offset))));
    const zones = (...names: string[]): number =>
      moved.reduce((sum, w) => sum + names.reduce((z, n) => z + (w.score?.zone_durations?.[`zone_${n}_milli`] ?? 0), 0), 0) /
      60_000;
    const strengthMin =
      moved
        .filter((w) => STRENGTH.test(w.sport_name ?? "") && w.end)
        .reduce((sum, w) => sum + Date.parse(w.end as string) - Date.parse(w.start), 0) / 60_000;

    const loadEnd = lastFinishedDay && lastFinishedDay < saturday ? lastFinishedDay : saturday;
    const acute = strainBetween(addDays(loadEnd, -6), loadEnd);
    const chronic = strainBetween(addDays(loadEnd, -(LOAD_DAYS - 1)), loadEnd);
    const acuteMean = mean(acute);
    const chronicMean = mean(chronic);
    const hasLoad = loadEnd >= week && acute.length >= 5 && chronic.length >= MIN_LOAD_DAYS;

    weeks.push({
      week,
      ...(today <= saturday ? { partial: true } : {}),
      days: rec.length,
      recovery_pct: round(mean(nums(rec.map((r) => r.score?.recovery_score))), 0),
      hrv_ms: round(mean(hrv)),
      hrv_cv_pct: round(cv(hrv), 0),
      rhr_bpm: round(mean(nums(rec.map((r) => r.score?.resting_heart_rate)))),
      resp_rate: round(mean(nums(slept.map((s) => s.score?.respiratory_rate)))),
      sleep_h: round(mean(hours.map((h) => h.total))),
      sleep_shortfall_h: round(mean(hours.map((h) => h.shortfall))),
      sleep_performance_pct: round(mean(nums(slept.map((s) => s.score?.sleep_performance_percentage))), 0),
      sleep_consistency_pct: round(mean(nums(slept.map((s) => s.score?.sleep_consistency_percentage))), 0),
      deep_pct: round(share("deep"), 0),
      rem_pct: round(share("rem"), 0),
      strain: round(mean(strainBetween(week, saturday))),
      load_ratio: hasLoad && acuteMean !== null && chronicMean ? round(acuteMean / chronicMean, 2) : null,
      steps: round(mean(nums(finished.filter((c) => inWeek(cycleDay.get(c.id))).map((c) => c.step_count))), 0),
      workouts: moved.length,
      strength_min: Math.round(strengthMin),
      zone1_3_min: Math.round(zones("one", "two", "three")),
      zone4_5_min: Math.round(zones("four", "five")),
    });
  }
  return { weeks, truncated };
}
