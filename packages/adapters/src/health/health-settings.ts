import type { HealthSnapshot, HealthStatus } from "@rakazo/contracts";
import { HEALTH_SUMMARY, HealthMetric, PAIRED_DEVICE_KIND } from "@rakazo/contracts";
import { ClientError } from "@rakazo/core";
import type { PrismaClient } from "@rakazo/db";
import { runAsSystem } from "@rakazo/db";
import type { PairedPhone } from "../devices/registry/paired-phones.js";
import { grantedPhones } from "../devices/registry/paired-phones.js";
import { deleteHealthData, healthDataGeneration, storeHealthSnapshot } from "./health-store.js";

export class HealthBotNotOwnedError extends ClientError {
  constructor() {
    super("NOT_FOUND", "That bot is not one of yours.");
  }
}

const isoDay = (date: Date) => date.toISOString().slice(0, 10);

/**
 * Stores what a paired iPhone read, while the phone still lets bots read Health. The grant is
 * held for the write, so turning it off stops an upload that has not landed yet. The generation
 * is read after the write, under the lock a delete takes: an upload it names is still stored.
 */
export async function syncHealthSnapshot(
  prisma: PrismaClient,
  phone: PairedPhone,
  snapshot: HealthSnapshot,
): Promise<{ accepted: boolean; generation: number }> {
  return prisma.$transaction(async (tx) => {
    const [granted] = await tx.$queryRaw<{ id: string }[]>`
      SELECT d.id FROM user_devices d
      JOIN device_grants g ON g."deviceId" = d.id AND g.action = ${HEALTH_SUMMARY}
      WHERE d.id = ${phone.id} AND d."userId" = ${phone.userId} AND d."revokedAt" IS NULL
        AND d.kind = ${PAIRED_DEVICE_KIND.mobile} AND d."sessionId" = ${phone.sessionId}
      FOR SHARE OF d, g`;
    if (granted) await storeHealthSnapshot(tx, phone.userId, snapshot);
    return {
      accepted: Boolean(granted),
      generation: await healthDataGeneration(tx, phone.userId),
    };
  });
}

/**
 * What the server holds of the user's Health data, and which of their own bots may read it. Only
 * bots with a chat only the user reads are listed: those that give each member a private chat,
 * and those in a Space the user is alone in, whose shared chat reads Health (healthChatIsPrivate).
 */
export async function healthStatus(prisma: PrismaClient, userId: string): Promise<HealthStatus> {
  const [phones, states, generation, allowed, bots] = await Promise.all([
    grantedPhones(prisma, userId, HEALTH_SUMMARY),
    prisma.healthSyncState.findMany({ where: { userId } }),
    healthDataGeneration(prisma, userId),
    prisma.healthBotAccess.findMany({ where: { userId }, select: { botId: true } }),
    // Their bots live in every Space they belong to, and a tenant reads only one.
    runAsSystem("list a user's own bots for Health access", () =>
      prisma.bot.findMany({
        where: {
          userId,
          archivedAt: null,
          space: { deletingAt: null, memberships: { some: { userId } } },
          OR: [{ conversationMode: "private" }, { space: { memberships: { every: { userId } } } }],
        },
        orderBy: [{ name: "asc" }, { id: "asc" }],
        select: { id: true, name: true },
      }),
    ),
  ]);
  const allowedBots = new Set(allowed.map((row) => row.botId));
  return {
    phoneGranted: phones.length > 0,
    generation,
    metrics: HealthMetric.options.flatMap((metric) => {
      const state = states.find((candidate) => candidate.metric === metric);
      return state
        ? [
            {
              metric,
              coveredFrom: isoDay(state.coveredFrom),
              coveredThrough: isoDay(state.coveredThrough),
              syncedAt: state.syncedAt.toISOString(),
              latestSampleAt: state.latestSampleAt?.toISOString() ?? null,
            },
          ]
        : [];
    }),
    bots: bots.map((bot) => ({ botId: bot.id, name: bot.name, allowed: allowedBots.has(bot.id) })),
  };
}

/** Puts one of the user's own bots on their Health allow-list, or takes it off. */
export async function setBotHealthAccess(
  prisma: PrismaClient,
  userId: string,
  { botId, allowed }: { botId: string; allowed: boolean },
): Promise<void> {
  if (!allowed) {
    await prisma.healthBotAccess.deleteMany({ where: { userId, botId } });
    return;
  }
  const own = await runAsSystem("check that a bot is the user's own", () =>
    prisma.bot.count({ where: { id: botId, userId } }),
  );
  if (!own) throw new HealthBotNotOwnedError();
  await prisma.healthBotAccess.createMany({ data: { userId, botId }, skipDuplicates: true });
}

/** Deletes everything the phone uploaded. Chats that quoted it and the allow-list stay. */
export function deleteStoredHealth(prisma: PrismaClient, userId: string): Promise<void> {
  return prisma.$transaction((tx) => deleteHealthData(tx, userId));
}
