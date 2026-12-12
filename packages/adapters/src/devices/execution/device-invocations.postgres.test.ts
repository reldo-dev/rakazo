import { randomUUID } from "node:crypto";
import type { DeviceActionId } from "@rakazo/contracts";
import { APP_USAGE_TODAY, HEALTH_SUMMARY } from "@rakazo/contracts";
import {
  asSystem,
  createDb,
  createThreadEvents,
  LocalKeyProvider,
  provisionMessagingIdentity,
  runAsTenant,
} from "@rakazo/db";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { hashUserDeviceToken } from "../../computers/host/user-device-gateway.js";
import { InMemoryRealtimeFanout } from "../../notifications/realtime.js";
import type { PairedPhone } from "../registry/paired-phones.js";
import { pairedPhone, setPhoneGrant } from "../registry/paired-phones.js";
import {
  claimDeviceWork,
  expireDeviceInvocation,
  invokeDevice,
  submitDeviceResult,
} from "./device-invocations.js";
import { NO_ANSWER, NOT_STARTED, PHONE_UNAVAILABLE } from "./device-results.prompt.js";

const url = process.env.VERIFY_DATABASE === "1" && process.env.DATABASE_URL;

const USAGE = {
  status: "ok",
  from: "2026-12-02T00:00:00+01:00",
  to: "2026-12-02T15:00:00+01:00",
  timeZone: "Europe/Paris",
  apps: [{ name: "Chat", packageName: "com.example.chat", foregroundMs: 1_800_000 }],
} as const;

describe.skipIf(!url)("paired phone invocations", () => {
  const lease = { owner: "test-worker", fence: 1 };
  let db: ReturnType<typeof createDb>;
  let system: ReturnType<typeof asSystem<typeof db.prisma>>;
  let identity: { userId: string; spaceId: string; botId: string; threadId: string };
  let sessionId: string;
  const jobs = { enqueueIn: vi.fn(async () => undefined), cancelIn: vi.fn(async () => undefined) };
  let deps: {
    prisma: typeof db.prisma;
    jobs: typeof jobs;
    events: ReturnType<typeof createThreadEvents>;
  };

  beforeAll(async () => {
    db = createDb(url as string, {
      keyProvider: new LocalKeyProvider([{ id: "test-key", key: Buffer.alloc(32, 1) }]),
      encryptContent: true,
    });
    system = asSystem(db.prisma);
    deps = {
      prisma: db.prisma,
      jobs,
      events: createThreadEvents(db.prisma, new InMemoryRealtimeFanout()),
    };
    const { userId, spaceId, botId } = await provisionMessagingIdentity(system, {
      provider: "email",
      address: `phone-${randomUUID()}@example.test`,
    });
    // The runs here are in the person's own private chat with the bot, where Health is read.
    const chat = await system.thread.create({
      data: { spaceId, memberBotId: botId, memberUserId: userId, userId },
    });
    identity = { userId, spaceId, botId, threadId: chat.id };
    sessionId = randomUUID();
    await system.session.create({
      data: {
        id: sessionId,
        userId: identity.userId,
        token: randomUUID(),
        expiresAt: new Date(Date.now() + 60_000),
      },
    });
  });

  afterAll(async () => {
    if (identity) await system.user.delete({ where: { id: identity.userId } });
    if (db) await db.pool.end();
  });

  async function phone(
    granted = true,
    action: DeviceActionId = APP_USAGE_TODAY,
  ): Promise<PairedPhone & { token: string }> {
    const token = randomUUID();
    const device = await system.userDevice.create({
      data: {
        userId: identity.userId,
        name: "Test phone",
        platform: action === HEALTH_SUMMARY ? "ios" : "android",
        kind: "mobile",
        tokenHash: hashUserDeviceToken(token),
        sessionId,
        ...(granted ? { grants: { create: { action } } } : {}),
      },
    });
    return { id: device.id, userId: device.userId, platform: device.platform, sessionId, token };
  }

  async function runWithEffect() {
    const task = await system.task.create({
      data: { ...identity, prompt: "Phone fixture", status: "running" },
    });
    const run = await system.run.create({
      data: {
        ...identity,
        taskId: task.id,
        trigger: "user",
        status: "running",
        leaseOwner: lease.owner,
        leaseFence: lease.fence,
        leaseExpiresAt: new Date(Date.now() + 10 * 60_000),
      },
    });
    const effect = await system.externalEffect.create({
      data: {
        spaceId: identity.spaceId,
        runId: run.id,
        kind: "phone_app_usage",
        idempotencyKey: randomUUID(),
        status: "executing",
        request: {},
      },
    });
    return { run, effectId: effect.id };
  }

  function invoke(
    deviceId: string,
    parent = new AbortController().signal,
    request: { action: DeviceActionId; input: unknown } = {
      action: APP_USAGE_TODAY,
      input: { app: "Chat" },
    },
    options?: { waitMs: number },
  ) {
    return runWithEffect().then(({ run, effectId }) => ({
      effectId,
      answer: runAsTenant(identity, () =>
        invokeDevice(deps, run, lease, effectId, { deviceId, ...request }, parent, options),
      ),
    }));
  }

  const invocation = (effectId: string) =>
    vi.waitFor(async () => {
      const row = await system.deviceInvocation.findUnique({ where: { effectId } });
      if (!row) throw new Error("not recorded yet");
      return row;
    });

  const expire = (id: string) =>
    runAsTenant(identity, () => expireDeviceInvocation(deps, id, { cancelBackup: false }));

  const effect = (id: string) => system.externalEffect.findUniqueOrThrow({ where: { id } });

  it("hands claimed work to its phone and settles the run with the phone's answer", async () => {
    const mine = await phone();
    const { effectId, answer } = await invoke(mine.id);
    const recorded = await invocation(effectId);
    expect(jobs.enqueueIn).toHaveBeenCalled();

    const work = await claimDeviceWork(db.prisma, mine);
    expect(work).toEqual([
      expect.objectContaining({
        invocationId: recorded.id,
        action: APP_USAGE_TODAY,
        actionVersion: 1,
        input: { app: "Chat" },
      }),
    ]);
    expect(await claimDeviceWork(db.prisma, mine)).toEqual([]);
    expect(await submitDeviceResult(deps, mine, recorded.id, USAGE)).toBe(true);

    expect(await answer).toEqual(USAGE);
    expect(await effect(effectId)).toMatchObject({ status: "completed", result: USAGE });
    expect(
      await system.deviceInvocation.findUniqueOrThrow({ where: { id: recorded.id } }),
    ).toMatchObject({ phase: "succeeded", result: USAGE });
    expect(jobs.cancelIn).toHaveBeenCalled();
  });

  it("ignores a repeated or malformed answer", async () => {
    const mine = await phone();
    const { effectId, answer } = await invoke(mine.id);
    const recorded = await invocation(effectId);
    await claimDeviceWork(db.prisma, mine);
    expect(await submitDeviceResult(deps, mine, recorded.id, { status: "ok" })).toBe(false);
    expect(await submitDeviceResult(deps, mine, recorded.id, USAGE)).toBe(true);
    expect(
      await submitDeviceResult(deps, mine, recorded.id, { status: "permission_required" }),
    ).toBe(false);
    expect(await answer).toEqual(USAGE);
  });

  it("keeps work away from another phone of the same user", async () => {
    const mine = await phone();
    const other = await phone();
    const { effectId, answer } = await invoke(mine.id);
    const recorded = await invocation(effectId);
    expect(await claimDeviceWork(db.prisma, other)).toEqual([]);
    await claimDeviceWork(db.prisma, mine);
    expect(await submitDeviceResult(deps, other, recorded.id, USAGE)).toBe(false);
    expect(await submitDeviceResult(deps, mine, recorded.id, USAGE)).toBe(true);
    await answer;
  });

  it("sends nothing to a phone that is revoked or no longer granted", async () => {
    const revoked = await phone();
    await system.userDevice.update({ where: { id: revoked.id }, data: { revokedAt: new Date() } });
    const ungranted = await phone(false);
    for (const target of [revoked, ungranted]) {
      const { effectId, answer } = await invoke(target.id);
      expect(await answer).toEqual(PHONE_UNAVAILABLE);
      expect(await effect(effectId)).toMatchObject({ status: "completed" });
      expect(await system.deviceInvocation.findUnique({ where: { effectId } })).toBeNull();
    }
    expect(
      await pairedPhone(db.prisma, revoked.token, { userId: identity.userId, sessionId }),
    ).toBeNull();

    const later = await phone();
    const { effectId } = await invoke(later.id);
    const recorded = await invocation(effectId);
    await system.deviceGrant.deleteMany({ where: { deviceId: later.id } });
    expect(await claimDeviceWork(db.prisma, later)).toEqual([]);
    expect(await submitDeviceResult(deps, later, recorded.id, USAGE)).toBe(false);
    await expire(recorded.id);
  });

  it("refuses an answer that arrives after the deadline", async () => {
    const mine = await phone();
    const { effectId } = await invoke(mine.id);
    const recorded = await invocation(effectId);
    await claimDeviceWork(db.prisma, mine);
    await system.deviceInvocation.update({
      where: { id: recorded.id },
      data: { deadline: new Date(Date.now() - 1_000) },
    });
    expect(await submitDeviceResult(deps, mine, recorded.id, USAGE)).toBe(false);
    expect(await expire(recorded.id)).toEqual(NO_ANSWER);
  });

  it("refuses a phone revoked after it authenticated", async () => {
    const mine = await phone();
    const { effectId } = await invoke(mine.id);
    const recorded = await invocation(effectId);
    await system.userDevice.update({ where: { id: mine.id }, data: { revokedAt: new Date() } });
    expect(await claimDeviceWork(db.prisma, mine)).toEqual([]);
    expect(await setPhoneGrant(db.prisma, mine, APP_USAGE_TODAY, true)).toEqual({
      paired: false,
      grants: [],
    });
    await expire(recorded.id);
  });

  it("names the phone only under the sign-in that paired it", async () => {
    const mine = await phone();
    const session = { userId: identity.userId, sessionId };
    expect(await pairedPhone(db.prisma, mine.token, session)).toMatchObject({ id: mine.id });
    expect(
      await pairedPhone(db.prisma, mine.token, { ...session, sessionId: randomUUID() }),
    ).toBeNull();
  });

  it("settles unanswered work without sending it again", async () => {
    const mine = await phone();
    const waiting = new AbortController();
    const unclaimed = await invoke(mine.id, waiting.signal);
    const claimed = await invoke(mine.id, waiting.signal);
    const unclaimedRow = await invocation(unclaimed.effectId);
    const claimedRow = await invocation(claimed.effectId);
    await system.deviceInvocation.update({
      where: { id: unclaimedRow.id },
      data: { deadline: new Date(Date.now() - 1) },
    });
    expect((await claimDeviceWork(db.prisma, mine)).map((work) => work.invocationId)).toEqual([
      claimedRow.id,
    ]);
    waiting.abort();
    await Promise.allSettled([unclaimed.answer, claimed.answer]);

    expect(await expire(unclaimedRow.id)).toEqual(NOT_STARTED);
    expect(await expire(claimedRow.id)).toEqual(NO_ANSWER);
    expect(await effect(unclaimed.effectId)).toMatchObject({ result: NOT_STARTED });
    expect(await effect(claimed.effectId)).toMatchObject({ result: NO_ANSWER });
    const phases = await system.deviceInvocation.findMany({
      where: { id: { in: [unclaimedRow.id, claimedRow.id] } },
      select: { id: true, phase: true },
    });
    expect(Object.fromEntries(phases.map((row) => [row.id, row.phase]))).toEqual({
      [unclaimedRow.id]: "expired",
      [claimedRow.id]: "uncertain",
    });
    expect(await submitDeviceResult(deps, mine, claimedRow.id, USAGE)).toBe(false);
    expect(await claimDeviceWork(db.prisma, mine)).toEqual([]);
  });

  it("stores a fresh Health read and answers from storage, with or without the phone", async () => {
    const iphone = await phone(true, HEALTH_SUMMARY);
    await system.healthBotAccess.create({
      data: { userId: identity.userId, botId: identity.botId },
    });
    const read = { action: HEALTH_SUMMARY, input: { metrics: ["steps"], days: 3 } } as const;
    const today = new Date().toISOString().slice(0, 10);

    const fresh = await invoke(iphone.id, undefined, read);
    const recorded = await invocation(fresh.effectId);
    await claimDeviceWork(db.prisma, iphone);
    const snapshot = {
      status: "ok",
      from: today,
      through: today,
      readAt: new Date().toISOString(),
      timeZone: "UTC",
      metrics: { steps: { days: [{ date: today, total: 4321 }], sources: [] } },
    };
    expect(await submitDeviceResult(deps, iphone, recorded.id, snapshot)).toBe(true);
    expect(await fresh.answer).toMatchObject({ steps: { total: "4321 steps" } });
    expect(await fresh.answer).not.toHaveProperty("phone");
    // The delivery row keeps the outcome, never the values.
    expect(
      (await system.deviceInvocation.findUniqueOrThrow({ where: { id: recorded.id } })).result,
    ).toEqual({ status: "ok" });
    expect(
      (await system.thread.findUniqueOrThrow({ where: { id: identity.threadId } })).healthReadAt,
    ).not.toBeNull();

    // A phone that stays silent costs the run only freshness.
    const silent = await invoke(iphone.id, undefined, read, { waitMs: 1 });
    expect(await silent.answer).toMatchObject({
      phone: expect.stringContaining("did not answer"),
      steps: { total: "4321 steps" },
    });
    expect(await effect(silent.effectId)).toMatchObject({
      status: "completed",
      result: { steps: { total: "4321 steps" } },
    });

    // Taking the bot off the list stops the next read, whatever is stored.
    await system.healthBotAccess.deleteMany({ where: { userId: identity.userId } });
    const refused = await invoke(iphone.id, undefined, read, { waitMs: 1 });
    expect(await refused.answer).toMatchObject({
      error: expect.stringContaining("has not let this bot"),
    });
  });
});
