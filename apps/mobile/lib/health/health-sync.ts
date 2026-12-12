import { t } from "@lingui/core/macro";
import { HealthMetric, HealthSnapshot } from "@rakazo/contracts";
import { localTimezone } from "@rakazo/core";
import { bestEffort } from "@rakazo/logging/best-effort";
import { usePathname } from "expo-router";
import { useEffect, useSyncExternalStore } from "react";
import { captureApiRequestContext, rpc } from "../api/api";
import { serverHeaders } from "../api/server-headers";
import { registerSessionDiskCache } from "../api/session";
import {
  loadPhoneCredential,
  phoneCredentialToken,
  subscribePhoneCredential,
} from "../devices/paired-phone";
import { useAppActive } from "../platform/app-foreground";
import { accountQuery, queryClient, refreshRpcQueries } from "../query/query";
import { health, healthSupported, isHealthLocked } from "./health";
import type { HealthSyncOutcome, HealthSyncPort, HealthSyncState } from "./health-sync-plan";
import { runHealthSync, syncDue } from "./health-sync-plan";

type HealthModule = NonNullable<typeof health>;

/** A window can hold 92 days of every metric, raw sleep samples included. */
const UPLOAD_TIMEOUT_MS = 60_000;

let running: Promise<void> | undefined;
let lastAttemptAt: number | undefined;
let failures = 0;
let lastOutcome: HealthSyncOutcome | undefined;

type HealthSyncView = HealthSyncState & { running: boolean; outcome?: HealthSyncOutcome };

/** This phone's sync, read again whenever a run starts or ends. */
export function healthSyncRead() {
  return accountQuery("healthSync", async (): Promise<HealthSyncView | null> => {
    if (!health) return null;
    return { ...(await health.syncState()), running: running !== undefined, outcome: lastOutcome };
  });
}

function changed() {
  void queryClient.invalidateQueries({ queryKey: healthSyncRead().queryKey });
}

/** Background uploads use the session the app uses now, which a new sign-in replaces. */
async function configure(module: HealthModule, deviceToken: string, resume: boolean) {
  const context = await captureApiRequestContext(null);
  await module.configureSync(
    context.apiBase,
    { ...serverHeaders(context.apiBase), ...context.headers },
    deviceToken,
    resume,
  );
}

function port(module: HealthModule, deviceToken: string): HealthSyncPort {
  return {
    state: () => module.syncState(),
    floors: (metrics) => module.earliestReadable(metrics),
    read: async ({ metrics, from, through }) =>
      HealthSnapshot.parse(await module.snapshot(metrics, from, through)),
    upload: (snapshot) =>
      rpc("healthData/sync", { deviceToken, snapshot }, { timeoutMs: UPLOAD_TIMEOUT_MS }),
    forget: (generation) => module.forgetSynced(generation),
    commit: async ({ metrics, from, through, full }) => {
      // What the server accepted belongs to the pairing that sent it.
      if ((await loadPhoneCredential())?.token !== deviceToken)
        throw new Error(t`The server changed while starting the request`);
      await module.commitSync(metrics, from, through, full);
    },
    owe: () => module.markSyncOwed(),
    stop: () => module.stopSync(),
    isLocked: isHealthLocked,
  };
}

async function attempt(module: HealthModule): Promise<HealthSyncOutcome> {
  const paired = await loadPhoneCredential();
  // Signed out or on another server: the pairing this sync uploaded for is gone.
  if (!paired) {
    await module.clearSync();
    return { status: "off" };
  }
  await configure(module, paired.token, false);
  return runHealthSync(port(module, paired.token), HealthMetric.options, {
    now: new Date(),
    timeZone: localTimezone(),
  });
}

/** Uploads what the server is missing; a run already going answers every trigger meanwhile. */
export function syncHealth(trigger: "foreground" | "granted" | "manual"): Promise<void> {
  const module = health;
  if (!module) return Promise.resolve();
  running ??= bestEffort(
    "sync Health",
    (async () => {
      const state = await module.syncState();
      const now = Date.now();
      if (
        !state.configured ||
        !syncDue(trigger, { owed: state.owed, lastAttemptAt, failures }, now)
      )
        return;
      lastAttemptAt = now;
      changed();
      const outcome = await attempt(module).catch(
        (error: unknown): HealthSyncOutcome => ({ status: "failed", error }),
      );
      lastOutcome = outcome;
      failures = outcome.status === "failed" ? failures + 1 : 0;
      if (outcome.status === "synced") void refreshRpcQueries("healthData/status");
    })(),
  ).then(() => {
    running = undefined;
    changed();
  });
  return running;
}

/**
 * Follows this phone's Health grant on the server: on starts syncing (again, after the server
 * refused an upload), off forgets what this phone synced.
 */
export async function followHealthGrant(granted: boolean): Promise<void> {
  const module = health;
  if (!module) return;
  if (!granted) {
    await module.clearSync();
    lastOutcome = undefined;
    return changed();
  }
  const state = await module.syncState();
  if (state.configured && !state.stopped) return;
  const paired = await loadPhoneCredential();
  if (!paired) return;
  await configure(module, paired.token, true);
  lastOutcome = undefined;
  void syncHealth("granted");
}

/**
 * After the server copy is deleted here, a phone that still shares Health uploads its history
 * again. `generation` is the server's count after the delete, so the next upload is not taken for
 * a deletion made somewhere else.
 */
export async function forgetSyncedHealth(generation: number): Promise<void> {
  await health?.forgetSynced(generation);
  changed();
}

// Another account must not inherit this one's background uploads.
registerSessionDiskCache((sameAccount) => (sameAccount ? undefined : health?.clearSync()));

/** Syncs whenever the app comes on screen while signed in. Mounted once for the whole app. */
export function useHealthSync(): void {
  const signedIn = usePathname() !== "/sign-in";
  const token = useSyncExternalStore(subscribePhoneCredential, phoneCredentialToken);
  const active = useAppActive();
  useEffect(() => {
    if (healthSupported && signedIn && token !== null && active) void syncHealth("foreground");
  }, [signedIn, token, active]);
}
