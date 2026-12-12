import type { HealthSleepNight, HealthSleepSample } from "@rakazo/contracts";
import { wallClock } from "../primitives/time.js";

type SleepValue = HealthSleepSample["value"];
type Span = { start: number; end: number; value: SleepValue; source: string };

const MINUTE = 60_000;
const SESSION_GAP = 60 * MINUTE;
const DAY = 24 * 60 * MINUTE;
const ASLEEP = new Set<SleepValue>(["asleepUnspecified", "asleepCore", "asleepDeep", "asleepREM"]);

/** Each optional field, from the samples of one value. Present only when the source recorded it. */
const PARTS = [
  ["inBedMinutes", "inBed"],
  ["deepMinutes", "asleepDeep"],
  ["coreMinutes", "asleepCore"],
  ["remMinutes", "asleepREM"],
  ["awakeMinutes", "awake"],
] as const;

/** `ms` in `timeZone`: its local date, and the instant written with that zone's offset. */
function localTime(ms: number, timeZone: string): { date: string; iso: string } {
  const wall = wallClock(new Date(ms), timeZone);
  const offset = Math.round((Date.parse(`${wall}Z`) - ms) / MINUTE);
  const pad = (value: number) => String(value).padStart(2, "0");
  const hours = pad(Math.floor(Math.abs(offset) / 60));
  return {
    date: wall.slice(0, 10),
    iso: `${wall}${offset < 0 ? "-" : "+"}${hours}:${pad(Math.abs(offset) % 60)}`,
  };
}

/** Minutes covered by the samples, so overlapping samples count once. */
function unionMinutes(samples: Span[]): number {
  let total = 0;
  let covered = Number.NEGATIVE_INFINITY;
  for (const sample of [...samples].sort((a, b) => a.start - b.start)) {
    total += Math.max(0, sample.end - Math.max(sample.start, covered));
    covered = Math.max(covered, sample.end);
  }
  return total / MINUTE;
}

/** One source's samples, joined while each starts within an hour of the last one ending. */
function sessions(samples: Span[]): Span[][] {
  const found: { end: number; samples: Span[] }[] = [];
  for (const sample of [...samples].sort((a, b) => a.start - b.start)) {
    const last = found.at(-1);
    if (last && sample.start - last.end < SESSION_GAP) {
      last.samples.push(sample);
      last.end = Math.max(last.end, sample.end);
    } else {
      found.push({ end: sample.end, samples: [sample] });
    }
  }
  return found.map((session) => session.samples);
}

function night(session: Span[], timeZone: string): HealthSleepNight | null {
  const start = Math.min(...session.map((sample) => sample.start));
  const end = Math.max(...session.map((sample) => sample.end));
  const asleepMinutes = Math.round(
    unionMinutes(session.filter((sample) => ASLEEP.has(sample.value))),
  );
  if (asleepMinutes === 0 || end - start > DAY) return null;
  const ended = localTime(end, timeZone);
  const result: HealthSleepNight = {
    date: ended.date,
    start: localTime(start, timeZone).iso,
    end: ended.iso,
    asleepMinutes,
    source: session[0]?.source ?? "",
  };
  for (const [field, value] of PARTS) {
    const matching = session.filter((sample) => sample.value === value);
    if (matching.length > 0) result[field] = Math.round(unionMinutes(matching));
  }
  return result;
}

const staged = (night: HealthSleepNight) =>
  night.deepMinutes !== undefined ||
  night.coreMinutes !== undefined ||
  night.remMinutes !== undefined;

/**
 * One night per local date from `from` through `through`, each from a single source: sources
 * record the same sleep, so adding them would count it twice. A source's main sleep wins over its
 * naps, and a source that recorded stages wins over one that did not.
 */
export function sleepNights(
  samples: readonly HealthSleepSample[],
  { from, through, timeZone }: { from: string; through: string; timeZone: string },
): HealthSleepNight[] {
  const bySource = new Map<string, Span[]>();
  for (const sample of samples) {
    const span = {
      start: Date.parse(sample.start),
      end: Date.parse(sample.end),
      value: sample.value,
      source: sample.source,
    };
    const list = bySource.get(sample.sourceId);
    if (list) list.push(span);
    else bySource.set(sample.sourceId, [span]);
  }
  const byDate = new Map<string, HealthSleepNight>();
  for (const sourceSamples of bySource.values()) {
    const longest = new Map<string, HealthSleepNight>();
    for (const session of sessions(sourceSamples)) {
      const found = night(session, timeZone);
      if (!found || found.date < from || found.date > through) continue;
      const kept = longest.get(found.date);
      if (!kept || found.asleepMinutes > kept.asleepMinutes) longest.set(found.date, found);
    }
    for (const found of longest.values()) {
      const kept = byDate.get(found.date);
      const better =
        !kept ||
        (staged(found) === staged(kept) ? found.asleepMinutes > kept.asleepMinutes : staged(found));
      if (better) byDate.set(found.date, found);
    }
  }
  return [...byDate.values()].sort((a, b) => a.date.localeCompare(b.date));
}
