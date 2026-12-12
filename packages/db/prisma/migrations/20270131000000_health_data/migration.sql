-- Additive: the previous release reads none of these tables or the new column.

-- One local day of one metric. Discrete metrics keep the day's average, low, high and latest
-- reading; cumulative ones keep its total. The check allows exactly one of the two shapes.
CREATE TABLE "health_daily_values" (
    "userId" TEXT NOT NULL,
    "metric" TEXT NOT NULL,
    "date" DATE NOT NULL,
    "average" DOUBLE PRECISION,
    "min" DOUBLE PRECISION,
    "max" DOUBLE PRECISION,
    "last" DOUBLE PRECISION,
    "total" DOUBLE PRECISION,

    CONSTRAINT "health_daily_values_pkey" PRIMARY KEY ("userId", "metric", "date"),
    CONSTRAINT "health_daily_values_userId_fkey" FOREIGN KEY ("userId")
      REFERENCES "user"("id") ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "health_daily_values_shape_chk" CHECK (
      ("total" IS NOT NULL AND "total" >= 0
        AND num_nonnulls("average", "min", "max", "last") = 0)
      OR ("total" IS NULL AND num_nonnulls("average", "min", "max", "last") = 4)
    )
);

CREATE TABLE "health_sleep_nights" (
    "userId" TEXT NOT NULL,
    "date" DATE NOT NULL,
    "startAt" TIMESTAMP(3) NOT NULL,
    "endAt" TIMESTAMP(3) NOT NULL,
    "asleepMinutes" INTEGER NOT NULL,
    "inBedMinutes" INTEGER,
    "deepMinutes" INTEGER,
    "coreMinutes" INTEGER,
    "remMinutes" INTEGER,
    "awakeMinutes" INTEGER,
    "source" TEXT NOT NULL,

    CONSTRAINT "health_sleep_nights_pkey" PRIMARY KEY ("userId", "date"),
    CONSTRAINT "health_sleep_nights_userId_fkey" FOREIGN KEY ("userId")
      REFERENCES "user"("id") ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "health_sleep_nights_span_chk" CHECK ("startAt" < "endAt" AND "asleepMinutes" > 0)
);

CREATE TABLE "health_workouts" (
    "userId" TEXT NOT NULL,
    "id" UUID NOT NULL,
    "date" DATE NOT NULL,
    "startAt" TIMESTAMP(3) NOT NULL,
    "endAt" TIMESTAMP(3) NOT NULL,
    "activity" TEXT NOT NULL,
    "durationMinutes" DOUBLE PRECISION NOT NULL,
    "energyKcal" DOUBLE PRECISION,
    "distanceKm" DOUBLE PRECISION,
    "averageHeartRate" DOUBLE PRECISION,
    "source" TEXT NOT NULL,

    CONSTRAINT "health_workouts_pkey" PRIMARY KEY ("userId", "id"),
    CONSTRAINT "health_workouts_userId_fkey" FOREIGN KEY ("userId")
      REFERENCES "user"("id") ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "health_workouts_span_chk" CHECK ("startAt" <= "endAt" AND "durationMinutes" >= 0)
);
CREATE INDEX "health_workouts_userId_date_idx" ON "health_workouts"("userId", "date");

-- What the phone has uploaded for one metric: the local days it answered for, and how fresh.
CREATE TABLE "health_sync_states" (
    "userId" TEXT NOT NULL,
    "metric" TEXT NOT NULL,
    "coveredFrom" DATE NOT NULL,
    "coveredThrough" DATE NOT NULL,
    "syncedAt" TIMESTAMP(3) NOT NULL,
    "latestSampleAt" TIMESTAMP(3),
    "timeZone" TEXT NOT NULL,

    CONSTRAINT "health_sync_states_pkey" PRIMARY KEY ("userId", "metric"),
    CONSTRAINT "health_sync_states_userId_fkey" FOREIGN KEY ("userId")
      REFERENCES "user"("id") ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "health_sync_states_range_chk" CHECK ("coveredFrom" <= "coveredThrough")
);

-- The owner's own bots that may read their Health data.
CREATE TABLE "health_bot_access" (
    "userId" TEXT NOT NULL,
    "botId" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "health_bot_access_pkey" PRIMARY KEY ("userId", "botId"),
    CONSTRAINT "health_bot_access_userId_fkey" FOREIGN KEY ("userId")
      REFERENCES "user"("id") ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "health_bot_access_botId_fkey" FOREIGN KEY ("botId")
      REFERENCES "bots"("id") ON DELETE CASCADE ON UPDATE CASCADE
);
CREATE INDEX "health_bot_access_botId_idx" ON "health_bot_access"("botId");

-- Set once a bot read Health in this chat: later turns stay on models on the owner's own network.
ALTER TABLE "threads" ADD COLUMN "healthReadAt" TIMESTAMP(3);

DO $$
DECLARE
  health_table TEXT;
BEGIN
  FOREACH health_table IN ARRAY ARRAY[
    'health_daily_values', 'health_sleep_nights', 'health_workouts',
    'health_sync_states', 'health_bot_access'
  ] LOOP
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'rakazo_app') THEN
      EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON %I TO rakazo_app', health_table);
    END IF;
    -- Health rows belong to their user in every Space, as account settings do
    -- (20261025200000_account_settings): no other tenant reads or writes them.
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', health_table);
    EXECUTE format(
      'CREATE POLICY %I ON %I USING ("userId" = NULLIF(current_setting(''app.user_id'', true), ''''))',
      health_table || '_tenant', health_table);
    EXECUTE format(
      'CREATE POLICY %I ON %I USING ((SELECT app_rls_bypass()))',
      health_table || '_system', health_table);
  END LOOP;
END $$;
