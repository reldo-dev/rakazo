import type { HealthMetric, HealthSnapshot } from "@rakazo/contracts";
import { HEALTH_METRICS, HealthMetric as HealthMetrics } from "@rakazo/contracts";
import { DAY_MS, sleepNights, validTimezoneOrUtc, wallClock } from "@rakazo/core";
import { Prisma, runAsSystemInTransaction } from "@rakazo/db";
import { advisoryLock } from "../locks/advisory-lock.js";
import { HEALTH_UNAVAILABLE } from "./read-health.prompt.js";
import { READ_HEALTH_TOOL } from "./read-health.tool-definition.js";

type Tx = Prisma.TransactionClient;

/** A local date as the DATE columns hold it. */
const day = (date: string) => new Date(`${date}T00:00:00.000Z`);
const isoDay = (date: Date) => date.toISOString().slice(0, 10);
const localDay = (instant: Date, timeZone: string) => wallClock(instant, timeZone).slice(0, 10);

/** The rows dated inside the snapshot's days, one per key: only those days are the snapshot's to say. */
function owned<T extends { date: string }>(
  rows: readonly T[],
  { from, through }: { from: string; through: string },
  key: (row: T) => string,
): T[] {
  const kept = new Map<string, T>();
  for (const row of rows) if (row.date >= from && row.date <= through) kept.set(key(row), row);
  return [...kept.values()];
}

/**
 * Health's newest sample of a metric after a snapshot. The snapshot decides for the days it
 * covers, so a newest sample that was deleted from Health stops being reported.
 */
function newestSample(stored: Date | null, read: string | undefined, snapshot: HealthSnapshot) {
  const incoming = read ? new Date(read) : null;
  if (!stored) return incoming;
  const date = localDay(stored, snapshot.timeZone);
  if (date >= snapshot.from && date <= snapshot.through) return incoming;
  return incoming && incoming > stored ? incoming : stored;
}

/**
 * Replaces what is stored for each metric the snapshot includes over its local days, in the
 * caller's transaction. The snapshot is the whole truth there: a stored day it leaves out is
 * deleted, and storing it again changes nothing. Values are never logged.
 */
export async function storeHealthSnapshot(
  tx: Tx,
  userId: string,
  snapshot: HealthSnapshot,
  now = new Date(),
): Promise<void> {
  const { from, through } = snapshot;
  if (from > through) return;
  const timeZone = validTimezoneOrUtc(snapshot.timeZone);
  // Two uploads for one user replace the same days, so they take turns.
  await advisoryLock(tx, "health_sync", userId);
  const dated = { gte: day(from), lte: day(through) };
  const states = new Map(
    (await tx.healthSyncState.findMany({ where: { userId } })).map((state) => [
      state.metric,
      state,
    ]),
  );
  for (const metric of HealthMetrics.options) {
    const series = snapshot.metrics[metric];
    if (!series) continue;
    if ("samples" in series) {
      const nights = sleepNights(series.samples, { from, through, timeZone });
      await tx.healthSleepNight.deleteMany({ where: { userId, date: dated } });
      await tx.healthSleepNight.createMany({
        data: nights.map(({ date, start, end, ...night }) => ({
          ...night,
          userId,
          date: day(date),
          startAt: new Date(start),
          endAt: new Date(end),
        })),
      });
    } else if ("workouts" in series) {
      const workouts = owned(series.workouts, snapshot, (workout) => workout.id);
      // A workout whose local date moved out of these days is still the same workout.
      await tx.healthWorkout.deleteMany({
        where: { userId, OR: [{ date: dated }, { id: { in: workouts.map(({ id }) => id) } }] },
      });
      await tx.healthWorkout.createMany({
        data: workouts.map(({ date, start, end, ...workout }) => ({
          ...workout,
          userId,
          date: day(date),
          startAt: new Date(start),
          endAt: new Date(end),
        })),
      });
    } else {
      await tx.healthDailyValue.deleteMany({ where: { userId, metric, date: dated } });
      const days: readonly (
        | { date: string; total: number }
        | { date: string; average: number; min: number; max: number; last: number }
      )[] = series.days;
      await tx.healthDailyValue.createMany({
        data: owned(days, snapshot, (row) => row.date).map((row) => ({
          ...row,
          userId,
          metric,
          date: day(row.date),
        })),
      });
    }
    const stored = states.get(metric);
    const covered = {
      coveredFrom: stored && stored.coveredFrom < dated.gte ? stored.coveredFrom : dated.gte,
      coveredThrough:
        stored && stored.coveredThrough > dated.lte ? stored.coveredThrough : dated.lte,
      syncedAt: now,
      latestSampleAt: newestSample(stored?.latestSampleAt ?? null, series.latestSampleAt, snapshot),
      timeZone,
    };
    await tx.healthSyncState.upsert({
      where: { userId_metric: { userId, metric } },
      create: { userId, metric, ...covered },
      update: covered,
    });
  }
}

/** The local days a metric was uploaded for, and how fresh that is. */
export type HealthCoverage = {
  coveredFrom: string;
  coveredThrough: string;
  syncedAt: Date;
  latestSampleAt: Date | null;
};

export type StoredSleepNight = {
  date: string;
  start: Date;
  end: Date;
  asleepMinutes: number;
  inBedMinutes: number | null;
  deepMinutes: number | null;
  coreMinutes: number | null;
  remMinutes: number | null;
  awakeMinutes: number | null;
  source: string;
};

export type StoredWorkout = {
  date: string;
  start: Date;
  activity: string;
  durationMinutes: number;
  energyKcal: number | null;
  distanceKm: number | null;
  averageHeartRate: number | null;
  source: string;
};

export type StoredSeries =
  | {
      kind: "discrete";
      unit: string;
      days: { date: string; average: number; min: number; max: number; last: number }[];
    }
  | { kind: "cumulative"; unit: string; days: { date: string; total: number }[] }
  | { kind: "sleep"; nights: StoredSleepNight[] }
  | { kind: "workouts"; workouts: StoredWorkout[] };

/** What is stored for some metrics over local days `from` through `through`, oldest first. */
export type StoredHealth = {
  from: string;
  through: string;
  timeZone: string;
  metrics: { metric: HealthMetric; coverage: HealthCoverage | null; series: StoredSeries }[];
};

/**
 * The user's stored Health data for the last `days` local days ending today, in the time zone of
 * their phone's last upload. A metric with no coverage never synced.
 */
export async function readStoredHealth(
  tx: Tx,
  userId: string,
  request: { metrics: readonly HealthMetric[]; days: number },
  now = new Date(),
): Promise<StoredHealth> {
  const states = await tx.healthSyncState.findMany({ where: { userId } });
  const newest = states.reduce<(typeof states)[number] | undefined>(
    (latest, state) => (latest && latest.syncedAt >= state.syncedAt ? latest : state),
    undefined,
  );
  const timeZone = newest?.timeZone ?? "UTC";
  const through = localDay(now, timeZone);
  const from = isoDay(new Date(day(through).getTime() - (request.days - 1) * DAY_MS));
  const dated = { gte: day(from), lte: day(through) };
  const metrics = [...new Set(request.metrics)];
  const daily = metrics.filter((metric) => "unit" in HEALTH_METRICS[metric]);
  const [values, nights, workouts] = await Promise.all([
    daily.length
      ? tx.healthDailyValue.findMany({
          where: { userId, metric: { in: daily }, date: dated },
          orderBy: { date: "asc" },
        })
      : [],
    metrics.includes("sleep")
      ? tx.healthSleepNight.findMany({ where: { userId, date: dated }, orderBy: { date: "asc" } })
      : [],
    metrics.includes("workouts")
      ? tx.healthWorkout.findMany({
          where: { userId, date: dated },
          orderBy: [{ startAt: "asc" }, { id: "asc" }],
        })
      : [],
  ]);
  const series = (metric: HealthMetric): StoredSeries => {
    const described = HEALTH_METRICS[metric];
    if (described.kind === "sleep")
      return {
        kind: "sleep",
        nights: nights.map(({ userId: _, date, startAt, endAt, ...night }) => ({
          ...night,
          date: isoDay(date),
          start: startAt,
          end: endAt,
        })),
      };
    if (described.kind === "workouts")
      return {
        kind: "workouts",
        workouts: workouts.map((workout) => ({
          date: isoDay(workout.date),
          start: workout.startAt,
          activity: workout.activity,
          durationMinutes: workout.durationMinutes,
          energyKcal: workout.energyKcal,
          distanceKm: workout.distanceKm,
          averageHeartRate: workout.averageHeartRate,
          source: workout.source,
        })),
      };
    const rows = values.filter((row) => row.metric === metric);
    return described.kind === "cumulative"
      ? {
          kind: "cumulative",
          unit: described.unit,
          days: rows.flatMap((row) =>
            row.total === null ? [] : [{ date: isoDay(row.date), total: row.total }],
          ),
        }
      : {
          kind: "discrete",
          unit: described.unit,
          days: rows.flatMap(({ date, average, min, max, last }) =>
            average === null || min === null || max === null || last === null
              ? []
              : [{ date: isoDay(date), average, min, max, last }],
          ),
        };
  };
  return {
    from,
    through,
    timeZone,
    metrics: metrics.map((metric) => {
      const state = states.find((candidate) => candidate.metric === metric);
      return {
        metric,
        coverage: state
          ? {
              coveredFrom: isoDay(state.coveredFrom),
              coveredThrough: isoDay(state.coveredThrough),
              syncedAt: state.syncedAt,
              latestSampleAt: state.latestSampleAt,
            }
          : null,
        series: series(metric),
      };
    }),
  };
}

/**
 * Deletes every stored Health value and sync state of the user, and the answers their runs kept.
 * Chats and the allow-list stay.
 * The generation moves on, which is how each of their phones learns that its uploads are gone.
 */
export async function deleteHealthData(tx: Tx, userId: string): Promise<void> {
  // After any upload in flight, so none lands behind the delete.
  await advisoryLock(tx, "health_sync", userId);
  await tx.healthDailyValue.deleteMany({ where: { userId } });
  await tx.healthSleepNight.deleteMany({ where: { userId } });
  await tx.healthWorkout.deleteMany({ where: { userId } });
  await tx.healthSyncState.deleteMany({ where: { userId } });
  // Each run keeps what read_health answered, to hand back if the call is replayed, in whichever
  // Space it ran. A replay after the delete reads what is stored then.
  await runAsSystemInTransaction(tx, "clear the Health answers kept with a user's runs", () =>
    tx.externalEffect.updateMany({
      where: { kind: READ_HEALTH_TOOL, run: { userId }, result: { not: Prisma.DbNull } },
      data: { result: HEALTH_UNAVAILABLE },
    }),
  );
  await tx.healthDataGeneration.upsert({
    where: { userId },
    create: { userId, generation: 1 },
    update: { generation: { increment: 1 } },
  });
}

/** How many times the user deleted their stored Health data. */
export async function healthDataGeneration(
  db: Pick<Tx, "healthDataGeneration">,
  userId: string,
): Promise<number> {
  return (await db.healthDataGeneration.findUnique({ where: { userId } }))?.generation ?? 0;
}
