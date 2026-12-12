import {
  deleteStoredHealth,
  healthDataGeneration,
  healthStatus,
  pairedPhone,
  setBotHealthAccess,
  syncHealthSnapshot,
} from "@rakazo/adapters";
import { accountPreferencesChangesScope } from "@rakazo/db";
import type { RouterContext } from "./context.js";

/** The signed-in user's own Health data. Only their paired iPhone writes it, only they manage it. */
export function healthRoutes(ctx: RouterContext) {
  const { deps, authed } = ctx;
  // The settings screens read status again on this signal; it carries nothing.
  const changed = (userId: string) =>
    deps.events.publishSpaceChange?.(accountPreferencesChangesScope(userId), "preferences");
  return {
    healthData: {
      sync: authed.healthData.sync.handler(async ({ context, input }) => {
        const phone = await pairedPhone(deps.prisma, input.deviceToken, {
          userId: context.actor.userId,
          sessionId: context.sessionId,
        });
        const synced = phone
          ? await syncHealthSnapshot(deps.prisma, phone, input.snapshot)
          : {
              accepted: false,
              generation: await healthDataGeneration(deps.prisma, context.actor.userId),
            };
        if (synced.accepted) await changed(context.actor.userId);
        return synced;
      }),
      status: authed.healthData.status.handler(({ context }) =>
        healthStatus(deps.prisma, context.actor.userId),
      ),
      setBotAccess: authed.healthData.setBotAccess.handler(async ({ context, input }) => {
        await setBotHealthAccess(deps.prisma, context.actor.userId, input);
        await changed(context.actor.userId);
        return healthStatus(deps.prisma, context.actor.userId);
      }),
      deleteData: authed.healthData.deleteData.handler(async ({ context }) => {
        await deleteStoredHealth(deps.prisma, context.actor.userId);
        await changed(context.actor.userId);
        return healthStatus(deps.prisma, context.actor.userId);
      }),
    },
  };
}
