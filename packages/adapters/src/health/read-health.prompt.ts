import type { HealthMetric } from "@rakazo/contracts";
import { DAY_MS, wallClock } from "@rakazo/core";
import type {
  HealthCoverage,
  StoredHealth,
  StoredSeries,
  StoredSleepNight,
  StoredWorkout,
} from "./health-store.js";

export const HEALTH_UNAVAILABLE = { error: "Health data is not available in this run." };
export const NO_HEALTH_PHONE = {
  error:
    'No paired iPhone lets bots read Apple Health. Ask the user to turn on "Let bots read Apple Health" in Rakazo\'s settings on their iPhone.',
};
export const HEALTH_BOT_NOT_ALLOWED = {
  error:
    "The user has not let this bot read their Apple Health data. They can allow it under Apple Health in Rakazo's settings.",
};

/** Why a read just now did not come from the phone, when the run asked it first. */
export type LivePhoneRead =
  | "none"
  | "refreshed"
  | "permission_required"
  | "locked"
  | "unavailable"
  | "no_answer";

const LIVE_NOTES: Partial<Record<LivePhoneRead, string>> = {
  permission_required:
    'Apple Health access was never allowed for Rakazo on the iPhone, so this is the synced copy. The user can turn on "Let bots read Apple Health" in Rakazo\'s settings on the phone.',
  locked:
    "The iPhone is locked, and Health data cannot be read until it is unlocked. This is the synced copy.",
  unavailable: "The iPhone could not read Health data just now. This is the synced copy.",
  no_answer:
    "The iPhone did not answer just now (Rakazo must be open on it for a fresh read). This is the synced copy.",
};

const POUNDS_PER_KILOGRAM = 2.204_622_6;
/** Up to this many days are listed one by one; longer periods are listed by week. */
const MAX_LISTED_DAYS = 31;
const MAX_LISTED_WORKOUTS = 20;
const MAX_NAME_CHARS = 60;

/** Decimal places worth quoting per unit; anything else gets one. */
const DIGITS: Record<string, number> = { steps: 0, kcal: 0, km: 2 };

type Period = { from: string; through: string; days: number; timeZone: string };

function round(value: number, digits: number) {
  const factor = 10 ** digits;
  return Math.round(value * factor) / factor;
}

function mean(values: readonly number[]) {
  return values.reduce((sum, value) => sum + value, 0) / values.length;
}

function sum(values: readonly number[]) {
  return values.reduce((total, value) => total + value, 0);
}

function duration(minutes: number) {
  const whole = Math.round(minutes);
  return `${Math.floor(whole / 60)}h ${String(whole % 60).padStart(2, "0")}m`;
}

function signed(text: string, value: number) {
  return value > 0 ? `+${text}` : text;
}

/** A name another app chose, on one line and short: it is untrusted text. */
function name(text: string) {
  const clean = [...text]
    .map((char) => (char < " " || char === "\u007f" ? " " : char))
    .join("")
    .replace(/\s+/g, " ")
    .trim();
  return clean.length > MAX_NAME_CHARS ? `${clean.slice(0, MAX_NAME_CHARS)}…` : clean;
}

function localMinute(instant: Date, timeZone: string) {
  return wallClock(instant, timeZone).slice(0, 16).replace("T", " ");
}

function ago(instant: Date, now: Date) {
  const minutes = Math.max(0, Math.round((now.getTime() - instant.getTime()) / 60_000));
  if (minutes < 2) return "just now";
  if (minutes < 120) return `${minutes} minutes ago`;
  const hours = Math.round(minutes / 60);
  return hours < 48 ? `${hours} hours ago` : `${Math.round(hours / 24)} days ago`;
}

function addDays(date: string, days: number) {
  return new Date(Date.parse(`${date}T00:00:00Z`) + days * DAY_MS).toISOString().slice(0, 10);
}

/** First half against second half, split at the middle of the period by date. */
function halves<T extends { date: string }>(
  items: readonly T[],
  period: Period,
  value: (item: T) => number,
) {
  const middle = addDays(period.from, Math.floor(period.days / 2));
  const first = items.filter((item) => item.date < middle).map(value);
  const second = items.filter((item) => item.date >= middle).map(value);
  return first.length >= 2 && second.length >= 2
    ? { first: mean(first), second: mean(second) }
    : undefined;
}

/** One line per day for a short period, otherwise one per week with data, from the first day. */
function listed<T extends { date: string }>(
  items: readonly T[],
  period: Period,
  one: (item: T) => string,
  week: (items: readonly T[]) => string,
): { daily: string[] } | { weekly: string[] } {
  if (period.days <= MAX_LISTED_DAYS)
    return { daily: items.map((item) => `${item.date} ${one(item)}`) };
  const weekly: string[] = [];
  for (let start = period.from; start <= period.through; start = addDays(start, 7)) {
    const next = addDays(start, 7);
    const inWeek = items.filter((item) => item.date >= start && item.date < next);
    if (inWeek.length) weekly.push(`week of ${start}: ${week(inWeek)}`);
  }
  return { weekly };
}

const label = (metric: HealthMetric) => metric.replaceAll("_", " ");

/**
 * How the stored days relate to the period: never uploaded, uploaded for other days only, or
 * uploaded with the parts of the period the uploads did not reach.
 */
function freshness(coverage: HealthCoverage | null, period: Period, now: Date) {
  if (!coverage)
    return {
      held: false as const,
      status:
        "Not synced yet, so this is unknown, not zero. The iPhone uploads it while Rakazo is open on it.",
    };
  const synced = {
    syncedAt: `${localMinute(coverage.syncedAt, period.timeZone)} (${ago(coverage.syncedAt, now)})`,
    ...(coverage.latestSampleAt
      ? { latestHealthSample: localMinute(coverage.latestSampleAt, period.timeZone) }
      : {}),
  };
  const range = `${coverage.coveredFrom} to ${coverage.coveredThrough}`;
  if (coverage.coveredThrough < period.from || coverage.coveredFrom > period.through)
    return {
      held: false as const,
      status: `Not synced for this period yet, so it is unknown, not zero. Synced days: ${range}.`,
      ...synced,
    };
  const missing = [
    coverage.coveredFrom > period.from ? `before ${coverage.coveredFrom}` : "",
    coverage.coveredThrough < period.through ? `after ${coverage.coveredThrough}` : "",
  ].filter(Boolean);
  return {
    held: true as const,
    ...synced,
    ...(missing.length
      ? { notSynced: `Days ${missing.join(" and ")} are not synced yet: unknown, not zero.` }
      : {}),
  };
}

function quantity(unit: string) {
  const digits = DIGITS[unit] ?? 1;
  return (value: number) =>
    unit === "kg"
      ? `${round(value, 1)} kg (${round(value * POUNDS_PER_KILOGRAM, 1)} lb)`
      : `${round(value, digits)} ${unit}`;
}

function discreteSummary(series: Extract<StoredSeries, { kind: "discrete" }>, period: Period) {
  const { days, unit } = series;
  const show = quantity(unit);
  const bare = (value: number) => String(round(value, DIGITS[unit] ?? 1));
  const lowest = days.reduce((low, day) => (day.min < low.min ? day : low));
  const highest = days.reduce((high, day) => (day.max > high.max ? day : high));
  const latest = days.at(-1)!;
  const split = halves(days, period, (day) => day.average);
  return {
    daysWithData: `${days.length} of ${period.days}`,
    average: show(mean(days.map((day) => day.average))),
    lowest: `${show(lowest.min)} on ${lowest.date}`,
    highest: `${show(highest.max)} on ${highest.date}`,
    latest: `${show(latest.last)} on ${latest.date}`,
    ...(split
      ? {
          change: `first half average ${show(split.first)}, second half ${show(split.second)}, change ${signed(show(split.second - split.first), split.second - split.first)}`,
        }
      : {}),
    ...listed(
      days,
      period,
      (day) => bare(day.average),
      (week) => `average ${bare(mean(week.map((day) => day.average)))} over ${week.length} days`,
    ),
  };
}

function cumulativeSummary(series: Extract<StoredSeries, { kind: "cumulative" }>, period: Period) {
  const { days, unit } = series;
  const show = quantity(unit);
  const bare = (value: number) => String(round(value, DIGITS[unit] ?? 1));
  const best = days.reduce((high, day) => (day.total > high.total ? day : high));
  const latest = days.at(-1)!;
  const split = halves(days, period, (day) => day.total);
  return {
    daysWithData: `${days.length} of ${period.days}`,
    total: show(sum(days.map((day) => day.total))),
    dailyAverage: `${show(mean(days.map((day) => day.total)))} over the ${days.length} days with data`,
    bestDay: `${show(best.total)} on ${best.date}`,
    latest: `${show(latest.total)} on ${latest.date}${latest.date === period.through ? " (today so far, as of the sync)" : ""}`,
    ...(split
      ? {
          change: `first half daily average ${show(split.first)}, second half ${show(split.second)}, change ${signed(show(split.second - split.first), split.second - split.first)}`,
        }
      : {}),
    ...listed(
      days,
      period,
      (day) => bare(day.total),
      (week) =>
        `total ${bare(sum(week.map((day) => day.total)))}, daily average ${bare(mean(week.map((day) => day.total)))} over ${week.length} days`,
    ),
  };
}

function stages(night: StoredSleepNight) {
  return [
    night.deepMinutes === null ? "" : `deep ${duration(night.deepMinutes)}`,
    night.coreMinutes === null ? "" : `core ${duration(night.coreMinutes)}`,
    night.remMinutes === null ? "" : `REM ${duration(night.remMinutes)}`,
    night.awakeMinutes === null ? "" : `awake ${duration(night.awakeMinutes)}`,
  ].filter(Boolean);
}

function sleepSummary(nights: readonly StoredSleepNight[], period: Period) {
  const shortest = nights.reduce((low, night) =>
    night.asleepMinutes < low.asleepMinutes ? night : low,
  );
  const longest = nights.reduce((high, night) =>
    night.asleepMinutes > high.asleepMinutes ? night : high,
  );
  const staged = nights.filter((night) => night.deepMinutes !== null);
  const split = halves(nights, period, (night) => night.asleepMinutes);
  const stageAverage = (pick: (night: StoredSleepNight) => number | null) =>
    duration(mean(staged.map((night) => pick(night) ?? 0)));
  const clock = (instant: Date) => localMinute(instant, period.timeZone).slice(11);
  return {
    nightsWithData: `${nights.length} of ${period.days}`,
    averageAsleep: duration(mean(nights.map((night) => night.asleepMinutes))),
    ...(staged.length
      ? {
          averageStages: `deep ${stageAverage((night) => night.deepMinutes)}, core ${stageAverage((night) => night.coreMinutes)}, REM ${stageAverage((night) => night.remMinutes)} over ${staged.length} nights with stages`,
        }
      : {}),
    shortest: `${duration(shortest.asleepMinutes)} on ${shortest.date}`,
    longest: `${duration(longest.asleepMinutes)} on ${longest.date}`,
    ...(split
      ? {
          change: `first half average ${duration(split.first)}, second half ${duration(split.second)}`,
        }
      : {}),
    ...listed(
      nights,
      period,
      (night) => {
        const detail = [`asleep ${duration(night.asleepMinutes)}`, ...stages(night)];
        if (night.inBedMinutes !== null) detail.push(`in bed ${duration(night.inBedMinutes)}`);
        return `${clock(night.start)} to ${clock(night.end)}, ${detail.join(", ")} (${name(night.source)})`;
      },
      (week) =>
        `average asleep ${duration(mean(week.map((night) => night.asleepMinutes)))} over ${week.length} nights`,
    ),
  };
}

function workoutSummary(workouts: readonly StoredWorkout[], period: Period) {
  const byActivity = new Map<string, { count: number; minutes: number }>();
  for (const workout of workouts) {
    const activity = name(workout.activity);
    const entry = byActivity.get(activity) ?? { count: 0, minutes: 0 };
    byActivity.set(activity, {
      count: entry.count + 1,
      minutes: entry.minutes + workout.durationMinutes,
    });
  }
  const total = (pick: (workout: StoredWorkout) => number | null) =>
    sum(workouts.map((workout) => pick(workout) ?? 0));
  const energy = total((workout) => workout.energyKcal);
  const distance = total((workout) => workout.distanceKm);
  const newestFirst = [...workouts].reverse();
  return {
    count: workouts.length,
    totalDuration: duration(total((workout) => workout.durationMinutes)),
    ...(energy > 0 ? { totalEnergy: `${round(energy, 0)} kcal` } : {}),
    ...(distance > 0 ? { totalDistance: `${round(distance, 2)} km` } : {}),
    byActivity: [...byActivity]
      .sort(([, a], [, b]) => b.count - a.count)
      .map(([activity, entry]) => `${activity}: ${entry.count} (${duration(entry.minutes)})`),
    newestFirst: newestFirst.slice(0, MAX_LISTED_WORKOUTS).map((workout) => {
      const detail = [
        duration(workout.durationMinutes),
        workout.distanceKm === null ? "" : `${round(workout.distanceKm, 2)} km`,
        workout.energyKcal === null ? "" : `${round(workout.energyKcal, 0)} kcal`,
        workout.averageHeartRate === null
          ? ""
          : `average heart rate ${round(workout.averageHeartRate, 0)} bpm`,
      ].filter(Boolean);
      return `${localMinute(workout.start, period.timeZone)} ${name(workout.activity)}: ${detail.join(", ")} (${name(workout.source)})`;
    }),
    ...(workouts.length > MAX_LISTED_WORKOUTS
      ? { notListed: `${workouts.length - MAX_LISTED_WORKOUTS} earlier workouts` }
      : {}),
  };
}

function seriesSummary(series: StoredSeries, period: Period) {
  switch (series.kind) {
    case "discrete":
      return series.days.length ? discreteSummary(series, period) : undefined;
    case "cumulative":
      return series.days.length ? cumulativeSummary(series, period) : undefined;
    case "sleep":
      return series.nights.length ? sleepSummary(series.nights, period) : undefined;
    case "workouts":
      return series.workouts.length ? workoutSummary(series.workouts, period) : undefined;
  }
}

/** Whether an answer built from this holds any of the user's values, not only what is missing. */
export function holdsHealthValues(stored: StoredHealth): boolean {
  return stored.metrics.some(({ series }) => {
    switch (series.kind) {
      case "sleep":
        return series.nights.length > 0;
      case "workouts":
        return series.workouts.length > 0;
      default:
        return series.days.length > 0;
    }
  });
}

/**
 * What the run sees for a Health read: each metric's figures with the arithmetic already done, so
 * a small model quotes them instead of computing, and how fresh they are. A metric that never
 * synced says so, which is not the same as one that synced with no samples.
 */
export function healthAnswerForModel(
  stored: StoredHealth,
  options: { now: Date; live: LivePhoneRead },
) {
  const period: Period = {
    from: stored.from,
    through: stored.through,
    days: Math.round((Date.parse(stored.through) - Date.parse(stored.from)) / DAY_MS) + 1,
    timeZone: stored.timeZone,
  };
  const liveNote = LIVE_NOTES[options.live];
  return {
    period: `${period.from} to ${period.through} (${period.days} days), ${period.timeZone}`,
    ...(liveNote ? { phone: liveNote } : {}),
    ...Object.fromEntries(
      stored.metrics.map(({ metric, coverage, series }) => {
        const { held, ...fresh } = freshness(coverage, period, options.now);
        if (!held) return [metric, fresh];
        const summary = seriesSummary(series, period);
        return [
          metric,
          summary
            ? { ...summary, ...fresh }
            : {
                status: `Synced, and Health has no ${label(metric)} in these days. Health access for it may also be off on the phone.`,
                ...fresh,
              },
        ];
      }),
    ),
  };
}
