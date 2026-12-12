import { expect, it } from "vitest";
import { loadModelFallbacks } from "./run-model-fallbacks.js";

type Parts = Parameters<typeof loadModelFallbacks>;

it("keeps only backups on the owner's network once the chat holds Health answers", async () => {
  const hosted = { provider: "openrouter", modelId: "hosted-model" };
  const local = { provider: "local", modelId: "local-backup" };
  const hold = {
    deps: { prisma: {} },
    run: { spaceId: "space-1", userId: "user-1" },
  } as unknown as Parts[0];
  const fallbacks = async (healthPrivate: boolean) =>
    (
      await loadModelFallbacks(hold, {
        records: { bot: { id: "bot-1" } },
        model: {
          backups: { load: async () => [hosted, local], unavailable: new Set() },
          runModelProvider: "local",
          runModelId: "local-main",
        },
        capabilities: { mainRunModel: { provider: "local", id: "local-main" }, healthPrivate },
      } as unknown as Parts[1])
    ).fallbackModels;

  expect(await fallbacks(false)).toEqual([hosted, local]);
  expect(await fallbacks(true)).toEqual([local]);
});
