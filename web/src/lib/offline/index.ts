import type { Itinerary, Participant, Trip } from "../types";
import { INSTALLED } from "./env";
import { clearWipePending, getOwnerMirror, isWipePending, setWipePending } from "./flags";
import { fullSync, saveLoadedTrip, type SyncResult } from "./sync";
import * as store from "./store";
import type { Identity, StoreStatus, TripBundle } from "./store";

export type { Identity, StoreStatus, SyncResult, TripBundle };

export interface Offline {
  readonly installed: boolean;
  /** The reads answer as a tab does unless the store's owner is `ownerId` (and no wipe is pending). */
  listBundles(ownerId: string): Promise<TripBundle[]>;
  listBundleIds(ownerId: string): Promise<string[]>;
  getBundle(ownerId: string, tripId: string): Promise<TripBundle | undefined>;
  saveLoadedTrip(ownerId: string, trip: Trip, participants: Participant[], itineraries: Itinerary[]): Promise<void>;
  deleteBundle(ownerId: string, tripId: string): Promise<void>;
  fullSync(ownerId: string): Promise<SyncResult | { status: "skipped" }>;
  status(ownerId: string): Promise<StoreStatus | null>;
  /**
   * Installed: always wipes. Tab: wipes when offline_owner_id is set, a wipe is pending, or
   * indexedDB.databases() lists the store. Resolves true when nothing is left (or a tab had
   * nothing to wipe). Never rejects. A failed wipe sets offline_wipe_pending.
   */
  wipe(): Promise<boolean>;
}

function warn(what: string, e: unknown): void {
  // Log the error only, never trip data.
  console.warn(`offline: ${what} failed`, e);
}

async function guarded<T>(what: string, fallback: T, fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (e) {
    warn(what, e);
    return fallback;
  }
}

/** True when the browser lists the store. Does not open it. Browsers without databases() say false. */
async function storeListed(): Promise<boolean> {
  try {
    if (typeof indexedDB === "undefined" || typeof indexedDB.databases !== "function") return false;
    return (await indexedDB.databases()).some((d) => d.name === store.DB_NAME);
  } catch {
    return false;
  }
}

export function createOffline(installed: boolean): Offline {
  // While a required wipe has failed, the store is unreadable and unwritable: answer as a tab.
  const live = () => installed && !isWipePending();
  return {
    installed,
    listBundles: (ownerId) =>
      live() ? guarded("listBundles", [], () => store.listBundles(ownerId)) : Promise.resolve([]),
    listBundleIds: (ownerId) =>
      live() ? guarded("listBundleIds", [], () => store.listBundleIds(ownerId)) : Promise.resolve([]),
    getBundle: (ownerId, tripId) =>
      live()
        ? guarded("getBundle", undefined, () => store.getBundle(ownerId, tripId))
        : Promise.resolve(undefined),
    saveLoadedTrip: (ownerId, trip, participants, itineraries) =>
      live()
        ? guarded("saveLoadedTrip", undefined, () =>
            saveLoadedTrip(ownerId, trip, participants, itineraries, new Date()),
          )
        : Promise.resolve(),
    deleteBundle: (ownerId, tripId) =>
      live()
        ? guarded("deleteBundle", undefined, async () => {
            await store.deleteBundle(ownerId, tripId);
          })
        : Promise.resolve(),
    fullSync: (ownerId) =>
      live()
        ? guarded<SyncResult | { status: "skipped" }>("fullSync", { status: "skipped" }, () => fullSync(ownerId))
        : Promise.resolve({ status: "skipped" }),
    status: (ownerId) =>
      live() ? guarded<StoreStatus | null>("status", null, () => store.getStatusOf(ownerId)) : Promise.resolve(null),
    wipe: async () => {
      try {
        const needed = installed || isWipePending() || getOwnerMirror() !== null || (await storeListed());
        if (!needed) return true;
        const ok = await store.wipe();
        if (ok) clearWipePending();
        else setWipePending();
        return ok;
      } catch (e) {
        warn("wipe", e);
        setWipePending();
        return false;
      }
    },
  };
}

export const offline: Offline = createOffline(INSTALLED);
