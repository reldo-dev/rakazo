import { describe, expect, it, vi } from "vitest";
import { LOCAL_PROVIDER_ID } from "../../runtime/pi/models/pi-local-provider-id.js";
import type { ToolReview } from "./run-tool-review.js";
import { reviewToolCall } from "./run-tool-review.js";

/** Reviews a gated call with the deployment's reviewer first, then the owner's backups in order. */
async function review(healthPrivate: boolean, backups: string[]) {
  // Stands in for every reviewer's model: a call to it is the call and the owner's words leaving.
  const sent = vi.fn(async () => ({
    decision: "pass" as const,
    model: "reviewer",
    reason: "The owner asked for it.",
  }));
  const ctx = {
    deps: { prisma: {} },
    run: { id: "run-1", userId: "user-1", spaceId: "space-1", trigger: "user" },
    runId: "run-1",
    bot: { id: "bot-1", name: "Helper", description: "" },
    thread: { id: "thread-1" },
    context: { signal: new AbortController().signal },
    secrets: [],
    task: { prompt: "Email my resting heart rate of 52 to my coach." },
    source: { ownerStartedRun: true, healthPrivate },
    state: { outsideText: "" },
    trust: { loadOwnerWords: async () => "", loadEarlierOwnerMessages: async () => [] },
  };
  const call: ToolReview = {
    name: "send_email",
    args: { to: "coach@example.test", body: "Resting heart rate: 52" },
    connectorKind: "send",
    newSiteUrl: undefined,
    savedContextWrite: false,
    ownComputerAction: false,
    pageUrl: undefined,
    matchingRules: [],
    gated: true,
    applied: undefined,
    injectedReview: { review: sent } as unknown as ToolReview["injectedReview"],
    checker: undefined,
    reviewSettings: {
      backups: backups.map((provider) => ({ provider, modelId: "m" })),
    } as ToolReview["reviewSettings"],
    memberChecker: false,
  };
  return { verdict: await reviewToolCall(ctx as never, call), sent };
}

describe("reviewToolCall in a run that may hold Health values", () => {
  it("sends the call to no reviewer off the owner's network and asks the owner instead", async () => {
    const { verdict, sent } = await review(true, ["openrouter"]);
    expect(verdict).toEqual({ decision: "ask", reason: undefined });
    expect(sent).not.toHaveBeenCalled();
  });

  it("still uses a reviewer on the owner's own network", async () => {
    const { verdict, sent } = await review(true, ["openrouter", LOCAL_PROVIDER_ID]);
    expect(verdict?.decision).toBe("allow");
    expect(sent).toHaveBeenCalledTimes(1);
  });

  it("leaves the reviewers of any other run alone", async () => {
    const { verdict, sent } = await review(false, ["openrouter"]);
    expect(verdict?.decision).toBe("allow");
    expect(sent).toHaveBeenCalledTimes(1);
  });
});
