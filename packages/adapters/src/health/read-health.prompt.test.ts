import type { HealthMetric } from "@rakazo/contracts";
import { describe, expect, it } from "vitest";
import type { HealthCoverage, StoredHealth, StoredSeries } from "./health-store.js";
import { healthAnswerForModel, holdsHealthValues } from "./read-health.prompt.js";

const NOW = new Date("2026-03-08T17:30:00Z");
const covered: HealthCoverage = {
  coveredFrom: "2026-01-01",
  coveredThrough: "2026-03-08",
  syncedAt: new Date("2026-03-08T15:00:00Z"),
  latestSampleAt: new Date("2026-03-08T14:40:00Z"),
};

function answer(
  metric: HealthMetric,
  series: StoredSeries,
  {
    coverage = covered,
    from = "2026-03-01",
  }: { coverage?: HealthCoverage | null; from?: string } = {},
) {
  const stored: StoredHealth = {
    from,
    through: "2026-03-08",
    timeZone: "America/Los_Angeles",
    metrics: [{ metric, coverage, series }],
  };
  const result: Record<string, unknown> = healthAnswerForModel(stored, { now: NOW, live: "none" });
  return { result, summary: result[metric] as Record<string, unknown>, stored };
}

const reading = (date: string, value: number) => ({
  date,
  average: value,
  min: value - 1,
  max: value + 1,
  last: value,
});

const night = (date: string, asleepMinutes: number, deepMinutes: number | null = null) => ({
  date,
  start: new Date(`${date}T07:00:00Z`),
  end: new Date(`${date}T15:00:00Z`),
  asleepMinutes,
  inBedMinutes: null,
  deepMinutes,
  coreMinutes: deepMinutes === null ? null : asleepMinutes - deepMinutes - 60,
  remMinutes: deepMinutes === null ? null : 60,
  awakeMinutes: null,
  source: "Synthetic Watch",
});

describe("healthAnswerForModel", () => {
  it("does a discrete metric's arithmetic and says how fresh it is", () => {
    const { result, summary } = answer("resting_heart_rate", {
      kind: "discrete",
      unit: "bpm",
      days: [
        reading("2026-03-01", 60),
        reading("2026-03-02", 58),
        reading("2026-03-06", 54),
        reading("2026-03-07", 52),
      ],
    });
    expect(result.period).toBe("2026-03-01 to 2026-03-08 (8 days), America/Los_Angeles");
    expect(summary).toEqual({
      daysWithData: "4 of 8",
      average: "56 bpm",
      lowest: "51 bpm on 2026-03-07",
      highest: "61 bpm on 2026-03-01",
      latest: "52 bpm on 2026-03-07",
      change: "first half average 59 bpm, second half 53 bpm, change -6 bpm",
      daily: ["2026-03-01 60", "2026-03-02 58", "2026-03-06 54", "2026-03-07 52"],
      syncedAt: "2026-03-08 08:00 (3 hours ago)",
      latestHealthSample: "2026-03-08 07:40",
    });
  });

  it("reports weight in both units and no change from one reading", () => {
    const { summary } = answer("body_mass", {
      kind: "discrete",
      unit: "kg",
      days: [reading("2026-03-08", 70)],
    });
    expect(summary).toMatchObject({ latest: "70 kg (154.3 lb) on 2026-03-08" });
    expect(summary).not.toHaveProperty("change");
  });

  it("totals a cumulative metric and averages it over the days with data", () => {
    const { summary } = answer("steps", {
      kind: "cumulative",
      unit: "steps",
      days: [
        { date: "2026-03-01", total: 4000 },
        { date: "2026-03-02", total: 6000 },
        { date: "2026-03-07", total: 12_000.4 },
        { date: "2026-03-08", total: 2000 },
      ],
    });
    expect(summary).toMatchObject({
      daysWithData: "4 of 8",
      total: "24000 steps",
      dailyAverage: "6000 steps over the 4 days with data",
      bestDay: "12000 steps on 2026-03-07",
      latest: "2000 steps on 2026-03-08 (today so far, as of the sync)",
      change: "first half daily average 5000 steps, second half 7000 steps, change +2000 steps",
      daily: ["2026-03-01 4000", "2026-03-02 6000", "2026-03-07 12000", "2026-03-08 2000"],
    });
  });

  it("lists a long period by week instead of by day", () => {
    const days = Array.from({ length: 40 }, (_, index) => ({
      date: new Date(Date.UTC(2026, 0, 28 + index)).toISOString().slice(0, 10),
      total: 1000 * (index < 7 ? 1 : 2),
    }));
    const { summary } = answer(
      "steps",
      { kind: "cumulative", unit: "steps", days },
      { from: "2026-01-28" },
    );
    expect(summary).not.toHaveProperty("daily");
    expect(summary.weekly).toHaveLength(6);
    expect((summary.weekly as string[])[0]).toBe(
      "week of 2026-01-28: total 7000, daily average 1000 over 7 days",
    );
    expect((summary.weekly as string[]).at(-1)).toBe(
      "week of 2026-03-04: total 10000, daily average 2000 over 5 days",
    );
  });

  it("summarizes sleep per night in the phone's time zone, with stages when recorded", () => {
    const { summary } = answer("sleep", {
      kind: "sleep",
      nights: [night("2026-03-07", 420), night("2026-03-08", 480, 90)],
    });
    expect(summary).toMatchObject({
      nightsWithData: "2 of 8",
      averageAsleep: "7h 30m",
      averageStages: "deep 1h 30m, core 5h 30m, REM 1h 00m over 1 nights with stages",
      shortest: "7h 00m on 2026-03-07",
      longest: "8h 00m on 2026-03-08",
      daily: [
        "2026-03-07 23:00 to 07:00, asleep 7h 00m (Synthetic Watch)",
        "2026-03-08 23:00 to 08:00, asleep 8h 00m, deep 1h 30m, core 5h 30m, REM 1h 00m (Synthetic Watch)",
      ],
    });
  });

  it("counts workouts by activity and bounds the list", () => {
    const workouts = Array.from({ length: 23 }, (_, index) => ({
      date: "2026-03-05",
      start: new Date(Date.UTC(2026, 2, 5, 16, index)),
      activity: index < 20 ? "running" : "yoga",
      durationMinutes: 30,
      energyKcal: index === 22 ? 200 : null,
      distanceKm: index === 22 ? null : 5,
      averageHeartRate: index === 22 ? 98.6 : null,
      source: "Synthetic\nWatch",
    }));
    const { summary } = answer("workouts", { kind: "workouts", workouts });
    expect(summary).toMatchObject({
      count: 23,
      totalDuration: "11h 30m",
      totalEnergy: "200 kcal",
      totalDistance: "110 km",
      byActivity: ["running: 20 (10h 00m)", "yoga: 3 (1h 30m)"],
      notListed: "3 earlier workouts",
    });
    const listed = summary.newestFirst as string[];
    expect(listed).toHaveLength(20);
    expect(listed[0]).toBe(
      "2026-03-05 08:22 yoga: 0h 30m, 200 kcal, average heart rate 99 bpm (Synthetic Watch)",
    );
  });

  it("tells never synced, not synced for the period, and synced without samples apart", () => {
    const empty: StoredSeries = { kind: "discrete", unit: "ms", days: [] };
    const never = answer("heart_rate_variability", empty, { coverage: null });
    expect(never.summary.status).toMatch(/^Not synced yet/);
    expect(never.summary).not.toHaveProperty("syncedAt");

    const elsewhere = answer("heart_rate_variability", empty, {
      coverage: { ...covered, coveredFrom: "2026-01-01", coveredThrough: "2026-02-10" },
    });
    expect(elsewhere.summary.status).toBe(
      "Not synced for this period yet, so it is unknown, not zero. Synced days: 2026-01-01 to 2026-02-10.",
    );

    const none = answer("heart_rate_variability", empty);
    expect(none.summary.status).toMatch(/^Synced, and Health has no heart rate variability/);
    expect(none.summary.syncedAt).toBe("2026-03-08 08:00 (3 hours ago)");
    for (const { stored } of [never, elsewhere, none])
      expect(holdsHealthValues(stored)).toBe(false);
  });

  it("names the days of the period the phone has not uploaded", () => {
    const { summary, stored } = answer(
      "steps",
      { kind: "cumulative", unit: "steps", days: [{ date: "2026-03-05", total: 5000 }] },
      { coverage: { ...covered, coveredFrom: "2026-03-04", coveredThrough: "2026-03-06" } },
    );
    expect(summary.notSynced).toBe(
      "Days before 2026-03-04 and after 2026-03-06 are not synced yet: unknown, not zero.",
    );
    expect(holdsHealthValues(stored)).toBe(true);
  });

  it("says when the phone was asked and could not give a fresh read", () => {
    const stored: StoredHealth = {
      from: "2026-03-08",
      through: "2026-03-08",
      timeZone: "UTC",
      metrics: [],
    };
    expect(healthAnswerForModel(stored, { now: NOW, live: "locked" }).phone).toMatch(/locked/);
    expect(healthAnswerForModel(stored, { now: NOW, live: "refreshed" })).not.toHaveProperty(
      "phone",
    );
  });
});
