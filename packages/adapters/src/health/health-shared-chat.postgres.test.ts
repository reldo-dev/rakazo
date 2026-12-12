import { randomUUID } from "node:crypto";
import type { HealthSnapshot } from "@rakazo/contracts";
import { HEALTH_SUMMARY } from "@rakazo/contracts";
import { deferred } from "@rakazo/core/test-async";
import {
  acceptSpaceInvite,
  addSpaceMember,
  asSystem,
  clearThread,
  createDb,
  createSpaceInvite,
  provisionMessagingIdentity,
  runAsTenant,
} from "@rakazo/db";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { storedHealthAnswer } from "./health-answer.js";
import { storeHealthSnapshot } from "./health-store.js";

const url = process.env.VERIFY_DATABASE === "1" && process.env.DATABASE_URL;

const NOW = new Date("2026-03-10T18:00:00Z");
/** Synthetic values only. */
const SNAPSHOT: HealthSnapshot = {
  from: "2026-03-09",
  through: "2026-03-10",
  readAt: "2026-03-10T17:59:00Z",
  timeZone: "UTC",
  metrics: {
    steps: {
      days: [{ date: "2026-03-09", total: 9000 }],
      sources: ["Synthetic Phone"],
      latestSampleAt: "2026-03-09T21:00:00Z",
    },
  },
};
const VALUES = { steps: { total: "9000 steps" } };
const REFUSED = { kind: "CONFLICT", message: expect.stringContaining("Apple Health") };

describe.skipIf(!url)("Health in a bot's shared chat", () => {
  let db: ReturnType<typeof createDb>;
  let system: ReturnType<typeof asSystem<typeof db.prisma>>;
  type Identity = Awaited<ReturnType<typeof provisionMessagingIdentity>>;
  const made: Identity[] = [];

  const identity = async () => {
    const who = await provisionMessagingIdentity(system, {
      provider: "email",
      address: `health-shared-${randomUUID()}@example.test`,
    });
    made.push(who);
    return who;
  };
  /** Someone alone in their Space whose bot may read the Health data their phone synced. */
  const owner = async () => {
    const who = await identity();
    await runAsTenant(who, () =>
      db.prisma.$transaction((tx) => storeHealthSnapshot(tx, who.userId, SNAPSHOT, NOW)),
    );
    await system.userDevice.create({
      data: {
        userId: who.userId,
        name: "Synthetic iPhone",
        platform: "ios",
        kind: "mobile",
        tokenHash: randomUUID(),
        grants: { create: { action: HEALTH_SUMMARY } },
      },
    });
    await system.healthBotAccess.create({ data: { userId: who.userId, botId: who.botId } });
    const { organizationId } = await system.space.findUniqueOrThrow({
      where: { id: who.spaceId },
      select: { organizationId: true },
    });
    return { ...who, organizationId };
  };
  type Owner = Awaited<ReturnType<typeof owner>>;
  /** A read in the bot's shared chat. `hold` keeps its transaction open after the answer. */
  const read = (who: Owner, hold?: (pid: number) => Promise<void>) =>
    runAsTenant(who, () =>
      db.prisma.$transaction(async (tx) => {
        const answer = await storedHealthAnswer(
          tx,
          {
            userId: who.userId,
            botId: who.botId,
            threadId: who.threadId,
            metrics: ["steps"],
            days: 7,
          },
          "none",
          NOW,
        );
        if (hold) await hold(await backend(tx));
        return answer;
      }),
    );
  const backend = async (tx: Pick<typeof db.prisma, "$queryRaw">) =>
    (await tx.$queryRaw<Array<{ pid: number }>>`SELECT pg_backend_pid() AS pid`)[0]!.pid;
  const waitsFor = (pid: number) =>
    vi.waitFor(async () => {
      const [row] = await system.$queryRaw<Array<{ waiting: number }>>`
        SELECT count(*)::int AS waiting FROM pg_stat_activity
        WHERE datname = current_database() AND ${pid}::int = ANY(pg_blocking_pids(pid))`;
      expect(row?.waiting).toBe(1);
    });
  const marked = async (who: Owner) =>
    (await system.thread.findUniqueOrThrow({ where: { id: who.threadId } })).healthReadAt !== null;
  const members = (who: Owner) => system.spaceMember.count({ where: { spaceId: who.spaceId } });
  const membership = (who: Owner, userId: string) => ({
    organizationId: who.organizationId,
    userId,
    role: "member",
    createdAt: new Date(),
  });
  const accept = (token: string, userId: string) =>
    acceptSpaceInvite(system, { token, userId, requireVerifiedEmail: false });

  beforeAll(() => {
    db = createDb(url as string);
    system = asSystem(db.prisma);
  });

  afterAll(async () => {
    for (const who of made) await system.user.delete({ where: { id: who.userId } });
    if (db) await db.pool.end();
  });

  it("takes no new member while the shared chat holds Health answers, and takes one once it is cleared", async () => {
    const carol = await owner();
    const [dave, erin] = [await identity(), await identity()];
    const invite = await createSpaceInvite(system, carol);
    expect(await read(carol)).toMatchObject(VALUES);

    await expect(createSpaceInvite(system, carol)).rejects.toMatchObject(REFUSED);
    await expect(accept(invite.token, dave.userId)).rejects.toMatchObject(REFUSED);
    // The database puts a new member of the organization in its default Space, which this is.
    await expect(
      system.member.create({ data: { ...membership(carol, erin.userId), id: randomUUID() } }),
    ).rejects.toThrow("Apple Health");
    // Joining the organization alone shows nobody the chat, once that row goes again before the
    // join commits, as an invitation's does.
    await system.$transaction(async (tx) => {
      const id = randomUUID();
      await tx.member.create({ data: { ...membership(carol, erin.userId), id } });
      await tx.spaceMember.deleteMany({ where: { id: `default-space-member:${id}` } });
    });
    await expect(
      addSpaceMember(system, { ...carol, memberUserId: erin.userId }),
    ).rejects.toMatchObject(REFUSED);
    expect(await members(carol)).toBe(1);

    await clearThread(system, { ...carol });
    expect((await accept(invite.token, dave.userId)).joined).toBe(true);
    expect(JSON.stringify(await read(carol))).not.toContain("steps");
    expect(await marked(carol)).toBe(false);
  });

  it("makes a read wait for a join in flight, and then gives it no values", async () => {
    const carol = await owner();
    const dave = await identity();
    const joining = deferred<number>();
    const commit = deferred();
    const join = system.$transaction(async (tx) => {
      const joined = membership(carol, dave.userId);
      await tx.member.create({ data: { ...joined, id: randomUUID(), role: "guest" } });
      // As an invite to any other Space joins: a row of its own in place of the database's.
      await tx.spaceMember.deleteMany({ where: { spaceId: carol.spaceId, userId: dave.userId } });
      await tx.spaceMember.create({
        data: { ...joined, id: randomUUID(), spaceId: carol.spaceId },
      });
      joining.resolve(await backend(tx));
      await commit.promise;
    });
    const joiner = await joining.promise;
    const reading = read(carol);
    try {
      await waitsFor(joiner);
    } finally {
      commit.resolve();
    }
    await join;
    expect(JSON.stringify(await reading)).not.toContain("steps");
    expect(await marked(carol)).toBe(false);
    expect(await members(carol)).toBe(2);
  });

  it("makes a join wait for a read in flight, and then refuses it", async () => {
    const carol = await owner();
    const dave = await identity();
    const invite = await createSpaceInvite(system, carol);
    const answered = deferred<number>();
    const commit = deferred();
    const reading = read(carol, (pid) => {
      answered.resolve(pid);
      return commit.promise;
    });
    const reader = await answered.promise;
    // Its snapshot is from before the read commits, so only its retry can see the mark.
    const join = accept(invite.token, dave.userId);
    try {
      await waitsFor(reader);
    } finally {
      commit.resolve();
    }
    await expect(join).rejects.toMatchObject(REFUSED);
    expect(await reading).toMatchObject(VALUES);
    expect(await marked(carol)).toBe(true);
    expect(await members(carol)).toBe(1);
  });
});
