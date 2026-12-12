import { useLingui } from "@lingui/react/macro";
import { APP_USAGE_TODAY, HEALTH_SUMMARY } from "@rakazo/contracts";
import { bestEffort } from "@rakazo/logging/best-effort";
import { Alert, ScrollView } from "react-native";
import { SafeAreaView } from "react-native-safe-area-context";
import { HealthAccessGroups, HealthSyncGroup } from "../../components/settings/health-settings";
import {
  SettingsGroup,
  SettingsRow,
  SettingsSwitch,
  useStackedSettings,
} from "../../components/settings/settings-group";
import { errorText } from "../../lib/api/user-error";
import { hasUsageAccess, openUsageAccessSettings } from "../../lib/devices/app-usage";
import { readThisPhone, setPhoneGrant } from "../../lib/devices/paired-phone";
import {
  healthAccessRequested,
  healthSupported,
  requestHealthAccess,
} from "../../lib/health/health";
import { followHealthGrant, syncHealth } from "../../lib/health/health-sync";
import { useSideInsets } from "../../lib/layout/side-insets";
import { useThemedStyles } from "../../lib/native/native";
import { accountQuery, queryClient, useSave } from "../../lib/query/query";
import { useScreenQuery } from "../../lib/query/screen-query";
import { ACCOUNT_SETTINGS } from "../../lib/query/settings-target";
import { createSettingsPageStyles } from "../../lib/settings/settings-page-styles";

// Health is iOS only and app usage is Android only, so a phone offers one of them.
const ACTION = healthSupported ? HEALTH_SUMMARY : APP_USAGE_TODAY;

export default function ThisPhone() {
  const sideInsets = useSideInsets();
  const { t } = useLingui();
  const styles = useThemedStyles(createSettingsPageStyles);
  const stacked = useStackedSettings();
  // Read again on return from Android's settings, where Usage access is turned on.
  const phoneRead = accountQuery("thisPhone", async () => {
    const read = await readThisPhone();
    // The server's grant decides whether this phone syncs, wherever it was last changed.
    if (healthSupported)
      await bestEffort("follow the Health grant", followHealthGrant(read.grants.includes(ACTION)));
    return read;
  });
  const phone = useScreenQuery(phoneRead).data;
  // Pairing is not an rpc, so this save also writes through the pairing route.
  const change = useSave({
    target: ACCOUNT_SETTINGS,
    save: async (granted: boolean, send) => {
      // Health shows its own sheet, where the user picks what to share, before the grant.
      if (granted && healthSupported) await requestHealthAccess();
      const saved = await setPhoneGrant(ACTION, granted, send);
      if (healthSupported) {
        await followHealthGrant(saved.grants.includes(ACTION));
        if (granted) void syncHealth("granted");
      }
      queryClient.setQueryData(phoneRead.queryKey, {
        ...saved,
        usageAccess: hasUsageAccess(),
        healthRequested: await healthAccessRequested(),
      });
      return saved;
    },
    stale: [phoneRead.queryKey],
    onSaved: (_saved, granted) => {
      if (granted && !healthSupported && !hasUsageAccess()) openUsageAccessSettings();
    },
    onFailed: (cause) => Alert.alert(t`This phone`, errorText(cause, t`Could not save`)),
  });
  const granted = change.pending ? change.input === true : Boolean(phone?.grants.includes(ACTION));

  return (
    <SafeAreaView edges={["bottom"]} style={styles.screen}>
      <ScrollView
        style={sideInsets}
        contentContainerStyle={[styles.content, stacked && styles.compactContent]}
        contentInsetAdjustmentBehavior="automatic"
      >
        {phone && healthSupported ? (
          <SettingsGroup
            footer={t`Bots read a copy on your Rakazo server, so they can answer while this phone is locked.`}
          >
            <SettingsSwitch
              label={t`Let bots read Apple Health`}
              value={granted}
              disabled={change.pending}
              onChange={(next) => change.run(next)}
            />
            {/* A reinstall keeps the pairing but resets Health's permissions. */}
            {granted && !phone.healthRequested && !change.pending ? (
              <SettingsRow
                title={t`Allow Health access`}
                chevron="right"
                onPress={() => change.run(true)}
              />
            ) : null}
          </SettingsGroup>
        ) : null}
        {phone && healthSupported ? <HealthSyncGroup /> : null}
        {phone && healthSupported ? <HealthAccessGroups sharing={granted} /> : null}
        {phone && !healthSupported ? (
          <SettingsGroup>
            <SettingsSwitch
              label={t`Let bots read app usage`}
              value={granted}
              disabled={change.pending}
              onChange={(next) => change.run(next)}
            />
            {granted && !phone.usageAccess && !change.pending ? (
              <SettingsRow
                title={t`Allow usage access`}
                chevron="right"
                onPress={() => openUsageAccessSettings()}
              />
            ) : null}
          </SettingsGroup>
        ) : null}
      </ScrollView>
    </SafeAreaView>
  );
}
