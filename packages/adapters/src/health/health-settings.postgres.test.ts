import { randomUUID } from "node:crypto";
import type { HealthSnapshot } from "@rakazo/contracts";
import { HEALTH_SUMMARY } from "@rakazo/contracts";
import { asSystem, createDb, provisionMessagingIdentity, runAsTenant } from "@rakazo/db";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { PairedPhone } from "../devices/registry/paired-phones.js";
import {
  deleteStoredHealth,
  HealthBotNotOwnedError,
  healthStatus,
  setBotHealthAccess,
  syncHealthSnapshot,
} from "./health-settings.js";

const url = process.env.VERIFY_DATABASE === "1" && process.env.DATABASE_URL;

/** Synthetic values only. */
const SNAPSHOT: HealthSnapshot = {
  from: "2026-03-09",
  through: "2026-03-10",
  readAt: "2026-03-10T17:59:00Z",
  timeZone: "Europe/Berlin",
  metrics: {
    steps: {
      days: [{ date: "2026-03-09", total: 5000 }],
      sources: [],
      latestSampleAt: "2026-03-09T20:00:00Z",
    },
  },
};

describe.skipIf(!url)("a user's Health settings", () => {
  let db: ReturnType<typeof createDb>;
  let system: ReturnType<typeof asSystem<typeof db.prisma>>;
  type Identity = Awaited<ReturnType<typeof provisionMessagingIdentity>>;
  let alice: Identity;
  let bob: Identity;

  const identity = () =>
    provisionMessagingIdentity(system, {
      provider: "email",
      address: `health-settings-${randomUUID()}@example.test`,
    });

  async function iphone(who: Identity, granted: boolean): Promise<PairedPhone> {
    const sessionId = randomUUID();
    await system.session.create({
      data: {
        id: sessionId,
        userId: who.userId,
        token: randomUUID(),
        expiresAt: new Date(Date.now() + 60_000),
      },
    });
    const device = await system.userDevice.create({
      data: {
        userId: who.userId,
        name: "Synthetic iPhone",
        platform: "ios",
        kind: "mobile",
        tokenHash: randomUUID(),
        sessionId,
        ...(granted ? { grants: { create: { action: HEALTH_SUMMARY } } } : {}),
      },
    });
    return { id: device.id, userId: who.userId, platform: "ios", sessionId };
  }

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

  it("stores an upload only from a phone that still lets bots read Health", async () => {
    const off = await iphone(alice, false);
    const accepted = async (phone: PairedPhone) =>
      (await runAsTenant(alice, () => syncHealthSnapshot(db.prisma, phone, SNAPSHOT))).accepted;
    expect(await accepted(off)).toBe(false);
    expect(await runAsTenant(alice, () => healthStatus(db.prisma, alice.userId))).toMatchObject({
      phoneGranted: false,
      metrics: [],
    });

    const on = await iphone(alice, true);
    expect(await accepted(on)).toBe(true);
    const status = await runAsTenant(alice, () => healthStatus(db.prisma, alice.userId));
    expect(status.phoneGranted).toBe(true);
    expect(status.metrics).toEqual([
      {
        metric: "steps",
        coveredFrom: "2026-03-09",
        coveredThrough: "2026-03-10",
        syncedAt: expect.any(String),
        latestSampleAt: "2026-03-09T20:00:00.000Z",
      },
    ]);

    await system.deviceGrant.deleteMany({ where: { deviceId: on.id } });
    expect(await accepted(on)).toBe(false);
  });

  it("tells every phone when the stored copy was deleted, so each uploads its history again", async () => {
    const carol = await identity();
    try {
      const phone = await iphone(carol, true);
      const sync = () => runAsTenant(carol, () => syncHealthSnapshot(db.prisma, phone, SNAPSHOT));
      const status = () => runAsTenant(carol, () => healthStatus(db.prisma, carol.userId));
      const before = await sync();
      expect(before).toEqual({ accepted: true, generation: (await status()).generation });

      // From the web, or from another phone.
      await runAsTenant(carol, () => deleteStoredHealth(db.prisma, carol.userId));
      expect((await status()).generation).toBe(before.generation + 1);
      expect(await sync()).toEqual({ accepted: true, generation: before.generation + 1 });
    } finally {
      await system.user.delete({ where: { id: carol.userId } });
    }
  });

  it("lets a user allow only bots they own, and lists those with a chat only they read", async () => {
    const allow = (who: Identity, botId: string, allowed = true) =>
      runAsTenant(who, () => setBotHealthAccess(db.prisma, who.userId, { botId, allowed }));
    const bots = async (who: Identity) =>
      (await runAsTenant(who, () => healthStatus(db.prisma, who.userId))).bots;

    // A bot's shared chat counts while its owner is the one member of its Space.
    expect(await bots(alice)).toEqual([
      { botId: alice.botId, name: expect.any(String), allowed: false },
    ]);
    const { organizationId } = await system.space.findUniqueOrThrow({
      where: { id: alice.spaceId },
      select: { organizationId: true },
    });
    // The database puts a new member of the organization in its default Space, which this is.
    await system.member.create({
      data: {
        id: randomUUID(),
        organizationId,
        userId: bob.userId,
        role: "member",
        createdAt: new Date(),
      },
    });
    expect(await bots(alice)).toEqual([]);
    await system.bot.update({ where: { id: alice.botId }, data: { conversationMode: "private" } });

    await expect(allow(bob, alice.botId)).rejects.toBeInstanceOf(HealthBotNotOwnedError);
    expect(await system.healthBotAccess.count({ where: { botId: alice.botId } })).toBe(0);

    await allow(alice, alice.botId);
    await allow(alice, alice.botId);
    expect(await bots(alice)).toEqual([
      { botId: alice.botId, name: expect.any(String), allowed: true },
    ]);
    // Bob sees his own bot only, and Alice's choice says nothing about it.
    expect(await bots(bob)).toEqual([
      { botId: bob.botId, name: expect.any(String), allowed: false },
    ]);

    await allow(alice, alice.botId, false);
    expect((await bots(alice))[0]).toMatchObject({ allowed: false });
  });
});
