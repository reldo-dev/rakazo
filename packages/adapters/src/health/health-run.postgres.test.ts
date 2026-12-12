import { randomUUID } from "node:crypto";
import { HEALTH_SUMMARY } from "@rakazo/contracts";
import { asSystem, createDb, provisionMessagingIdentity, runAsTenant } from "@rakazo/db";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { resolveRunHealth } from "./health-run.js";
import { READ_HEALTH_TOOL } from "./read-health.tool-definition.js";

const url = process.env.VERIFY_DATABASE === "1" && process.env.DATABASE_URL;

const LOCAL = { provider: "openai-compatible", baseUrl: "http://192.168.1.20:8000/v1" };
const HOSTED = { provider: "openrouter" };

describe.skipIf(!url)("resolveRunHealth", () => {
  let db: ReturnType<typeof createDb>;
  let system: ReturnType<typeof asSystem<typeof db.prisma>>;
  type Identity = Awaited<ReturnType<typeof provisionMessagingIdentity>>;
  let alice: Identity;
  let bob: Identity;
  /** Alice's own private chat with her bot. */
  let privateChatId: string;

  const identity = () =>
    provisionMessagingIdentity(system, {
      provider: "email",
      address: `health-run-${randomUUID()}@example.test`,
    });

  type Change = Partial<Parameters<typeof resolveRunHealth>[1]>;
  const privateChat = (userId: string) =>
    system.thread.create({
      data: { spaceId: alice.spaceId, memberBotId: alice.botId, memberUserId: userId, userId },
    });
  /** Alice's own message in her private chat with her bot, on a model on her network. */
  async function resolve(change: Change = {}) {
    const chat = await system.thread.findUniqueOrThrow({ where: { id: privateChatId } });
    return runAsTenant(alice, () =>
      resolveRunHealth(db.prisma, {
        run: { trigger: "user", userId: alice.userId },
        bot: { id: alice.botId, userId: alice.userId, conversationMode: "shared" },
        trigger: "user",
        sourceRole: "user",
        nonOwnerChatRun: false,
        chats: [chat],
        models: [LOCAL, undefined],
        disabledBuiltinTools: new Set(),
        ...change,
      }),
    );
  }
  const routine = (made: {
    userId?: string;
    memberUserId: string | null;
    watch: unknown;
  }): Change => ({
    run: { trigger: "routine", userId: alice.userId, routine: { userId: alice.userId, ...made } },
    trigger: "routine",
    sourceRole: undefined,
  });

  beforeAll(async () => {
    db = createDb(url as string);
    system = asSystem(db.prisma);
    alice = await identity();
    bob = await identity();
    privateChatId = (await privateChat(alice.userId)).id;
  });

  afterAll(async () => {
    for (const user of [alice, bob])
      if (user) await system.user.delete({ where: { id: user.userId } });
    if (db) await db.pool.end();
  });

  it("offers Health only once the owner allowed the bot and a phone shares it", async () => {
    expect(await resolve()).toEqual({ healthRun: undefined, healthPrivate: false });
    await system.healthBotAccess.create({ data: { userId: alice.userId, botId: alice.botId } });
    expect((await resolve()).healthRun).toBeUndefined();
    await system.userDevice.create({
      data: {
        userId: alice.userId,
        name: "Synthetic iPhone",
        platform: "ios",
        kind: "mobile",
        tokenHash: randomUUID(),
        grants: { create: { action: HEALTH_SUMMARY } },
      },
    });
    expect(await resolve()).toEqual({
      healthRun: { owner: alice.userId, live: true },
      healthPrivate: true,
    });
  });

  it("lets the owner's scheduled routine read what is stored, and no watch or other member's routine", async () => {
    for (const own of [
      { memberUserId: alice.userId, watch: null },
      { memberUserId: null, watch: null },
    ])
      expect((await resolve(routine(own))).healthRun).toEqual({
        owner: alice.userId,
        live: false,
      });
    for (const other of [
      { memberUserId: alice.userId, watch: { kind: "command" } },
      { memberUserId: bob.userId, watch: null },
      { userId: bob.userId, memberUserId: null, watch: null },
    ])
      expect((await resolve(routine(other))).healthRun).toBeUndefined();
  });

  it("withholds Health from a hosted model, a bot with the tool off, and another member's run", async () => {
    for (const change of [
      { models: [HOSTED] },
      { models: [LOCAL, HOSTED] },
      { disabledBuiltinTools: new Set([READ_HEALTH_TOOL]) },
      { run: { trigger: "user", userId: bob.userId } },
      { trigger: "webhook" },
      { nonOwnerChatRun: true },
    ] satisfies Change[])
      expect(await resolve(change)).toEqual({ healthRun: undefined, healthPrivate: false });
  });

  it("keeps a chat that holds Health answers private even when this run reads nothing", async () => {
    await system.thread.update({
      where: { id: privateChatId },
      data: { healthReadAt: new Date() },
    });
    expect(await resolve({ models: [HOSTED] })).toEqual({
      healthRun: undefined,
      healthPrivate: true,
    });
    await system.thread.update({ where: { id: privateChatId }, data: { healthReadAt: null } });
  });

  it("offers Health in the bot's shared chat only while the owner is the Space's one member", async () => {
    const none = { healthRun: undefined, healthPrivate: false };
    const offered = { healthRun: { owner: alice.userId, live: true }, healthPrivate: true };
    const shared = await system.thread.findUniqueOrThrow({ where: { id: alice.threadId } });
    const own = await system.thread.findUniqueOrThrow({ where: { id: privateChatId } });
    expect(await resolve({ chats: [shared] })).toEqual(offered);
    expect(await resolve({ chats: [own, shared] })).toEqual(offered);
    // Its shared chat is hidden while a bot gives each member a private one.
    const privateBot = { id: alice.botId, userId: alice.userId, conversationMode: "private" };
    expect(await resolve({ chats: [shared], bot: privateBot })).toEqual(none);
    expect(await resolve({ chats: [await privateChat(bob.userId)] })).toEqual(none);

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
    expect(await resolve({ chats: [shared] })).toEqual(none);
    expect(await resolve({ chats: [own, shared] })).toEqual(none);
    expect(await resolve({ chats: [own] })).toEqual(offered);
  });
});
