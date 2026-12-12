import { HEALTH_SUMMARY } from "@rakazo/contracts";
import { invokeDevice } from "../devices/execution/device-invocations.js";
import type { RunContext } from "../runs/assembly/run-context.js";
import type { ToolCall } from "../runs/tools/run-tool-gate.js";
import { storedHealthAnswer } from "./health-answer.js";
import { HEALTH_UNAVAILABLE } from "./read-health.prompt.js";
import { readHealthArgs } from "./read-health.tool-definition.js";

/** How long an interactive read waits for the phone before answering from storage. */
const LIVE_READ_WAIT_MS = 10_000;

/**
 * Reads the owner's Health data for a run that passed the offer and the call-time checks. A run
 * the owner is waiting on first asks their phone, briefly; the answer always comes from storage.
 */
export async function readHealth(ctx: RunContext, call: ToolCall) {
  const { applied } = call;
  const reader = ctx.source.healthReader;
  const input = readHealthArgs.safeParse(call.args);
  if (!applied || !reader || !input.success) return call.finish(HEALTH_UNAVAILABLE);
  if (!call.claimedEffect) {
    const early = await call.claimOrReturn("intended");
    if (early !== undefined) return early;
  }
  const { phone, ...read } = input.data;
  if (reader.live && phone)
    return invokeDevice(
      ctx.deps,
      ctx.run,
      { owner: ctx.workerId, fence: ctx.fence },
      applied.effect.id,
      { deviceId: phone, action: HEALTH_SUMMARY, input: read },
      ctx.context.signal,
      { waitMs: LIVE_READ_WAIT_MS },
    );
  // The mark on the chat and the answer the run keeps land together or not at all.
  const answer = await ctx.deps.prisma.$transaction(async (tx) => {
    const stored = await storedHealthAnswer(
      tx,
      { ...read, userId: reader.owner, botId: ctx.bot.id, threadId: ctx.thread.id },
      "none",
    );
    return (await call.persistEffectResult(stored, tx)) ? stored : undefined;
  });
  return answer ?? call.finish(HEALTH_UNAVAILABLE);
}
