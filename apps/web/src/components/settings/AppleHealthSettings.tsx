import { Trans, useLingui } from "@lingui/react/macro";
import type { HealthMetric } from "@rakazo/contracts";
import { writeSaved } from "@rakazo/core/query";
import { Button } from "@rakazo/ui-web";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Trash2 } from "lucide-react";
import { useState } from "react";
import { formatRelativeTime } from "../../lib/locale/relative-time";
import { useSave, useSpaceQueries } from "../../lib/query/query";
import { ConfirmDialog } from "../ConfirmDialog";
import { SettingsGroup, SettingsRow, SettingsSwitchRow } from "./SettingsRows";

/** Metric names as the Health app shows them. */
function useMetricLabels(): Record<HealthMetric, string> {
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

/**
 * Which of the user's bots may read their Apple Health data, and what their iPhone has uploaded.
 * Turning reading on happens on the iPhone, so an account with neither shows nothing here.
 */
export function AppleHealthSettings() {
  const { t, i18n } = useLingui();
  const queryClient = useQueryClient();
  // Settings name no Space, so this reads the account's own data.
  const query = useSpaceQueries().healthData.status.queryOptions({ input: {} });
  const status = useQuery(query).data;
  const labels = useMetricLabels();
  const [confirming, setConfirming] = useState(false);
  const change = useSave({
    save: async (action: { botId: string; allowed: boolean } | "delete", rpc) => {
      const next =
        action === "delete"
          ? await rpc.healthData.deleteData({})
          : await rpc.healthData.setBotAccess(action);
      await writeSaved(queryClient, query.queryKey, () => next);
    },
    onSaved: () => setConfirming(false),
    failed: t`Couldn't update Apple Health`,
    onFailed: () => setConfirming(false),
  });
  if (!status || (!status.phoneGranted && status.metrics.length === 0)) return null;

  // Stored dates are the phone's local days, so they are shown as written.
  const days = new Intl.DateTimeFormat(i18n.locale || "en", {
    month: "short",
    day: "numeric",
    timeZone: "UTC",
  });
  // Only bots that meet this are listed, so it is also what an empty list says.
  const requirement = (
    <Trans>
      A bot reads Health in your private chats with it, or in its shared chat while only you can
      read it. Its model must be on your own network.
    </Trans>
  );
  return (
    <>
      {status.phoneGranted ? (
        <div data-testid="apple-health-bots">
          <SettingsGroup title={<Trans>Bots that can read Apple Health</Trans>}>
            {status.bots.length === 0 ? (
              <p className="px-4 py-3 text-body-sm text-muted-foreground">{requirement}</p>
            ) : null}
            {status.bots.map((bot) => (
              <SettingsSwitchRow
                key={bot.botId}
                label={bot.name}
                checked={bot.allowed}
                disabled={change.pending}
                onCheckedChange={(allowed) => change.run({ botId: bot.botId, allowed })}
              />
            ))}
          </SettingsGroup>
          {status.bots.length > 0 ? (
            <p className="mt-2 text-body-sm text-muted-foreground">{requirement}</p>
          ) : null}
        </div>
      ) : null}
      <SettingsGroup
        title={<Trans>Apple Health data on this server</Trans>}
        action={
          status.metrics.length > 0 ? (
            <Button
              size="sm"
              variant="destructive-secondary"
              aria-label={t`Delete synced Health data`}
              disabled={change.pending}
              onClick={() => setConfirming(true)}
            >
              <Trash2 data-icon="inline-start" />
              <Trans>Delete</Trans>
            </Button>
          ) : null
        }
        data-testid="apple-health-data"
      >
        {status.metrics.length === 0 ? (
          <p className="px-4 py-3 text-body-sm text-muted-foreground">
            <Trans>Nothing synced yet. Open Rakazo on your iPhone.</Trans>
          </p>
        ) : null}
        {status.metrics.map((metric) => {
          const range = days.formatRange(
            new Date(metric.coveredFrom),
            new Date(metric.coveredThrough),
          );
          const synced = formatRelativeTime(metric.syncedAt);
          return (
            <SettingsRow
              key={metric.metric}
              label={labels[metric.metric]}
              description={t`${range}, synced ${synced}`}
            />
          );
        })}
      </SettingsGroup>
      {confirming ? (
        <ConfirmDialog
          onCancel={() => setConfirming(false)}
          title={t`Delete synced Health data?`}
          description={t`Chats keep what bots already said about it. Your iPhone uploads the data again while it lets bots read Apple Health.`}
          busy={change.pending}
          onConfirm={() => change.run("delete")}
          confirmLabel={<Trans>Delete</Trans>}
        />
      ) : null}
    </>
  );
}
