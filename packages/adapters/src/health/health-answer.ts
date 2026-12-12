import type { HealthReadResult } from "@rakazo/contracts";
import { HEALTH_SUMMARY, HealthReadInput, PAIRED_DEVICE_KIND } from "@rakazo/contracts";
import type { Prisma } from "@rakazo/db";
import { lockSoleSpaceReader } from "@rakazo/db";
import { botMayReadHealth, healthChatIsPrivate } from "./health-access.js";
import { readStoredHealth, storeHealthSnapshot } from "./health-store.js";
import type { LivePhoneRead } from "./read-health.prompt.js";
import {
  HEALTH_BOT_NOT_ALLOWED,
  HEALTH_UNAVAILABLE,
  healthAnswerForModel,
  holdsHealthValues,
  NO_HEALTH_PHONE,
} from "./read-health.prompt.js";

type Tx = Prisma.TransactionClient;

type HealthRead = HealthReadInput & { userId: string; botId: string; threadId: string };

/**
 * Answers a Health read from what is stored, in the caller's transaction. Every answer a run gets
 * comes through here, so the two things the owner can turn off are checked here, last: a phone of
 * theirs still lets bots read Health, and this bot is still on their list. So is the chat, which
 * only the owner may read, whatever asked. A chat that receives values is marked, which keeps its
 * later turns on models on the owner's own network and, for a shared chat, anyone else out of its
 * Space. The caller's transaction is read committed, as lockSoleSpaceReader needs.
 */
export async function storedHealthAnswer(
  tx: Tx,
  read: HealthRead,
  live: LivePhoneRead,
  now = new Date(),
) {
  const [phones, allowed] = await Promise.all([
    tx.userDevice.count({
      where: {
        userId: read.userId,
        revokedAt: null,
        kind: PAIRED_DEVICE_KIND.mobile,
        grants: { some: { action: HEALTH_SUMMARY } },
      },
    }),
    botMayReadHealth(tx, read.userId, read.botId),
  ]);
  if (!phones) return NO_HEALTH_PHONE;
  if (!allowed) return HEALTH_BOT_NOT_ALLOWED;
  const chat = await tx.thread.findUnique({
    where: { id: read.threadId },
    select: {
      spaceId: true,
      botId: true,
      memberUserId: true,
      groupId: true,
      externalConversationId: true,
      helperBotId: true,
      bot: { select: { id: true, userId: true, conversationMode: true } },
    },
  });
  // A shared chat's Space stays locked until the mark below commits, so nobody joins in between.
  const soleReader = (spaceId: string) => lockSoleSpaceReader(tx, { spaceId, userId: read.userId });
  if (!chat || !(await healthChatIsPrivate(read.userId, chat, chat.bot, soleReader)))
    return HEALTH_UNAVAILABLE;
  const stored = await readStoredHealth(tx, read.userId, read, now);
  if (holdsHealthValues(stored))
    await tx.thread.updateMany({
      where: { id: read.threadId, healthReadAt: null },
      data: { healthReadAt: now },
    });
  return healthAnswerForModel(stored, { now, live });
}

/**
 * What a run sees once its request to the phone ended. A fresh read is stored like any upload,
 * and the answer comes from storage either way, so a phone that is locked or closed costs the
 * run only freshness. `result` is null when the phone never answered.
 */
export async function healthReadOutcome(
  tx: Tx,
  invocation: { userId: string; runId: string; input: unknown },
  result: HealthReadResult | null,
) {
  const input = HealthReadInput.safeParse(invocation.input);
  const run = await tx.run.findUnique({
    where: { id: invocation.runId },
    select: { userId: true, botId: true, threadId: true },
  });
  if (!input.success || run?.userId !== invocation.userId) return HEALTH_UNAVAILABLE;
  if (result?.status === "ok") await storeHealthSnapshot(tx, invocation.userId, result);
  const live: LivePhoneRead = !result
    ? "no_answer"
    : result.status === "ok"
      ? "refreshed"
      : result.status;
  return storedHealthAnswer(
    tx,
    { ...input.data, userId: invocation.userId, botId: run.botId, threadId: run.threadId },
    live,
  );
}
