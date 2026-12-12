import { HEALTH_SUMMARY } from "@rakazo/contracts";
import type { PrismaClient } from "@rakazo/db";
import { soleSpaceMember } from "@rakazo/db";
import { bestEffort } from "@rakazo/logging";
import { grantedPhones } from "../devices/registry/paired-phones.js";
import type { HealthReader } from "./health-access.js";
import {
  botMayReadHealth,
  healthChatIsPrivate,
  healthReader,
  modelKeepsHealthPrivate,
} from "./health-access.js";
import { READ_HEALTH_TOOL } from "./read-health.tool-definition.js";

/** Shown to the user when a turn cannot start in a chat that holds Health answers. */
export const HEALTH_CHAT_NEEDS_PRIVATE_MODEL =
  "This chat holds Apple Health answers, so it only runs on a model on your own network. Switch back to a local model, or clear the chat to use this one.";

type HealthChat = Parameters<typeof healthChatIsPrivate>[1] & {
  id: string;
  healthReadAt: Date | null;
};
type RunModel = { provider: string; baseUrl?: string };

/**
 * What Health means for one run. `healthRun` is whose data it is offered: the run must be its
 * owner's own (see healthReader), in a bot they allowed, while a phone of theirs shares Health,
 * in chats only they read (the one the run answers and the one it writes to), on models on their
 * own network, since the answer stays in the conversation every later turn sends.
 * `healthPrivate` also holds for a chat a bot already read Health in, whatever this run may do:
 * its backups stay on the owner's own network too.
 */
export async function resolveRunHealth(
  prisma: PrismaClient,
  input: {
    run: {
      trigger: string;
      userId: string;
      routine?: { userId: string; memberUserId: string | null; watch: unknown } | null;
    };
    bot: { id: string; userId: string; conversationMode: string };
    /** The trigger of the conversation's run: a helper answers for the run that started it. */
    trigger: string;
    sourceRole: string | undefined;
    nonOwnerChatRun: boolean;
    chats: readonly HealthChat[];
    models: readonly (RunModel | undefined)[];
    disabledBuiltinTools: ReadonlySet<string>;
  },
): Promise<{ healthRun: HealthReader | undefined; healthPrivate: boolean }> {
  const { run, bot } = input;
  const chats = [...new Map(input.chats.map((chat) => [chat.id, chat])).values()];
  const reader = healthReader({
    trigger: input.trigger,
    sourceRole: input.sourceRole,
    nonOwnerChatRun: input.nonOwnerChatRun,
    runUserId: run.userId,
    botUserId: bot.userId,
    // A watch brings what it watched into the run, so only a schedule's own prompt reads Health.
    // One made in a private chat is that member's, whoever owns its row.
    routineOwnerId:
      run.trigger === "routine" && run.routine?.watch === null
        ? (run.routine.memberUserId ?? run.routine.userId)
        : undefined,
  });
  const offered =
    reader &&
    !input.disabledBuiltinTools.has(READ_HEALTH_TOOL) &&
    input.models.every((model) => !model || modelKeepsHealthPrivate(model)) &&
    (await bestEffort(
      "check the run's Health access",
      (async () =>
        (await botMayReadHealth(prisma, reader.owner, bot.id)) &&
        (await grantedPhones(prisma, reader.owner, HEALTH_SUMMARY)).length > 0 &&
        // The answer checks again under a lock: someone may join while the run works.
        (
          await Promise.all(
            chats.map((chat) =>
              healthChatIsPrivate(reader.owner, chat, bot, (spaceId) =>
                soleSpaceMember(prisma, { spaceId, userId: reader.owner }),
              ),
            ),
          )
        ).every(Boolean))(),
    ));
  const healthRun = offered ? reader : undefined;
  return {
    healthRun,
    healthPrivate: Boolean(healthRun) || chats.some((chat) => chat.healthReadAt),
  };
}

/**
 * Tools whose text leaves the chat: to another bot, a group or an agent, on a model and in a chat
 * not this one's, or into memory, which other chats read on whatever model they run on.
 */
const TEXT_LEAVING_TOOLS = new Set([
  "message_bot",
  "handoff_to_bot",
  "post_to_group",
  "message_agent",
  "cloud_agent_launch",
  "cloud_agent_reply",
  "spawn_bot",
  "create_child_routine",
  "remember",
  "suggest_team_learning",
]);

/**
 * Whether the owner sees this call before it runs: nothing knows the model or the readers on the
 * other side, so a run that may hold Health values sends them text only with the owner's say.
 */
export function healthTextLeaves(run: { healthPrivate: boolean }, toolName: string): boolean {
  return run.healthPrivate && TEXT_LEAVING_TOOLS.has(toolName);
}

/** Why a turn may not start on `model` in these chats, when one of them holds Health answers. */
export function healthChatModelRefusal(
  chats: readonly { healthReadAt: Date | null }[],
  model: RunModel,
): string | undefined {
  return chats.some((chat) => chat.healthReadAt) && !modelKeepsHealthPrivate(model)
    ? HEALTH_CHAT_NEEDS_PRIVATE_MODEL
    : undefined;
}
