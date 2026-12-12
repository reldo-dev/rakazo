import { randomUUID } from "node:crypto";
import type { HealthSnapshot } from "@rakazo/contracts";
import { HEALTH_SUMMARY } from "@rakazo/contracts";
import { asSystem, createDb, provisionMessagingIdentity, runAsTenant } from "@rakazo/db";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { storedHealthAnswer } from "./health-answer.js";
import { deleteHealthData, readStoredHealth, storeHealthSnapshot } from "./health-store.js";
import { READ_HEALTH_TOOL } from "./read-health.tool-definition.js";

const url = process.env.VERIFY_DATABASE === "1" && process.env.DATABASE_URL;

const NOW = new Date("2026-03-10T18:00:00Z");
const reading = (date: string, value: number) => ({
  date,
  average: value,
  min: value - 2,
  max: value + 2,
  last: value,
});

/** Synthetic values only: three days of a discrete and a cumulative metric, a night and a workout. */
const SNAPSHOT: HealthSnapshot = {
  from: "2026-03-08",
  through: "2026-03-10",
  readAt: "2026-03-10T17:59:00Z",
  timeZone: "UTC",
  metrics: {
    resting_heart_rate: {
      days: [reading("2026-03-08", 58), reading("2026-03-09", 57), reading("2026-03-10", 56)],
      sources: ["Synthetic Watch"],
      latestSampleAt: "2026-03-10T06:00:00Z",
    },
    steps: {
      days: [
        { date: "2026-03-08", total: 4000 },
        { date: "2026-03-09", total: 9000 },
      ],
      sources: ["Synthetic Phone"],
      latestSampleAt: "2026-03-09T21:00:00Z",
    },
    sleep: {
      samples: [
        {
          start: "2026-03-09T23:00:00Z",
          end: "2026-03-10T06:30:00Z",
          value: "asleepUnspecified",
          source: "Synthetic Watch",
          sourceId: "com.example.watch",
        },
      ],
      sources: ["Synthetic Watch"],
      latestSampleAt: "2026-03-10T06:30:00Z",
    },
    workouts: {
      workouts: [
        {
          id: "0b5f5a1e-6c1d-4a39-9d55-3a1c5d1f7e10",
          date: "2026-03-09",
          start: "2026-03-09T17:00:00Z",
          end: "2026-03-09T17:40:00Z",
          activity: "running",
          durationMinutes: 40,
          distanceKm: 6.5,
          source: "Synthetic Watch",
        },
      ],
      sources: ["Synthetic Watch"],
    },
  },
};

describe.skipIf(!url)("stored Health data", () => {
  let db: ReturnType<typeof createDb>;
  let system: ReturnType<typeof asSystem<typeof db.prisma>>;
  /** `threadId` is the person's own private chat with their bot, where Health is read. */
  type Identity = Awaited<ReturnType<typeof identity>>;
  let alice: Identity;
  let bob: Identity;

  const privateChat = (who: { spaceId: string; botId: string }, userId: string) =>
    system.thread.create({
      data: { spaceId: who.spaceId, memberBotId: who.botId, memberUserId: userId, userId },
    });
  const identity = async () => {
    const who = await provisionMessagingIdentity(system, {
      provider: "email",
      address: `health-store-${randomUUID()}@example.test`,
    });
    const chat = await privateChat(who, who.userId);
    return { ...who, threadId: chat.id, sharedThreadId: who.threadId };
  };
  const store = (who: Identity, snapshot: HealthSnapshot, now = NOW) =>
    runAsTenant(who, () =>
      db.prisma.$transaction((tx) => storeHealthSnapshot(tx, who.userId, snapshot, now)),
    );
  const stored = (who: Identity, owner = who.userId) =>
    runAsTenant(who, () =>
      db.prisma.$transaction((tx) =>
        readStoredHealth(
          tx,
          owner,
          { metrics: ["resting_heart_rate", "steps", "sleep", "workouts"], days: 7 },
          NOW,
        ),
      ),
    );
  const series = async (who: Identity, metric: string) =>
    (await stored(who)).metrics.find((entry) => entry.metric === metric)!;
  const answer = (who: Identity, threadId = who.threadId) =>
    runAsTenant(who, () =>
      db.prisma.$transaction((tx) =>
        storedHealthAnswer(
          tx,
          { userId: who.userId, botId: who.botId, threadId, metrics: ["steps"], days: 7 },
          "none",
          NOW,
        ),
      ),
    );
  const healthReadAt = async (who: Identity, threadId = who.threadId) =>
    (await system.thread.findUniqueOrThrow({ where: { id: threadId } })).healthReadAt;
  const grantPhone = (who: Identity) =>
    system.userDevice.create({
      data: {
        userId: who.userId,
        name: "Synthetic iPhone",
        platform: "ios",
        kind: "mobile",
        tokenHash: randomUUID(),
        grants: { create: { action: HEALTH_SUMMARY } },
      },
    });

  beforeAll(async () => {
    db = createDb(url as string);
    system = asSystem(db.prisma);
    alice = await identity();
    bob = await identity();
  });

  afterAll(async () => {
    for (const user of [alice, bob])
      if (user) await system.user.delete({ where: { id: user.userId } });
    if (db) await db.pool.end();
  });

  it("converges when the same snapshot is stored twice", async () => {
    await store(alice, SNAPSHOT);
    const first = await stored(alice);
    await store(alice, SNAPSHOT);
    expect(await stored(alice)).toEqual(first);
    expect(first.metrics.map(({ metric, series }) => [metric, series])).toEqual([
      [
        "resting_heart_rate",
        {
          kind: "discrete",
          unit: "bpm",
          days: [reading("2026-03-08", 58), reading("2026-03-09", 57), reading("2026-03-10", 56)],
        },
      ],
      [
        "steps",
        {
          kind: "cumulative",
          unit: "steps",
          days: [
            { date: "2026-03-08", total: 4000 },
            { date: "2026-03-09", total: 9000 },
          ],
        },
      ],
      [
        "sleep",
        {
          kind: "sleep",
          nights: [expect.objectContaining({ date: "2026-03-10", asleepMinutes: 450 })],
        },
      ],
      [
        "workouts",
        {
          kind: "workouts",
          workouts: [expect.objectContaining({ date: "2026-03-09", activity: "running" })],
        },
      ],
    ]);
    expect(await system.healthWorkout.count({ where: { userId: alice.userId } })).toBe(1);
  });

  it("replaces only the snapshot's metrics and days, and widens what is covered", async () => {
    // A correction in Health: one day changed, one deleted. Sleep is not part of this upload.
    await store(
      alice,
      {
        from: "2026-03-09",
        through: "2026-03-11",
        readAt: "2026-03-11T08:00:00Z",
        timeZone: "UTC",
        metrics: {
          steps: {
            days: [{ date: "2026-03-10", total: 7000 }],
            sources: ["Synthetic Phone"],
            latestSampleAt: "2026-03-10T20:00:00Z",
          },
          workouts: { workouts: [], sources: [] },
        },
      },
      new Date("2026-03-11T08:00:05Z"),
    );
    const steps = await series(alice, "steps");
    expect(steps.series).toMatchObject({
      days: [
        { date: "2026-03-08", total: 4000 },
        { date: "2026-03-10", total: 7000 },
      ],
    });
    expect(steps.coverage).toEqual({
      coveredFrom: "2026-03-08",
      coveredThrough: "2026-03-11",
      syncedAt: new Date("2026-03-11T08:00:05Z"),
      latestSampleAt: new Date("2026-03-10T20:00:00Z"),
    });
    expect((await series(alice, "workouts")).series).toMatchObject({ workouts: [] });
    const sleep = await series(alice, "sleep");
    expect(sleep.series).toMatchObject({ nights: [{ date: "2026-03-10" }] });
    expect(sleep.coverage).toMatchObject({ coveredThrough: "2026-03-10", syncedAt: NOW });
  });

  it("keeps one user's rows from another user", async () => {
    // Row security: Bob's tenant sees none of Alice's rows, even asking for them by her id.
    expect(
      await runAsTenant(bob, () =>
        db.prisma.healthDailyValue.count({ where: { userId: alice.userId } }),
      ),
    ).toBe(0);
    for (const { coverage } of (await stored(bob, alice.userId)).metrics)
      expect(coverage).toBeNull();
    await expect(
      runAsTenant(bob, () =>
        db.prisma.healthBotAccess.create({ data: { userId: alice.userId, botId: bob.botId } }),
      ),
    ).rejects.toThrow();

    await grantPhone(bob);
    await system.healthBotAccess.create({ data: { userId: bob.userId, botId: bob.botId } });
    const own = (await answer(bob)) as Record<string, { status?: string }>;
    expect(own.steps?.status).toMatch(/^Not synced yet/);
    expect(JSON.stringify(own)).not.toContain("4000");
    expect(await healthReadAt(bob)).toBeNull();
  });

  it("answers only for a bot on the owner's list while a phone shares Health", async () => {
    expect(await answer(alice)).toMatchObject({ error: expect.stringContaining("iPhone") });
    await grantPhone(alice);
    expect(await answer(alice)).toMatchObject({
      error: expect.stringContaining("has not let this bot"),
    });
    expect(await healthReadAt(alice)).toBeNull();

    await system.healthBotAccess.create({ data: { userId: alice.userId, botId: alice.botId } });
    expect(await answer(alice)).toMatchObject({ steps: { total: "11000 steps" } });
    expect(await healthReadAt(alice)).toEqual(NOW);
  });

  it("answers in the bot's shared chat while the owner is the Space's one member, and never in another member's private chat", async () => {
    const carol = await identity();
    try {
      await store(carol, SNAPSHOT);
      await grantPhone(carol);
      await system.healthBotAccess.create({ data: { userId: carol.userId, botId: carol.botId } });
      const elsewhere = (await privateChat(carol, bob.userId)).id;
      expect(JSON.stringify(await answer(carol, elsewhere))).not.toContain("steps");
      expect(await healthReadAt(carol, elsewhere)).toBeNull();

      // Its shared chat is hidden while a bot gives each member a private one.
      const mode = (conversationMode: string) =>
        system.bot.update({ where: { id: carol.botId }, data: { conversationMode } });
      await mode("private");
      expect(JSON.stringify(await answer(carol, carol.sharedThreadId))).not.toContain("steps");
      expect(await healthReadAt(carol, carol.sharedThreadId)).toBeNull();
      await mode("shared");
      expect(await answer(carol, carol.sharedThreadId)).toMatchObject({
        steps: { total: "13000 steps" },
      });
      expect(await healthReadAt(carol, carol.sharedThreadId)).toEqual(NOW);
    } finally {
      await system.user.delete({ where: { id: carol.userId } });
    }
  });

  it("deletes every stored value and sync state, and keeps the list and the chat mark", async () => {
    // What a run was answered is kept with the run, in whichever Space it ran.
    const keptAnswer = async (who: Identity) => {
      const identity = {
        spaceId: who.spaceId,
        userId: who.userId,
        botId: who.botId,
        threadId: who.threadId,
      };
      const task = await system.task.create({
        data: { ...identity, prompt: "Synthetic", status: "completed" },
      });
      const run = await system.run.create({
        data: { ...identity, taskId: task.id, trigger: "user", status: "completed" },
      });
      const effect = await system.externalEffect.create({
        data: {
          spaceId: who.spaceId,
          runId: run.id,
          kind: READ_HEALTH_TOOL,
          idempotencyKey: randomUUID(),
          status: "completed",
          request: { metrics: ["steps"], days: 7 },
          result: { steps: { total: "11000 steps" } },
        },
      });
      return async () =>
        JSON.stringify(
          (await system.externalEffect.findUniqueOrThrow({ where: { id: effect.id } })).result,
        );
    };
    const [aliceAnswer, bobAnswer] = [await keptAnswer(alice), await keptAnswer(bob)];
    await runAsTenant(alice, () =>
      db.prisma.$transaction((tx) => deleteHealthData(tx, alice.userId)),
    );
    expect(await aliceAnswer()).not.toContain("11000");
    expect(await bobAnswer()).toContain("11000");
    for (const { coverage } of (await stored(alice)).metrics) expect(coverage).toBeNull();
    expect(await system.healthSleepNight.count({ where: { userId: alice.userId } })).toBe(0);
    expect(await system.healthWorkout.count({ where: { userId: alice.userId } })).toBe(0);
    expect(await system.healthBotAccess.count({ where: { userId: alice.userId } })).toBe(1);
    expect(await healthReadAt(alice)).toEqual(NOW);
  });
});
