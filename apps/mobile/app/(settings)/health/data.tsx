import { HealthDataGroups } from "../../../components/settings/health-settings";
import { SettingsScreen } from "../../../components/settings/settings-screen";

/** What the server holds from Health, per metric, and deleting it. */
export default function HealthData() {
  return (
    <SettingsScreen>
      <HealthDataGroups />
    </SettingsScreen>
  );
}
