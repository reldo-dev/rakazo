import * as z from "zod";

/**
 * Every metric Rakazo reads from Apple Health, with how Health aggregates it. Discrete metrics
 * keep a day's average, low, high and latest reading; cumulative ones keep the day's total.
 * Health merges overlapping sources (Watch, ring, scale) itself in both cases.
 */
export const HEALTH_METRICS = {
  sleep: { kind: "sleep" },
  workouts: { kind: "workouts" },
  steps: { kind: "cumulative", unit: "steps" },
  walking_running_distance: { kind: "cumulative", unit: "km" },
  active_energy: { kind: "cumulative", unit: "kcal" },
  basal_energy: { kind: "cumulative", unit: "kcal" },
  heart_rate: { kind: "discrete", unit: "bpm" },
  resting_heart_rate: { kind: "discrete", unit: "bpm" },
  heart_rate_variability: { kind: "discrete", unit: "ms" },
  respiratory_rate: { kind: "discrete", unit: "breaths/min" },
  oxygen_saturation: { kind: "discrete", unit: "%" },
  vo2_max: { kind: "discrete", unit: "mL/kg/min" },
  body_mass: { kind: "discrete", unit: "kg" },
  body_fat_percentage: { kind: "discrete", unit: "%" },
  lean_body_mass: { kind: "discrete", unit: "kg" },
} as const satisfies Record<
  string,
  { kind: "sleep" | "workouts" } | { kind: "discrete" | "cumulative"; unit: string }
>;

type Metrics = typeof HEALTH_METRICS;
export type HealthMetric = keyof Metrics;
export const HealthMetric = z.enum(
  Object.keys(HEALTH_METRICS) as [HealthMetric, ...HealthMetric[]],
);

/** About three months per read or upload; a longer history uploads in several windows. */
export const MAX_HEALTH_DAYS = 92;
const MAX_HEALTH_SOURCES = 10;
const MAX_WORKOUTS = 500;
const MAX_SLEEP_SAMPLES = 20_000;

const instant = z.iso.datetime({ offset: true });
const localDate = z.iso.date();
const sourceName = z.string().max(100);
const minutes = z
  .number()
  .min(0)
  .max(24 * 60);

/** When Health's newest sample of the metric was recorded, so freshness never means "uploaded". */
const seriesMeta = {
  sources: z.array(sourceName).max(MAX_HEALTH_SOURCES),
  latestSampleAt: instant.optional(),
};

/** Days without a sample are left out, never sent as zero. */
const HealthDiscreteSeries = z.strictObject({
  days: z
    .array(
      z.strictObject({
        date: localDate,
        average: z.number(),
        min: z.number(),
        max: z.number(),
        last: z.number(),
      }),
    )
    .max(MAX_HEALTH_DAYS),
  ...seriesMeta,
});

/** A day with no samples is left out; a day Health totals as zero is sent as zero. */
const HealthCumulativeSeries = z.strictObject({
  days: z.array(z.strictObject({ date: localDate, total: z.number().min(0) })).max(MAX_HEALTH_DAYS),
  ...seriesMeta,
});

/** One night from one source: sources are never added together, since they record the same sleep. */
export const HealthSleepNight = z.strictObject({
  /** The local date the sleep ended on. */
  date: localDate,
  start: instant,
  end: instant,
  asleepMinutes: minutes,
  inBedMinutes: minutes.optional(),
  /** Stage minutes, present only when the source records stages. */
  deepMinutes: minutes.optional(),
  coreMinutes: minutes.optional(),
  remMinutes: minutes.optional(),
  awakeMinutes: minutes.optional(),
  source: sourceName,
});
export type HealthSleepNight = z.infer<typeof HealthSleepNight>;

const HealthWorkout = z.strictObject({
  /** Health's own id for the workout, so a re-read or a deletion matches it. */
  id: z.uuid(),
  /** The local date it started on. */
  date: localDate,
  start: instant,
  end: instant,
  /** Health's activity type name, such as running or traditionalStrengthTraining. */
  activity: z.string().min(1).max(64),
  durationMinutes: minutes,
  energyKcal: z.number().min(0).optional(),
  distanceKm: z.number().min(0).optional(),
  averageHeartRate: z.number().min(0).optional(),
  source: sourceName,
});
export type HealthWorkout = z.infer<typeof HealthWorkout>;

/** One raw Health sleep sample; the server builds nights from these (see sleepNights in core). */
const HealthSleepSample = z.strictObject({
  start: instant,
  end: instant,
  value: z.enum(["inBed", "asleepUnspecified", "asleepCore", "asleepDeep", "asleepREM", "awake"]),
  source: sourceName,
  /** The recording app or device, so samples from one source group into sessions. */
  sourceId: z.string().min(1).max(255),
});
export type HealthSleepSample = z.infer<typeof HealthSleepSample>;

/** Samples overlapping 18 hours before `from` through `through`, so the first night is whole. */
const HealthSleepSeries = z.strictObject({
  samples: z.array(HealthSleepSample).max(MAX_SLEEP_SAMPLES),
  ...seriesMeta,
});
const HealthWorkoutSeries = z.strictObject({
  workouts: z.array(HealthWorkout).max(MAX_WORKOUTS),
  ...seriesMeta,
});

/** One optional series per metric, shaped by its kind in HEALTH_METRICS. */
const HealthSeriesByMetric = z.strictObject({
  sleep: HealthSleepSeries.optional(),
  workouts: HealthWorkoutSeries.optional(),
  steps: HealthCumulativeSeries.optional(),
  walking_running_distance: HealthCumulativeSeries.optional(),
  active_energy: HealthCumulativeSeries.optional(),
  basal_energy: HealthCumulativeSeries.optional(),
  heart_rate: HealthDiscreteSeries.optional(),
  resting_heart_rate: HealthDiscreteSeries.optional(),
  heart_rate_variability: HealthDiscreteSeries.optional(),
  respiratory_rate: HealthDiscreteSeries.optional(),
  oxygen_saturation: HealthDiscreteSeries.optional(),
  vo2_max: HealthDiscreteSeries.optional(),
  body_mass: HealthDiscreteSeries.optional(),
  body_fat_percentage: HealthDiscreteSeries.optional(),
  lean_body_mass: HealthDiscreteSeries.optional(),
} satisfies Record<HealthMetric, z.ZodType>);

/**
 * What the phone read for some metrics over local days `from` through `through`. It is the whole
 * truth for each metric it includes over those days: a stored day the snapshot leaves out was
 * deleted or corrected away in Health. Health never says whether reading was denied, so a denied
 * metric reads as one with no samples.
 */
export const HealthSnapshot = z.strictObject({
  from: localDate,
  through: localDate,
  /** When the phone read Health. */
  readAt: instant,
  timeZone: z.string().min(1).max(64),
  metrics: HealthSeriesByMetric,
});
export type HealthSnapshot = z.infer<typeof HealthSnapshot>;

/** The live read a run asks an open phone for. */
export const HealthReadInput = z.strictObject({
  metrics: z.array(HealthMetric).min(1).max(HealthMetric.options.length),
  /** Local days ending today; 1 is today, including last night's sleep. */
  days: z.number().int().min(1).max(MAX_HEALTH_DAYS),
});
export type HealthReadInput = z.infer<typeof HealthReadInput>;

export const HealthReadResult = z.discriminatedUnion("status", [
  HealthSnapshot.extend({ status: z.literal("ok") }),
  /** The phone never showed Health's permission sheet for these metrics. */
  z.strictObject({ status: z.literal("permission_required") }),
  /** Health data is encrypted while the phone is locked. */
  z.strictObject({ status: z.literal("locked") }),
  z.strictObject({ status: z.literal("unavailable") }),
]);
export type HealthReadResult = z.infer<typeof HealthReadResult>;

const deviceToken = z.string().min(1).max(256);

/** A paired iPhone uploading what it read; the phone's grant for Health must still be on. */
export const HealthSyncInput = z.strictObject({ deviceToken, snapshot: HealthSnapshot });
/**
 * Goes up each time the user deletes their stored Health data, from any device. A phone that
 * synced under another number has nothing of its uploads left on the server.
 */
const healthDataGeneration = z.number().int().min(0);

export const HealthSyncResult = z.strictObject({
  /** False when this phone is unpaired or no longer lets bots read Health; nothing was stored. */
  accepted: z.boolean(),
  generation: healthDataGeneration,
});

/** What the server holds for one metric. */
const HealthMetricStatus = z.strictObject({
  metric: HealthMetric,
  coveredFrom: localDate,
  coveredThrough: localDate,
  syncedAt: instant,
  latestSampleAt: instant.nullable(),
});

export const HealthStatus = z.strictObject({
  /** A paired phone of this user lets bots read Health. */
  phoneGranted: z.boolean(),
  generation: healthDataGeneration,
  metrics: z.array(HealthMetricStatus),
  /** The user's own bots, and whether each may read Health. */
  bots: z.array(z.strictObject({ botId: z.string(), name: z.string(), allowed: z.boolean() })),
});
export type HealthStatus = z.infer<typeof HealthStatus>;

export const HealthBotAccessInput = z.strictObject({
  botId: z.string().min(1).max(64),
  allowed: z.boolean(),
});
