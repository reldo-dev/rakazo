import type { HealthMetric, HealthReadInput } from "@rakazo/contracts";
import { HealthReadResult } from "@rakazo/contracts";
import { localTimezone } from "@rakazo/core";
import { requireOptionalNativeModule } from "expo-modules-core";
import { Platform } from "react-native";
import type { HealthSyncState } from "./health-sync-plan";
import { addDays, localDate } from "./health-sync-plan";

type RakazoHealthNative = {
  isAvailable(): boolean;
  requestAccess(): Promise<boolean>;
  accessRequested(): Promise<boolean>;
  protectedDataAvailable(): Promise<boolean>;
  /** Local days `from` through `through` in the phone's zone, shaped as a HealthSnapshot. */
  snapshot(metrics: readonly HealthMetric[], from: string, through: string): Promise<unknown>;
  /** The first local day of each metric whose history the user limited (iOS 27 and later). */
  earliestReadable(
    metrics: readonly HealthMetric[],
  ): Promise<Partial<Record<HealthMetric, string>>>;
  syncState(): Promise<HealthSyncState>;
  commitSync(
    metrics: readonly HealthMetric[],
    from: string,
    through: string,
    full: boolean,
  ): Promise<void>;
  markSyncOwed(): Promise<void>;
  /**
   * Forgets what the server held under an earlier generation, so the next sync uploads the
   * history again.
   */
  forgetSynced(generation: number): Promise<void>;
  stopSync(): Promise<void>;
  /** Kept in the keychain for background uploads; another device token starts over. */
  configureSync(
    apiBase: string,
    headers: Record<string, string>,
    deviceToken: string,
    resume: boolean,
  ): Promise<void>;
  clearSync(): Promise<void>;
};

const native =
  Platform.OS === "ios" ? requireOptionalNativeModule<RakazoHealthNative>("RakazoHealth") : null;
/** Only an iOS build with the Health module, on a device that has Health, reads or syncs. */
export const health = native?.isAvailable() ? native : null;
export const healthSupported = health !== null;

export async function requestHealthAccess(): Promise<boolean> {
  return (await health?.requestAccess()) ?? false;
}

/** Whether Health's permission sheet was shown; Health never says what the user chose. */
export async function healthAccessRequested(): Promise<boolean> {
  return (await health?.accessRequested()) ?? false;
}

export function isHealthLocked(error: unknown): boolean {
  return error instanceof Error && "code" in error && error.code === "ERR_HEALTH_LOCKED";
}

/** The requested metrics for `days` local days ending today, or why they could not be read. */
export async function readHealth({ metrics, days }: HealthReadInput): Promise<HealthReadResult> {
  if (!health) return { status: "unavailable" };
  if (!(await health.protectedDataAvailable())) return { status: "locked" };
  if (!(await health.accessRequested())) return { status: "permission_required" };
  const through = localDate(new Date(), localTimezone());
  try {
    const snapshot = await health.snapshot(metrics, addDays(through, 1 - days), through);
    const parsed = HealthReadResult.safeParse({ status: "ok", ...(snapshot as object) });
    return parsed.success ? parsed.data : { status: "unavailable" };
  } catch (error) {
    if (isHealthLocked(error)) return { status: "locked" };
    throw error;
  }
}
