import { ClientError } from "@rakazo/core";
import type { Prisma } from "../database/client.js";
import { databaseErrorCode } from "../threads/messages.js";

/** What the refuse_health_chat_reader trigger raises. */
const NEW_READER_REFUSED = "RKZ02";

/**
 * Every member of a Space reads its shared chats, and one that holds Apple Health answers is its
 * owner's alone. So the Space takes no new member until that chat is cleared.
 */
class HealthChatKeepsSpaceClosedError extends ClientError {
  constructor() {
    super(
      "CONFLICT",
      "A chat in this Space holds Apple Health answers, so nobody else can join until its owner clears that chat.",
    );
    this.name = "HealthChatKeepsSpaceClosedError";
  }
}

/** For a join's `.catch`: the database refuses a new member of such a Space. */
export function newReaderRefused(error: unknown): never {
  if (databaseErrorCode(error) === NEW_READER_REFUSED) throw new HealthChatKeepsSpaceClosedError();
  throw error;
}

/** Refuses an invite nobody could accept, with what the owner can do about it. */
export async function assertSpaceTakesMembers(
  tx: Pick<Prisma.TransactionClient, "thread">,
  spaceId: string,
): Promise<void> {
  const held = await tx.thread.findFirst({
    where: { spaceId, memberUserId: null, healthReadAt: { not: null } },
    select: { id: true },
  });
  if (held) throw new HealthChatKeepsSpaceClosedError();
}

/** Whether `userId` is the one member of the Space, and so the one reader of its shared chats. */
export async function soleSpaceMember(
  db: Pick<Prisma.TransactionClient, "spaceMember">,
  input: { spaceId: string; userId: string },
): Promise<boolean> {
  const members = await db.spaceMember.findMany({
    where: { spaceId: input.spaceId },
    select: { userId: true },
    take: 2,
  });
  return members.length === 1 && members[0]?.userId === input.userId;
}

/**
 * soleSpaceMember, held until this transaction ends. Rewriting the Space's row locks it against
 * the join trigger, which locks it too: a join that came first has committed and is counted
 * here, and one that comes later waits for this transaction, so it finds the mark a Health read
 * leaves. The rewrite also fails a serializable join that began earlier and would not see that
 * mark, and its retry does. Call it in a read-committed transaction, where the count sees what
 * the wait let commit.
 */
export async function lockSoleSpaceReader(
  tx: Pick<Prisma.TransactionClient, "$executeRaw" | "spaceMember">,
  input: { spaceId: string; userId: string },
): Promise<boolean> {
  await tx.$executeRaw`UPDATE "spaces" SET "name" = "name" WHERE "id" = ${input.spaceId}`;
  return soleSpaceMember(tx, input);
}
