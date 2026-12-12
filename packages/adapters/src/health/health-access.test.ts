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
    spaceId: "space",
    botId: null,
    memberUserId: null,
    groupId: null,
    externalConversationId: null,
    helperBotId: null,
  };
  const shared = { ...chat, botId: "bot" };
  const bot = { id: "bot", userId: "owner", conversationMode: "shared" };
  const alone = async () => true;
  const joined = async () => false;

  it("counts the owner's own private chat with a bot, whoever belongs to the Space", async () => {
    expect(
      await healthChatIsPrivate("owner", { ...chat, memberUserId: "owner" }, null, joined),
    ).toBe(true);
    expect(
      await healthChatIsPrivate("owner", { ...chat, memberUserId: "member" }, null, alone),
    ).toBe(false);
  });

  it("counts the shared chat of the owner's own bot only while they are the Space's one member", async () => {
    expect(await healthChatIsPrivate("owner", shared, bot, alone)).toBe(true);
    expect(await healthChatIsPrivate("owner", shared, bot, joined)).toBe(false);
    for (const other of [
      { ...bot, userId: "member" },
      // Its shared chat is hidden, and shown again when the bot goes back.
      { ...bot, conversationMode: "private" },
      { ...bot, id: "another" },
      null,
    ])
      expect(await healthChatIsPrivate("owner", shared, other, alone)).toBe(false);
  });

  it("never counts a group, an outside conversation or a helper's chat", async () => {
    for (const thread of [
      { ...chat, groupId: "group" },
      { ...shared, externalConversationId: "conversation" },
      { ...chat, memberUserId: "owner", helperBotId: "bot" },
    ])
      expect(await healthChatIsPrivate("owner", thread, bot, alone)).toBe(false);
  });
});

describe("healthReader", () => {
  const ownMessage = {
    trigger: "user",
    sourceRole: "user",
    nonOwnerChatRun: false,
    runUserId: "owner",
    botUserId: "owner",
    routineOwnerId: undefined,
  };
  const ownRoutine = {
    ...ownMessage,
    trigger: "routine",
    sourceRole: undefined,
    routineOwnerId: "owner",
  };

  it("lets the owner's message ask their phone, and their routine read what is stored", () => {
    expect(healthReader(ownMessage)).toEqual({ owner: "owner", live: true });
    expect(healthReader(ownRoutine)).toEqual({ owner: "owner", live: false });
  });

  it.each([
    ["another member's run in the owner's bot", { ...ownMessage, runUserId: "member" }],
    ["a chat app or team chat run", { ...ownMessage, nonOwnerChatRun: true }],
    ["a webhook", { ...ownMessage, trigger: "webhook" }],
    ["another bot's message", { ...ownMessage, trigger: "bot_message" }],
    ["a follow-up a bot queued", { ...ownMessage, trigger: "follow_up", sourceRole: "bot" }],
    ["another member's routine", { ...ownRoutine, routineOwnerId: "member" }],
    ["a run that only followed a routine", { ...ownRoutine, routineOwnerId: undefined }],
  ])("reads nothing for %s", (_case, run) => {
    expect(healthReader(run)).toBeUndefined();
  });
});
