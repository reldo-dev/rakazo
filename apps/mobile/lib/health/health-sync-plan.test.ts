import type { HealthMetric, HealthSnapshot } from "@rakazo/contracts";
import { MAX_HEALTH_DAYS } from "@rakazo/contracts";
import { describe, expect, it } from "vitest";
import type { HealthSyncPort, HealthSyncState, SyncWindow } from "./health-sync-plan";
import {
  addDays,
  BACKFILL_DAYS,
  localDate,
  planHealthSync,
  runHealthSync,
  syncDue,
} from "./health-sync-plan";

const METRICS: HealthMetric[] = ["sleep", "steps"];
const TODAY = "2026-12-11";
const NOW = Date.parse("2026-12-11T18:00:00Z");
const RECENT = "2026-12-01T00:00:00Z";
const span = ({ from, through }: SyncWindow) =>
  (Date.parse(through) - Date.parse(from)) / 864e5 + 1;

const plan = (coverage: HealthSyncState["coverage"], floors = {}, today = TODAY, now = NOW) =>
  planHealthSync({ metrics: METRICS, coverage, floors, today, now });

describe("planHealthSync", () => {
  it("backfills two years newest first in windows of at most 92 days", () => {
    const windows = plan({});
    expect(windows[0]).toEqual({
      metrics: METRICS,
      from: "2026-09-11",
      through: TODAY,
      full: true,
    });
    expect(windows.map(span).every((days) => days <= 92)).toBe(true);
    for (const [index, window] of windows.slice(1).entries())
      expect(window.through).toBe(addDays(windows[index]?.from ?? "", -1));
    expect(windows.at(-1)?.from).toBe(addDays(TODAY, 1 - BACKFILL_DAYS));
    expect(windows.every((window) => window.metrics.length === METRICS.length)).toBe(true);
  });

  it("resumes the backfill below what the server holds, after a week of recent days", () => {
    const held = { from: "2026-06-11", through: "2026-12-10", fullAt: RECENT };
    const windows = plan({ sleep: held, steps: held });
    expect(windows[0]).toEqual({
      metrics: METRICS,
      from: "2026-12-03",
      through: TODAY,
      full: false,
    });
    expect(windows[1]?.through).toBe("2026-06-10");
  });

  it("uploads a whole window again once a month", () => {
    const held = { from: "2024-12-12", through: "2026-12-10", fullAt: "2026-11-10T00:00:00Z" };
    expect(plan({ sleep: held, steps: held })).toEqual([
      { metrics: METRICS, from: "2026-09-11", through: TODAY, full: true },
    ]);
  });

  it("starts the stretch over at today when the phone was away longer than a window", () => {
    const held = { from: "2024-12-12", through: "2026-08-01", fullAt: RECENT };
    const windows = plan({ sleep: held, steps: held });
    expect(windows[0]).toMatchObject({ from: "2026-09-11", through: TODAY, full: true });
    expect(windows[1]?.through).toBe("2026-09-10");
  });

  it("reads no further back than the date the user limited a metric's history to", () => {
    const windows = plan({}, { sleep: "2026-11-11" });
    expect(windows.filter((window) => window.metrics.includes("sleep"))).toEqual([
      { metrics: ["sleep"], from: "2026-11-11", through: TODAY, full: true },
    ]);
    expect(windows[1]).toEqual({
      metrics: ["steps"],
      from: "2026-09-11",
      through: TODAY,
      full: true,
    });
  });

  it("counts local days across daylight saving and a time zone change", () => {
    // 00:30 in Los Angeles on the days clocks go forward and back.
    expect(localDate(new Date("2026-03-08T08:30:00Z"), "America/Los_Angeles")).toBe("2026-03-08");
    expect(localDate(new Date("2026-11-01T07:30:00Z"), "America/Los_Angeles")).toBe("2026-11-01");
    expect(addDays("2026-03-07", 1)).toBe("2026-03-08");
    expect(addDays("2026-11-01", -1)).toBe("2026-10-31");
    const lastWeek = { from: "2026-01-01", through: "2026-03-07", fullAt: "2026-03-01T00:00:00Z" };
    expect(
      plan({ sleep: lastWeek }, {}, "2026-03-08", Date.parse("2026-03-08T08:30:00Z"))[0],
    ).toMatchObject({ from: "2026-02-28", through: "2026-03-08", full: false });
    // Synced in Tokyo through the 12th, then opened in Los Angeles where it is still the 11th.
    const now = new Date("2026-12-12T03:00:00Z");
    const tokyo = { from: "2026-01-01", through: localDate(now, "Asia/Tokyo"), fullAt: RECENT };
    const today = localDate(now, "America/Los_Angeles");
    expect(plan({ sleep: tokyo, steps: tokyo }, {}, today, now.getTime())[0]).toEqual({
      metrics: METRICS,
      from: "2026-12-05",
      through: "2026-12-11",
      full: false,
    });
  });
});

function fakePort(
  state: Partial<HealthSyncState>,
  upload: (window: number) => Promise<{ accepted: boolean }>,
  read: (window: SyncWindow) => Promise<HealthSnapshot> = async (window) =>
    ({ from: window.from, through: window.through }) as HealthSnapshot,
) {
  const calls = { read: 0, committed: [] as SyncWindow[], owed: 0, stopped: 0 };
  let uploads = 0;
  const port: HealthSyncPort = {
    state: async () => ({
      configured: true,
      coverage: {},
      owed: false,
      stopped: false,
      background: true,
      ...state,
    }),
    floors: async () => ({}),
    read: (window) => {
      calls.read += 1;
      return read(window);
    },
    upload: () => upload(uploads++),
    forget: async () => undefined,
    commit: async (window) => {
      calls.committed.push(window);
    },
    owe: async () => {
      calls.owed += 1;
    },
    stop: async () => {
      calls.stopped += 1;
    },
    isLocked: (error) => error instanceof Error && error.message === "locked",
  };
  return { port, calls };
}

const run = (port: HealthSyncPort) =>
  runHealthSync(port, METRICS, { now: new Date(NOW), timeZone: "UTC" });

describe("runHealthSync", () => {
  it("commits each window only after the server accepts it", async () => {
    const offline = new Error("offline");
    const { port, calls } = fakePort({}, async (window) => {
      if (window === 0) return { accepted: true };
      throw offline;
    });
    expect(await run(port)).toEqual({ status: "failed", error: offline });
    expect(calls.committed).toEqual([plan({})[0]]);
    expect(calls.owed).toBe(1);
  });

  it("leaves the sync owed and commits nothing while Health is locked", async () => {
    const { port, calls } = fakePort(
      {},
      async () => ({ accepted: true }),
      async () => {
        throw new Error("locked");
      },
    );
    expect(await run(port)).toEqual({ status: "locked" });
    expect(calls).toMatchObject({ committed: [], owed: 1, stopped: 0 });
  });

  it("stops syncing when the server refuses, and reads nothing once stopped", async () => {
    const refused = fakePort({}, async () => ({ accepted: false }));
    expect(await run(refused.port)).toEqual({ status: "stopped" });
    expect(refused.calls).toMatchObject({ committed: [], stopped: 1, owed: 0 });

    const stopped = fakePort({ stopped: true }, async () => ({ accepted: true }));
    expect(await run(stopped.port)).toEqual({ status: "stopped" });
    expect(stopped.calls.read).toBe(0);
  });

  describe("once the server copy is deleted", () => {
    const floor = addDays(TODAY, 1 - BACKFILL_DAYS);
    const all = { from: floor, through: TODAY, fullAt: RECENT };
    /** A phone that committed its whole history under generation 3, and what the server holds. */
    const sync = async (serverGeneration: number, deleteHereDuringUpload = false) => {
      let state: HealthSyncState = {
        configured: true,
        coverage: { sleep: all, steps: all },
        owed: false,
        stopped: false,
        background: true,
        generation: 3,
      };
      const server = { generation: serverGeneration, holds: [] as string[] };
      let deleteHere = deleteHereDuringUpload;
      const port: HealthSyncPort = {
        state: async () => state,
        floors: async () => ({}),
        read: async (window) => ({ from: window.from, through: window.through }) as HealthSnapshot,
        upload: async (snapshot) => {
          const answer = { accepted: true, generation: server.generation };
          server.holds.push(snapshot.from);
          if (deleteHere) {
            // Delete synced Health data, tapped on this phone before the answer came back.
            deleteHere = false;
            server.generation += 1;
            server.holds = [];
            state = { ...state, coverage: {}, generation: server.generation };
          }
          return answer;
        },
        forget: async (generation) => {
          state = { ...state, coverage: {}, generation };
        },
        // The native module joins a window to the stretch it touches.
        commit: async ({ metrics, from, through, full }) => {
          const coverage = { ...state.coverage };
          for (const metric of metrics) {
            const old = coverage[metric];
            coverage[metric] = {
              from: old && old.from < from ? old.from : from,
              through: old && old.through > through ? old.through : through,
              fullAt: full ? RECENT : old?.fullAt,
            };
          }
          state = { ...state, coverage };
        },
        owe: async () => undefined,
        stop: async () => undefined,
        isLocked: () => false,
      };
      expect(await run(port)).toEqual({ status: "synced" });
      return { server, state };
    };
    const everything = {
      sleep: { from: floor, through: TODAY },
      steps: { from: floor, through: TODAY },
    };

    it("uploads its history again when that happened somewhere else", async () => {
      // Nothing was deleted: only the recent days go up again.
      expect((await sync(3)).server.holds).toEqual([addDays(TODAY, -7)]);
      const again = await sync(4);
      expect(again.server.holds.at(-1)).toBe(floor);
      expect(again.state).toMatchObject({ generation: 4, coverage: everything });
    });

    it("uploads its history again when that happened on this phone during an upload", async () => {
      const { server, state } = await sync(3, true);
      // What the phone counts as synced is on the server, the window in flight included.
      expect(server.holds).toContain(addDays(TODAY, 1 - MAX_HEALTH_DAYS));
      expect(server.holds.at(-1)).toBe(floor);
      expect(state).toMatchObject({ generation: server.generation, coverage: everything });
    });
  });

  it("does nothing while the phone does not share Health", async () => {
    const { port, calls } = fakePort({ configured: false }, async () => ({ accepted: true }));
    expect(await run(port)).toEqual({ status: "off" });
    expect(calls.read).toBe(0);
  });
});

describe("syncDue", () => {
  const minutes = (count: number) => NOW + count * 60_000;

  it("throttles coming to the foreground, backing off after failures in a row", () => {
    const last = { owed: false, lastAttemptAt: NOW, failures: 0 };
    expect(syncDue("foreground", last, minutes(14))).toBe(false);
    expect(syncDue("foreground", last, minutes(15))).toBe(true);
    expect(syncDue("foreground", { ...last, owed: true, failures: 2 }, minutes(59))).toBe(false);
    expect(syncDue("foreground", { ...last, owed: true, failures: 2 }, minutes(60))).toBe(true);
    expect(syncDue("foreground", { ...last, failures: 9 }, minutes(240))).toBe(true);
  });

  it("runs an owed sync on the next foreground, and Sync now at any time", () => {
    const last = { owed: true, lastAttemptAt: NOW, failures: 0 };
    expect(syncDue("foreground", last, minutes(1))).toBe(true);
    expect(syncDue("manual", { ...last, owed: false, failures: 3 }, minutes(1))).toBe(true);
  });
});
