import { ApiError, isAccessRedirect, isUnreachable, itineraries, participants, trips } from "../api";
import type { Itinerary, Participant, Trip } from "../types";
import { inOfflineSet, selectOfflineSet } from "./offlineSet";
import {
  deleteBundle,
  getOwner,
  putBundle,
  recordSync,
  retainBundles,
  type TripBundle,
} from "./store";

/** The only reads a sync may make. It cannot fetch invites, audit events or the user directory. */
export interface SyncApi {
  listTrips(): Promise<Trip[]>;
  listParticipants(tripId: string): Promise<Participant[]>;
  listItineraries(tripId: string): Promise<Itinerary[]>;
}

export interface SyncDeps {
  api: SyncApi;
  now: () => Date;
  /** Runs fn if no other sync holds the lock, otherwise resolves "busy". */
  withLock: <T>(fn: () => Promise<T>) => Promise<T | "busy">;
}

export type SyncResult =
  | { status: "ok"; saved: number; failed: number }
  | { status: "busy" }
  | { status: "owner_mismatch" }
  | { status: "unreachable" }
  | { status: "signin" }
  | { status: "error"; message: string };

export const SYNC_CONCURRENCY = 4;

const LOCK_NAME = "trips-offline-sync";
let localBusy = false;

/** Decides at call time whether navigator.locks exists. */
async function defaultWithLock<T>(fn: () => Promise<T>): Promise<T | "busy"> {
  const locks = typeof navigator !== "undefined" ? navigator.locks : undefined;
  if (locks && typeof locks.request === "function") {
    return locks.request(LOCK_NAME, { ifAvailable: true }, async (lock) => {
      if (!lock) return "busy" as const;
      return fn();
    });
  }
  if (localBusy) return "busy";
  localBusy = true;
  try {
    return await fn();
  } finally {
    localBusy = false;
  }
}

function defaultDeps(): SyncDeps {
  return {
    api: {
      listTrips: () => trips.list(),
      listParticipants: (id) => participants.list(id),
      listItineraries: (id) => itineraries.list(id),
    },
    now: () => new Date(),
    withLock: defaultWithLock,
  };
}

function isGone(e: unknown): boolean {
  return e instanceof ApiError && e.kind === "http" && (e.status === 403 || e.status === 404);
}

async function run(ownerId: string, deps: SyncDeps): Promise<SyncResult> {
  const { api, now } = deps;

  // Step 0
  const owner = await getOwner();
  if (!owner || owner.identity.id !== ownerId) return { status: "owner_mismatch" };

  // Step 1: a failure here leaves the store untouched.
  let all: Trip[];
  try {
    all = await api.listTrips();
  } catch (e) {
    if (isAccessRedirect(e)) return { status: "signin" };
    if (isUnreachable(e)) return { status: "unreachable" };
    return { status: "error", message: e instanceof Error ? e.message : String(e) };
  }

  // Step 2: the list is passed unfiltered (an admin's list holds every trip).
  const set = selectOfflineSet(all, now());

  // Step 3
  if (!(await retainBundles(ownerId, set.map((t) => t.id)))) return { status: "owner_mismatch" };

  // Step 4
  let saved = 0;
  let failed = 0;
  let next = 0;
  let stop: SyncResult | null = null;

  const worker = async (): Promise<void> => {
    while (!stop && next < set.length) {
      const trip = set[next++];
      let fetched: [Participant[], Itinerary[]] | null = null;
      try {
        fetched = await Promise.all([api.listParticipants(trip.id), api.listItineraries(trip.id)]);
      } catch (e) {
        if (isAccessRedirect(e)) {
          stop ??= { status: "signin" };
          return;
        }
        // 403 and 404 mean the trip is gone for this user: fetched stays null and it is deleted.
        // Network failure, timeout, 5xx, or anything else: the previous bundle stays.
        if (!isGone(e)) {
          failed++;
          continue;
        }
      }
      if (stop) return;
      // A store failure is not a per-trip failure: stop every worker before the lock is released.
      try {
        if (fetched) {
          const bundle: TripBundle = {
            id: trip.id,
            trip,
            participants: fetched[0],
            itineraries: fetched[1],
            syncedAt: now().toISOString(),
          };
          if (await putBundle(ownerId, bundle)) {
            saved++;
          } else {
            stop ??= { status: "owner_mismatch" };
            return;
          }
        } else if (!(await deleteBundle(ownerId, trip.id))) {
          stop ??= { status: "owner_mismatch" };
          return;
        }
      } catch (e) {
        stop ??= { status: "error", message: e instanceof Error ? e.message : String(e) };
        return;
      }
    }
  };

  await Promise.all(Array.from({ length: Math.min(SYNC_CONCURRENCY, set.length) }, worker));
  if (stop) return stop;

  // Step 5
  if (!(await recordSync(ownerId, { at: now().toISOString(), complete: failed === 0 }))) {
    return { status: "owner_mismatch" };
  }
  return { status: "ok", saved, failed };
}

export async function fullSync(ownerId: string, deps: SyncDeps = defaultDeps()): Promise<SyncResult> {
  try {
    const r = await deps.withLock(() => run(ownerId, deps));
    return r === "busy" ? { status: "busy" } : r;
  } catch (e) {
    return { status: "error", message: e instanceof Error ? e.message : String(e) };
  }
}

/** Write-through from the trip page. Makes no request. The cap is enforced by the next full sync. */
export async function saveLoadedTrip(
  ownerId: string,
  trip: Trip,
  participantList: Participant[],
  itineraryList: Itinerary[],
  now: Date,
): Promise<void> {
  if (inOfflineSet(trip, now)) {
    await putBundle(ownerId, {
      id: trip.id,
      trip,
      participants: participantList,
      itineraries: itineraryList,
      syncedAt: now.toISOString(),
    });
  } else {
    await deleteBundle(ownerId, trip.id);
  }
}
