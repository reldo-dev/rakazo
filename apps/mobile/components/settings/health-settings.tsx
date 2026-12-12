import { useLingui } from "@lingui/react/macro";
import type { HealthMetric, HealthStatus } from "@rakazo/contracts";
import { useRouter } from "expo-router";
import { Alert } from "react-native";
import { errorText, loadFailureKind } from "../../lib/api/user-error";
import { forgetSyncedHealth, healthSyncRead, syncHealth } from "../../lib/health/health-sync";
import type { HealthSyncOutcome } from "../../lib/health/health-sync-plan";
import { dateLocaleForUi } from "../../lib/i18n/i18n";
import { formatActivityRelativeTime } from "../../lib/inbox/activity";
import { accountRpcQuery, queryClient, useSave } from "../../lib/query/query";
import { useScreenQuery } from "../../lib/query/screen-query";
import { ACCOUNT_SETTINGS } from "../../lib/query/settings-target";
import { SettingsFooter, SettingsGroup, SettingsRow, SettingsSwitch } from "./settings-group";

/** What the server holds and which bots may read it; the same read serves This phone and Synced data. */
function healthStatusRead() {
  return accountRpcQuery("healthData/status");
}

/** Health's own names for each metric, in the order people look for them. */
function useHealthMetricLabels(): Record<HealthMetric, string> {
  const { t } = useLingui();
  return {
    sleep: t`Sleep`,
    workouts: t`Workouts`,
    steps: t`Steps`,
    walking_running_distance: t`Walking and running distance`,
    active_energy: t`Active energy`,
    basal_energy: t`Resting energy`,
    heart_rate: t`Heart rate`,
    resting_heart_rate: t`Resting heart rate`,
    heart_rate_variability: t`Heart rate variability`,
    respiratory_rate: t`Respiratory rate`,
    oxygen_saturation: t`Blood oxygen`,
    vo2_max: t`Cardio fitness`,
    body_mass: t`Weight`,
    body_fat_percentage: t`Body fat percentage`,
    lean_body_mass: t`Lean body mass`,
  };
}

function useProblem(outcome: HealthSyncOutcome | undefined): string | undefined {
  const { t } = useLingui();
  if (outcome?.status === "locked") return t`Unlock this phone to sync.`;
  if (outcome?.status === "stopped") return t`Sharing was turned off on the server.`;
  if (outcome?.status !== "failed") return undefined;
  if (loadFailureKind(outcome.error) === "offline") return t`Could not reach the server.`;
  const detail = syncFailureDetail(outcome.error);
  const text = errorText(outcome.error, t`Could not sync.`);
  return detail && !text.includes(detail) ? `${text} (${detail})` : text;
}

/**
 * Names what failed, never a value: which field of the phone's data broke a limit, or the native
 * reason. The generic error text hides both, which leaves nothing to fix from.
 */
function syncFailureDetail(error: unknown): string | undefined {
  if (!error || typeof error !== "object") return undefined;
  if ("issues" in error && Array.isArray(error.issues)) {
    const [issue] = error.issues as { path?: PropertyKey[]; code?: string }[];
    return issue
      ? `${(issue.path ?? []).map(String).join(".")} ${issue.code ?? ""}`.trim()
      : undefined;
  }
  const code = "code" in error && typeof error.code === "string" ? error.code : undefined;
  const message =
    "message" in error && typeof error.message === "string" ? error.message : undefined;
  return [code, message].filter(Boolean).join(": ").slice(0, 200) || undefined;
}

/** Sync status and Sync now, while this phone shares Health. */
export function HealthSyncGroup() {
  const { t } = useLingui();
  const sync = useScreenQuery(healthSyncRead()).data;
  const problem = useProblem(sync?.outcome);
  if (!sync?.configured) return null;
  return (
    <SettingsGroup label={t`Sync`} footer={problem}>
      <SettingsRow
        title={t`Last synced`}
        value={sync.syncedAt ? formatActivityRelativeTime(sync.syncedAt) : t`Never`}
      />
      <SettingsRow
        title={t`Background sync`}
        value={!sync.background ? t`Off` : sync.owed ? t`Waiting to sync` : t`On`}
      />
      <SettingsRow
        title={sync.running ? t`Syncing…` : t`Sync now`}
        tinted={!sync.running}
        disabled={sync.running}
        onPress={() => void syncHealth("manual")}
      />
    </SettingsGroup>
  );
}

/** Which of the user's bots may read Health, and the way into what the server holds. */
export function HealthAccessGroups({ sharing }: { sharing: boolean }) {
  const { t } = useLingui();
  const router = useRouter();
  const read = healthStatusRead();
  const status = useScreenQuery(read).data;
  const access = useSave({
    target: ACCOUNT_SETTINGS,
    save: (input: { botId: string; allowed: boolean }, send) =>
      send("healthData/setBotAccess", input),
    onSaved: (saved: HealthStatus) => queryClient.setQueryData(read.queryKey, saved),
    onFailed: (cause) => Alert.alert(t`Apple Health`, errorText(cause, t`Could not save`)),
  });
  if (!status) return null;
  const stored = status.metrics.length > 0;
  // Only bots that meet this are listed, so it is also what an empty list says.
  const requirement = t`A bot reads Health in your private chats with it, or in its shared chat while only you can read it. Its model must be on your own network.`;
  return (
    <>
      {/* A group with no rows renders nothing, its footer included. */}
      {(sharing || stored) && status.bots.length === 0 ? (
        <SettingsFooter>{requirement}</SettingsFooter>
      ) : null}
      {sharing || stored ? (
        <SettingsGroup label={t`Bots that can read Health`} footer={requirement}>
          {status.bots.map((bot) => (
            <SettingsSwitch
              key={bot.botId}
              label={bot.name}
              value={
                access.pending && access.input?.botId === bot.botId
                  ? access.input.allowed
                  : bot.allowed
              }
              disabled={access.pending}
              onChange={(allowed) => access.run({ botId: bot.botId, allowed })}
            />
          ))}
        </SettingsGroup>
      ) : null}
      {stored ? (
        <SettingsGroup>
          <SettingsRow
            title={t`Synced data`}
            chevron="right"
            onPress={() => router.push("/health/data")}
          />
        </SettingsGroup>
      ) : null}
    </>
  );
}

/** Freshness per metric as the server holds it, then deleting it all. */
export function HealthDataGroups() {
  const { t } = useLingui();
  const router = useRouter();
  const labels = useHealthMetricLabels();
  const read = healthStatusRead();
  const status = useScreenQuery(read).data;
  const sharing = useScreenQuery(healthSyncRead()).data?.configured;
  const remove = useSave({
    target: ACCOUNT_SETTINGS,
    save: async (_, send) => {
      const saved = await send("healthData/deleteData", {});
      await forgetSyncedHealth(saved.generation);
      return saved;
    },
    onSaved: (saved: HealthStatus) => {
      queryClient.setQueryData(read.queryKey, saved);
      router.back();
    },
    closesScreen: true,
    onFailed: (cause) => Alert.alert(t`Synced data`, errorText(cause, t`Could not delete`)),
  });
  if (!status) return null;
  const order = Object.keys(labels);
  const metrics = [...status.metrics].sort(
    (a, b) => order.indexOf(a.metric) - order.indexOf(b.metric),
  );
  const since = (date: string) =>
    new Date(`${date}T12:00:00Z`).toLocaleDateString(dateLocaleForUi(), {
      dateStyle: "medium",
      timeZone: "UTC",
    });
  return (
    <>
      <SettingsGroup>
        {metrics.map((row) => (
          <SettingsRow
            key={row.metric}
            title={labels[row.metric]}
            detail={t`Since ${since(row.coveredFrom)}`}
            value={row.latestSampleAt ? formatActivityRelativeTime(row.latestSampleAt) : undefined}
          />
        ))}
      </SettingsGroup>
      {metrics.length > 0 ? (
        <SettingsGroup>
          <SettingsRow
            title={t`Delete synced Health data`}
            destructive
            disabled={remove.pending}
            onPress={() =>
              Alert.alert(
                t`Delete synced Health data?`,
                sharing
                  ? t`This phone uploads it again while it shares Health.`
                  : t`Bots can no longer read it.`,
                [
                  { text: t`Cancel`, style: "cancel" },
                  { text: t`Delete`, style: "destructive", onPress: () => remove.run() },
                ],
              )
            }
          />
        </SettingsGroup>
      ) : null}
    </>
  );
}
