import { describe, expect, it } from "vitest";
import { healthChatIsPrivate, healthReader, modelKeepsHealthPrivate } from "./health-access.js";

describe("modelKeepsHealthPrivate", () => {
  it("allows models on the user's own network", () => {
    expect(
      modelKeepsHealthPrivate({ provider: "local", baseUrl: "http://127.0.0.1:8080/v1" }),
    ).toBe(true);
    expect(
      modelKeepsHealthPrivate({
        provider: "openai-compatible",
        baseUrl: "http://100.101.1.2:8000/v1",
      }),
    ).toBe(true);
    expect(
      modelKeepsHealthPrivate({ provider: "openai-compatible", baseUrl: "http://192.168.1.20/v1" }),
    ).toBe(true);
  });

  it("refuses hosted providers and endpoints it cannot place", () => {
    expect(modelKeepsHealthPrivate({ provider: "anthropic" })).toBe(false);
    expect(modelKeepsHealthPrivate({ provider: "openrouter" })).toBe(false);
    expect(modelKeepsHealthPrivate({ provider: "openai-compatible" })).toBe(false);
    expect(
      modelKeepsHealthPrivate({
        provider: "openai-compatible",
        baseUrl: "https://api.example.com/v1",
      }),
    ).toBe(false);
    expect(
      modelKeepsHealthPrivate({ provider: "local", baseUrl: "https://models.example.com/v1" }),
    ).toBe(false);
  });
});

describe("healthChatIsPrivate", () => {
  const chat = {
    memberUserId: null,
    groupId: null,
    externalConversationId: null,
    helperBotId: null,
  };

  it("counts only the owner's own private chat with a bot", () => {
    expect(healthChatIsPrivate("owner", { ...chat, memberUserId: "owner" })).toBe(true);
    expect(healthChatIsPrivate("owner", { ...chat, memberUserId: "member" })).toBe(false);
    // A bot's shared chat, which whoever joins its Space later reads.
    expect(healthChatIsPrivate("owner", chat)).toBe(false);
  });

  it("never counts a group, an outside conversation or a helper's chat", () => {
    const own = { ...chat, memberUserId: "owner" };
    for (const thread of [
      { ...own, groupId: "group" },
      { ...own, externalConversationId: "conversation" },
      { ...own, helperBotId: "bot" },
    ])
      expect(healthChatIsPrivate("owner", thread)).toBe(false);
  });
});

describe("healthReader", () => {
  const ownMessage = {
    trigger: "user",
    sourceRole: "user",
    nonOwnerChatRun: false,
    runUserId: "owner",
    botUserId: "owner",
    routineMemberUserId: undefined,
  };
  const ownRoutine = {
    ...ownMessage,
    trigger: "routine",
    sourceRole: undefined,
    routineMemberUserId: "owner",
  };

  it("lets the owner's message ask their phone, and their private chat's routine read what is stored", () => {
    expect(healthReader(ownMessage)).toEqual({ owner: "owner", live: true });
    expect(healthReader(ownRoutine)).toEqual({ owner: "owner", live: false });
  });

  it.each([
    ["another member's run in the owner's bot", { ...ownMessage, runUserId: "member" }],
    ["a chat app or team chat run", { ...ownMessage, nonOwnerChatRun: true }],
    ["a webhook", { ...ownMessage, trigger: "webhook" }],
    ["another bot's message", { ...ownMessage, trigger: "bot_message" }],
    ["a follow-up a bot queued", { ...ownMessage, trigger: "follow_up", sourceRole: "bot" }],
    ["another member's routine", { ...ownRoutine, routineMemberUserId: "member" }],
    ["a routine made outside a private chat", { ...ownRoutine, routineMemberUserId: null }],
    ["a run that only followed a routine", { ...ownRoutine, routineMemberUserId: undefined }],
  ])("reads nothing for %s", (_case, run) => {
    expect(healthReader(run)).toBeUndefined();
  });
});
