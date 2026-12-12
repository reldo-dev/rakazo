import { oc } from "@orpc/contract";
import * as z from "zod";
import { HealthBotAccessInput, HealthStatus, HealthSyncInput, HealthSyncResult } from "./health.js";

/**
 * The signed-in user's own Health data: what is stored, which bots may read it, and deleting it.
 * Named healthData because `health` is the server's liveness check.
 */
export const healthRpc = {
  healthData: {
    /** Called by a paired iPhone with its device credential. */
    sync: oc.input(HealthSyncInput).output(HealthSyncResult),
    status: oc.input(z.strictObject({})).output(HealthStatus),
    setBotAccess: oc.input(HealthBotAccessInput).output(HealthStatus),
    /** Deletes every stored Health value of the user. Turning reading off is the phone's grant. */
    deleteData: oc.input(z.strictObject({})).output(HealthStatus),
  },
};
