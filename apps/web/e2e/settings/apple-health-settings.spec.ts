import { randomUUID } from "node:crypto";
import { expect, test } from "@playwright/test";
import {
  activeBotId,
  captureScreenshot,
  completeOnboarding,
  openUserSettings,
  rpc,
  signup,
} from "../helpers/helpers";

test("lets the owner choose which bots read Apple Health and delete what synced", async ({
  page,
}, testInfo) => {
  await signup(page, `apple-health-${randomUUID()}@rakazo.test`, "password12", "Apple Health");
  await completeOnboarding(page);
  // The real pairing, grant and sync routes stand in for the iPhone app. Synthetic values only.
  const paired = await page.request.post("/api/devices/pair", {
    data: { name: "Synthetic iPhone", platform: "ios" },
  });
  expect(paired.ok()).toBe(true);
  const { token: deviceToken } = await paired.json();
  await rpc(page, "devices/grant", { deviceToken, action: "health.summary", granted: true });
  const today = new Date().toISOString().slice(0, 10);
  const synced = await rpc<{ accepted: boolean }>(page, "healthData/sync", {
    deviceToken,
    snapshot: {
      from: today,
      through: today,
      readAt: new Date().toISOString(),
      timeZone: "UTC",
      metrics: {
        steps: { days: [{ date: today, total: 4321 }], sources: [] },
        resting_heart_rate: {
          days: [{ date: today, average: 57, min: 52, max: 64, last: 58 }],
          sources: [],
        },
      },
    },
  });
  expect(synced.accepted).toBe(true);

  // Only a bot that gives each member a private chat is offered.
  await rpc(page, "bots/update", { botId: activeBotId(page), conversationMode: "private" });
  const settings = await openUserSettings(page, "computer");
  const bots = settings.getByTestId("apple-health-bots");
  const data = settings.getByTestId("apple-health-data");
  await expect(data.getByText("Resting heart rate", { exact: true })).toBeVisible();
  const allow = bots.getByRole("switch").first();
  await expect(allow).not.toBeChecked();
  await allow.click();
  await expect(allow).toBeChecked();
  await data.scrollIntoViewIfNeeded();
  await captureScreenshot(page, testInfo, "apple-health-settings");

  await data.getByRole("button", { name: "Delete synced Health data", exact: true }).click();
  await page.getByRole("alertdialog").getByRole("button", { name: "Delete", exact: true }).click();
  await expect(data.getByText("Nothing synced yet. Open Rakazo on your iPhone.")).toBeVisible();
  await expect(allow).toBeChecked();
});
