import type { HealthMetric, HealthSnapshot } from "@rakazo/contracts";
import { MAX_HEALTH_DAYS } from "@rakazo/contracts";
import { wallClock } from "@rakazo/core";

const DAY_MS = 86_400_000;

/** How far back the first sync reaches, in windows of MAX_HEALTH_DAYS, newest first. */
export const BACKFILL_DAYS = 730;
/** Each sync uploads again from a week before what the server has, for late or corrected writes. */
const LOOKBACK_DAYS = 7;
/** A whole window is uploaded again monthly, which also clears older edits and deletions. */
const FULL_EVERY_MS = 30 * DAY_MS;
const THROTTLE_MS = 15 * 60_000;
const MAX_BACKOFF_MS = 4 * 3_600_000;

/** The local days of one metric the server holds from this phone, as one unbroken stretch. */
type HealthCoverage = { from: string; through: string; fullAt?: string };

/** What the phone has synced, as the native module keeps it for the app and background delivery. */
export type HealthSyncState = {
  /** The phone shares Health and the module has a server and session to upload with. */
  configured: boolean;
  coverage: Partial<Record<HealthMetric, HealthCoverage>>;
  /** A sync could not run (locked, offline, signed out) and the next chance runs one. */
  owed: boolean;
  /** The server refused an upload: this phone no longer shares Health there. */
  stopped: boolean;
  syncedAt?: string;
  /** HealthKit accepted background delivery for at least one type. */
  background: boolean;
  /** The server's count of deletions of the stored copy when this coverage was committed. */
  generation?: number;
};

/** One upload: local days `from` through `through` of `metrics`. */
export type SyncWindow = { metrics: HealthMetric[]; from: string; through: string; full: boolean };

export function localDate(at: Date, timeZone: string): string {
  return wallClock(at, timeZone).slice(0, 10);
}

/** Dates are labels, so their arithmetic runs in UTC where every day is 24 hours. */
export function addDays(date: string, days: number): string {
  return new Date(Date.parse(`${date}T00:00:00Z`) + days * DAY_MS).toISOString().slice(0, 10);
}

const later = (a: string, b: string) => (a > b ? a : b);
const earlier = (a: string, b: string) => (a < b ? a : b);

/**
 * Every upload one sync makes, most useful first: each metric's recent days, then its history 92
 * days at a time back two years, or to the date the user limited Health to (`floors`). Each
 * window assumes the ones before it were accepted, so a run stops at the first that is not and
 * the next run plans again from what was committed.
 */
export function planHealthSync({
  metrics,
  coverage,
  floors,
  today,
  now,
}: {
  metrics: readonly HealthMetric[];
  coverage: HealthSyncState["coverage"];
  floors: Partial<Record<HealthMetric, string>>;
  today: string;
  now: number;
}): SyncWindow[] {
  const windows = new Map<string, SyncWindow>();
  const add = (metric: HealthMetric, from: string, through: string, full: boolean) => {
    const key = `${from}/${through}/${full}`;
    const window = windows.get(key);
    if (window) window.metrics.push(metric);
    else windows.set(key, { metrics: [metric], from, through, full });
  };
  for (const metric of metrics) {
    const floor = later(addDays(today, 1 - BACKFILL_DAYS), floors[metric] ?? "");
    if (floor > today) continue;
    const windowStart = later(addDays(today, 1 - MAX_HEALTH_DAYS), floor);
    const old = coverage[metric];
    // A clock moved back a day (flying west) must not start after today.
    const lookback = old ? earlier(addDays(old.through, -LOOKBACK_DAYS), today) : undefined;
    const full =
      lookback === undefined ||
      lookback < windowStart ||
      !old?.fullAt ||
      now - Date.parse(old.fullAt) >= FULL_EVERY_MS;
    const from = full || lookback === undefined ? windowStart : lookback;
    add(metric, from, today, full);
    // History continues below what the server holds once this window is in; a phone away
    // longer than a window starts its stretch over at this window.
    const joined = old !== undefined && old.through >= addDays(from, -1);
    let oldest = joined ? earlier(from, old.from) : from;
    while (oldest > floor) {
      const start = later(addDays(oldest, -MAX_HEALTH_DAYS), floor);
      add(metric, start, addDays(oldest, -1), false);
      oldest = start;
    }
  }
  return [...windows.values()].sort(
    (a, b) => b.through.localeCompare(a.through) || b.from.localeCompare(a.from),
  );
}

/** What one sync run ends with. */
export type HealthSyncOutcome =
  | { status: "off" | "synced" | "stopped" | "locked" }
  | { status: "failed"; error: unknown };

/** The native module and the server, as a sync run uses them. */
export type HealthSyncPort = {
  state(): Promise<HealthSyncState>;
  floors(metrics: readonly HealthMetric[]): Promise<Partial<Record<HealthMetric, string>>>;
  /** Throws an error `isLocked` recognizes while Health is encrypted. */
  read(window: SyncWindow): Promise<HealthSnapshot>;
  upload(snapshot: HealthSnapshot): Promise<{ accepted: boolean; generation?: number }>;
  /** Forgets every committed window: the server copy they were in was deleted. */
  forget(generation: number): Promise<void>;
  commit(window: SyncWindow): Promise<void>;
  owe(): Promise<void>;
  stop(): Promise<void>;
  isLocked(error: unknown): boolean;
};

/**
 * Uploads each planned window and commits it once the server accepts it, so what is committed is
 * always on the server. A refusal stops syncing; anything else leaves the sync owed. When the
 * server copy was deleted from the web or another phone, what this phone committed is no longer
 * there: it forgets that and plans again, which uploads the history once more.
 */
export async function runHealthSync(
  port: HealthSyncPort,
  metrics: readonly HealthMetric[],
  { now, timeZone }: { now: Date; timeZone: string },
): Promise<HealthSyncOutcome> {
  let state = await port.state();
  if (!state.configured) return { status: "off" };
  if (state.stopped) return { status: "stopped" };
  try {
    const floors = await port.floors(metrics);
    const plan = () =>
      planHealthSync({
        metrics,
        coverage: state.coverage,
        floors,
        today: localDate(now, timeZone),
        now: now.getTime(),
      });
    let windows = plan();
    for (let window = windows.shift(); window; window = windows.shift()) {
      const { accepted, generation } = await port.upload(await port.read(window));
      if (!accepted) {
        await port.stop();
        return { status: "stopped" };
      }
      // Read again: a delete on this phone while the upload was in flight moved the count, and
      // the copy this upload landed in may be the one it deleted.
      const deleted = generation !== undefined && generation !== (await port.state()).generation;
      if (deleted) await port.forget(generation);
      await port.commit(window);
      if (deleted) {
        state = await port.state();
        windows = plan();
      }
    }
    return { status: "synced" };
  } catch (error) {
    await port.owe();
    return port.isLocked(error) ? { status: "locked" } : { status: "failed", error };
  }
}

/**
 * Whether a trigger starts a sync. Coming to the foreground waits 15 minutes after the last
 * attempt, doubling with each failure in a row; a sync owed by a locked phone or background
 * delivery runs at once. Granting access and Sync now always run.
 */
export function syncDue(
  trigger: "foreground" | "granted" | "manual",
  { owed, lastAttemptAt, failures }: { owed: boolean; lastAttemptAt?: number; failures: number },
  now: number,
): boolean {
  if (trigger !== "foreground" || lastAttemptAt === undefined) return true;
  if (owed && failures === 0) return true;
  return now - lastAttemptAt >= Math.min(THROTTLE_MS * 2 ** failures, MAX_BACKOFF_MS);
}
