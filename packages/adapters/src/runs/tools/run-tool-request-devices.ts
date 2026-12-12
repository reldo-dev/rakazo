import { APP_USAGE_TODAY, HEALTH_SUMMARY } from "@rakazo/contracts";
import { grantedPhones } from "../../devices/registry/paired-phones.js";
import { resolvePhoneTarget } from "../../devices/tools/phone-app-usage.js";
import {
  PHONE_APP_USAGE_TOOL,
  phoneAppUsageArgs,
} from "../../devices/tools/phone-app-usage.tool-definition.js";
import { botMayReadHealth } from "../../health/health-access.js";
import {
  HEALTH_BOT_NOT_ALLOWED,
  HEALTH_UNAVAILABLE,
  NO_HEALTH_PHONE,
} from "../../health/read-health.prompt.js";
import { READ_HEALTH_TOOL, readHealthArgs } from "../../health/read-health.tool-definition.js";
import { routineRunUsesOwnerComputer } from "../../routines/routine-owner-computer.js";
import type { RunContext } from "../assembly/run-context.js";
import { isSubagentToolExecution } from "../lifecycle/run-effects.js";
import { refusal } from "../turn/tool-refusal.js";

/**
 * Why the owner's own device is off in this run even though the run is theirs: a routine whose
 * permission was turned off or edited mid-run, or a routine or webhook task handed to the run.
 */
export async function ownerDeviceRefusal(
  ctx: RunContext,
  device: "computer" | "phone" | "Health data",
): Promise<string | undefined> {
  const { prisma } = ctx.deps;
  if (ctx.source.ownerComputerRoutine && !(await routineRunUsesOwnerComputer(prisma, ctx.run)))
    return `This routine no longer has permission to use the user's ${device}.`;
  const handedOver = await prisma.steeringMessage.findFirst({
    where: {
      runId: ctx.runId,
      claimedAt: { not: null },
      originTrigger: { in: ["routine", "webhook"] },
    },
    select: { id: true, originTrigger: true },
  });
  if (!handedOver) return undefined;
  const joined = handedOver.originTrigger === "webhook" ? "A webhook" : "A routine";
  return `${joined} joined this run, so the user's ${device} is off until the run ends.`;
}

/**
 * Checks a call to the owner's paired phone and names the one phone it reaches, before approval,
 * so the card and the effect name one device. Undefined for any other tool.
 */
export async function preparePhoneTool(
  ctx: RunContext,
  name: string,
  args: Record<string, unknown>,
  executionId: string,
): Promise<{ error: string } | { args: Record<string, unknown> } | undefined> {
  if (name === READ_HEALTH_TOOL) return prepareHealthRead(ctx, args, executionId);
  if (name !== PHONE_APP_USAGE_TOOL) return undefined;
  const owner = ctx.source.userComputerOwner;
  if (!owner || isSubagentToolExecution(executionId))
    return refusal("phone_unavailable", "The user's phone is not available in this run.");
  const refused = await ownerDeviceRefusal(ctx, "phone");
  if (refused) return refusal("phone_unavailable", refused);
  const input = phoneAppUsageArgs.safeParse(args);
  if (!input.success) return refusal("phone_args_invalid", input.error.issues[0]!.message);
  const target = await resolvePhoneTarget(
    ctx.deps.prisma,
    owner,
    APP_USAGE_TODAY,
    input.data.phone,
  );
  if ("error" in target) return refusal("phone_unavailable", target.error);
  return { args: { ...input.data, phone: target.deviceId } };
}

/**
 * The checks a Health read passes on every call, on top of the offer's: the run is still only
 * its owner's, and the owner still lets this bot read. A run the owner is waiting on also gets
 * the one phone to ask for a fresh read; with several phones and none named it reads what is
 * stored, which all of them upload to.
 */
async function prepareHealthRead(
  ctx: RunContext,
  args: Record<string, unknown>,
  executionId: string,
): Promise<{ error: string } | { args: Record<string, unknown> }> {
  const reader = ctx.source.healthReader;
  if (!reader || isSubagentToolExecution(executionId))
    return refusal("health_unavailable", HEALTH_UNAVAILABLE.error);
  const refused = await ownerDeviceRefusal(ctx, "Health data");
  if (refused) return refusal("health_unavailable", refused);
  if (await ctx.trust.receivedOutsideMessage())
    return refusal(
      "health_outside_message",
      "Health data is off once someone else's message joins the run.",
    );
  if (!(await botMayReadHealth(ctx.deps.prisma, reader.owner, ctx.bot.id)))
    return refusal("health_bot_not_allowed", HEALTH_BOT_NOT_ALLOWED.error);
  const input = readHealthArgs.safeParse(args);
  if (!input.success) return refusal("health_args_invalid", input.error.issues[0]!.message);
  const { phone: requested, ...read } = input.data;
  if (!reader.live) return { args: read };
  const phones = await grantedPhones(ctx.deps.prisma, reader.owner, HEALTH_SUMMARY);
  if (!phones.length) return refusal("health_unavailable", NO_HEALTH_PHONE.error);
  if (!requested) return { args: phones.length === 1 ? { ...read, phone: phones[0]!.id } : read };
  const target = await resolvePhoneTarget(ctx.deps.prisma, reader.owner, HEALTH_SUMMARY, requested);
  if ("error" in target) return refusal("health_unavailable", target.error);
  return { args: { ...read, phone: target.deviceId } };
}
