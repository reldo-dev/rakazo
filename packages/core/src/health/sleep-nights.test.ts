import type { HealthSleepSample } from "@rakazo/contracts";
import { expect, it } from "vitest";
import { sleepNights } from "./sleep-nights.js";

const sample = (
  value: HealthSleepSample["value"],
  start: string,
  end: string,
  source = "Watch",
): HealthSleepSample => ({
  value,
  start,
  end,
  source,
  sourceId: `com.example.${source}`,
});

const window = { from: "2026-03-01", through: "2026-03-31", timeZone: "UTC" };

it("takes one source for a night that two sources recorded, preferring the one with stages", () => {
  const nights = sleepNights(
    [
      sample("asleepUnspecified", "2026-03-09T22:30:00Z", "2026-03-10T07:30:00Z", "Ring"),
      sample("asleepCore", "2026-03-09T23:00:00Z", "2026-03-10T02:00:00Z"),
      sample("asleepDeep", "2026-03-10T02:00:00Z", "2026-03-10T03:00:00Z"),
      sample("asleepREM", "2026-03-10T03:00:00Z", "2026-03-10T07:00:00Z"),
    ],
    window,
  );
  expect(nights).toEqual([
    {
      date: "2026-03-10",
      start: "2026-03-09T23:00:00+00:00",
      end: "2026-03-10T07:00:00+00:00",
      asleepMinutes: 480,
      coreMinutes: 180,
      deepMinutes: 60,
      remMinutes: 240,
      source: "Watch",
    },
  ]);
});

it("joins a night split by a short wake into one session", () => {
  const [night, ...rest] = sleepNights(
    [
      sample("asleepCore", "2026-03-09T23:00:00Z", "2026-03-10T03:00:00Z"),
      sample("asleepCore", "2026-03-10T03:20:00Z", "2026-03-10T07:00:00Z"),
      // A second sample over the same span counts once.
      sample("asleepCore", "2026-03-10T04:00:00Z", "2026-03-10T05:00:00Z"),
    ],
    window,
  );
  expect(rest).toEqual([]);
  expect(night).toMatchObject({
    start: "2026-03-09T23:00:00+00:00",
    end: "2026-03-10T07:00:00+00:00",
    asleepMinutes: 460,
  });
});

it("keeps the main sleep over a nap ending the same date", () => {
  const nights = sleepNights(
    [
      sample("asleepUnspecified", "2026-03-09T23:00:00Z", "2026-03-10T06:00:00Z"),
      sample("asleepUnspecified", "2026-03-10T13:00:00Z", "2026-03-10T14:00:00Z"),
    ],
    window,
  );
  expect(nights.map((night) => [night.date, night.asleepMinutes])).toEqual([["2026-03-10", 420]]);
});

it("measures a night across the end of daylight saving time in elapsed minutes", () => {
  const nights = sleepNights(
    [sample("asleepUnspecified", "2026-11-01T03:00:00Z", "2026-11-01T12:00:00Z")],
    { from: "2026-10-30", through: "2026-11-02", timeZone: "America/New_York" },
  );
  expect(nights).toEqual([
    {
      date: "2026-11-01",
      start: "2026-10-31T23:00:00-04:00",
      end: "2026-11-01T07:00:00-05:00",
      asleepMinutes: 540,
      source: "Watch",
    },
  ]);
});

it("reports in bed and awake time but no stages for a source that records none", () => {
  const [night] = sleepNights(
    [
      sample("inBed", "2026-03-09T22:00:00Z", "2026-03-10T07:00:00Z", "Phone"),
      sample("asleepUnspecified", "2026-03-09T23:00:00Z", "2026-03-10T03:00:00Z", "Phone"),
      sample("awake", "2026-03-10T03:00:00Z", "2026-03-10T03:30:00Z", "Phone"),
      sample("asleepUnspecified", "2026-03-10T03:30:00Z", "2026-03-10T06:30:00Z", "Phone"),
    ],
    window,
  );
  expect(night).toEqual({
    date: "2026-03-10",
    start: "2026-03-09T22:00:00+00:00",
    end: "2026-03-10T07:00:00+00:00",
    asleepMinutes: 420,
    inBedMinutes: 540,
    awakeMinutes: 30,
    source: "Phone",
  });
});

it("leaves out nights ending outside the window, and finds none without samples", () => {
  expect(
    sleepNights(
      [sample("asleepUnspecified", "2026-02-27T23:00:00Z", "2026-02-28T07:00:00Z")],
      window,
    ),
  ).toEqual([]);
  expect(sleepNights([], window)).toEqual([]);
});
