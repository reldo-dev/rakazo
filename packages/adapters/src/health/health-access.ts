import { OPENAI_COMPATIBLE_PROVIDER_ID } from "@rakazo/contracts";
import type { Prisma } from "@rakazo/db";
import { isPrivateBot } from "@rakazo/db";
import { isPrivateOpenAiCompatibleHostname } from "../models/endpoints/openai-compatible-url.js";
import { localBaseUrl } from "../runtime/pi/models/pi-local-provider.js";
import { LOCAL_PROVIDER_ID } from "../runtime/pi/models/pi-local-provider-id.js";

/**
 * Whether a model's requests stay on the user's own network: Rakazo's local models or an
 * OpenAI-compatible endpoint on a private host. Health answers reach no other model, since the
 * whole conversation, those answers included, goes to whichever model runs the next turn.
 */
export function modelKeepsHealthPrivate(model: { provider: string; baseUrl?: string }): boolean {
  // The scripted runtime answers from canned text and sends nothing anywhere.
  if (model.provider === "scripted") return true;
  const endpoint =
    model.provider === LOCAL_PROVIDER_ID
      ? (model.baseUrl ?? localBaseUrl())
      : model.provider === OPENAI_COMPATIBLE_PROVIDER_ID
        ? model.baseUrl
        : undefined;
  if (!endpoint) return false;
  try {
    return isPrivateOpenAiCompatibleHostname(new URL(endpoint).hostname);
  } catch {
    return false;
  }
}

type HealthThread = {
  spaceId: string;
  botId: string | null;
  memberUserId: string | null;
  groupId: string | null;
  externalConversationId: string | null;
  helperBotId: string | null;
};

/**
 * Whether only the owner reads this chat. Their own private chat with a bot qualifies whoever
 * else is in the Space: it is never handed over, and joining shows it to nobody. A bot's shared
 * chat, which every member of its Space reads, qualifies while the bot is theirs and they are the
 * Space's one member, which `soleReader` answers; the database then lets nobody join while it
 * holds Health answers (see lockSoleSpaceReader). A group, an outside conversation, a helper's
 * chat and another member's private chat never qualify.
 */
export async function healthChatIsPrivate(
  owner: string,
  thread: HealthThread,
  /** The shared chat's bot. A bot that gives each member a private chat hides its shared one. */
  bot: { id: string; userId: string; conversationMode: string } | null,
  soleReader: (spaceId: string) => Promise<boolean>,
): Promise<boolean> {
  if (thread.groupId || thread.externalConversationId || thread.helperBotId) return false;
  if (thread.memberUserId) return thread.memberUserId === owner;
  return (
    bot?.id === thread.botId &&
    bot.userId === owner &&
    !isPrivateBot(bot) &&
    (await soleReader(thread.spaceId))
  );
}

/** Whose Health data a run reads, and whether it may ask their phone for a fresh read first. */
export type HealthReader = { owner: string; live: boolean };

/**
 * Whose Health data a run may read, by how it started: the owner's own message in the app, or a
 * scheduled routine of theirs in a bot of theirs. A webhook, a chat app, a watch, another bot or
 * another member reads nothing. Only an open, unlocked phone answers, so only a run its owner is
 * waiting on asks the phone; a routine reads what the phone uploaded.
 */
export function healthReader(run: {
  /** The trigger of the conversation's run: a helper answers for the run that started it. */
  trigger: string;
  sourceRole: string | undefined;
  nonOwnerChatRun: boolean;
  runUserId: string;
  botUserId: string;
  /** The owner of the scheduled routine this run is, when it is one. */
  routineOwnerId: string | undefined;
}): HealthReader | undefined {
  if (run.nonOwnerChatRun || run.runUserId !== run.botUserId) return undefined;
  if (run.trigger === "routine")
    return run.routineOwnerId === run.runUserId ? { owner: run.runUserId, live: false } : undefined;
  return (run.trigger === "user" || run.trigger === "follow_up") && run.sourceRole === "user"
    ? { owner: run.runUserId, live: true }
    : undefined;
}

/** Whether `owner` put this bot on their Health allow-list. */
export async function botMayReadHealth(
  prisma: Pick<Prisma.TransactionClient, "healthBotAccess">,
  owner: string,
  botId: string,
): Promise<boolean> {
  return (await prisma.healthBotAccess.count({ where: { userId: owner, botId } })) > 0;
}
