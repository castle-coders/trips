// IndexedDB store for the installed app (TDD 7). Errors are not caught here:
// the facade is where failures are handled.
//
// Every guarded write reads "owner" and writes inside one readwrite
// transaction. Between the check and the write, only IndexedDB requests are
// awaited: awaiting any other promise would let the transaction auto-commit.

import { openDB } from "idb";
import type { DBSchema, IDBPDatabase, IDBPTransaction } from "idb";
import type { Itinerary, Participant, Trip } from "../types";
import type { MeResponse } from "../api";
import { clearOwnerMirror, setOwnerMirror } from "./flags";

export const DB_NAME = "trips-offline";
export const DB_VERSION = 1;

export interface Identity {
  id: string;
  name: string;
  email: string;
  role: string;
  avatarUrl: string | null;
}
export interface OwnerRecord {
  identity: Identity;
  savedAt: string;
}
/** `at`: the last full sync whose GET /trips returned 200. `complete`: every trip in it succeeded. */
export interface SyncRecord {
  at: string;
  complete: boolean;
}
export interface TripBundle {
  id: string;
  trip: Trip;
  participants: Participant[];
  itineraries: Itinerary[];
  syncedAt: string;
}
export interface StoreStatus {
  owner: OwnerRecord | null;
  sync: SyncRecord | null;
  tripCount: number;
}

interface TripsDB extends DBSchema {
  meta: {
    key: string;
    value: OwnerRecord | SyncRecord;
  };
  trips: {
    key: string;
    value: TripBundle;
  };
}

/** Cuts the stored identity from /me. The `emails` list is not kept. */
export function identityOf(me: MeResponse): Identity {
  return {
    id: me.id,
    name: me.name,
    email: me.email,
    role: me.role,
    avatarUrl: me.avatarUrl,
  };
}

let dbPromise: Promise<IDBPDatabase<TripsDB>> | null = null;

function open(): Promise<IDBPDatabase<TripsDB>> {
  if (dbPromise) return dbPromise;
  const p = openDB<TripsDB>(DB_NAME, DB_VERSION, {
    upgrade(db) {
      for (const name of Array.from(db.objectStoreNames)) {
        db.deleteObjectStore(name);
      }
      db.createObjectStore("meta");
      db.createObjectStore("trips", { keyPath: "id" });
    },
    blocking() {
      closeStore();
    },
    terminated() {
      // Only clear the memo if it still points at this connection's promise.
      if (dbPromise === p) dbPromise = null;
    },
  });
  dbPromise = p;
  // A failed open must not stay memoized.
  p.catch(() => {
    if (dbPromise === p) dbPromise = null;
  });
  return p;
}

/**
 * Closes the open connection and clears the memo. The next call reopens.
 * Used when another window needs to upgrade, and by tests to get a clean store.
 */
export function closeStore(): void {
  void closeConnection(takeOpen());
}

function takeOpen(): Promise<IDBPDatabase<TripsDB>> | null {
  const p = dbPromise;
  dbPromise = null;
  return p;
}

async function closeConnection(p: Promise<IDBPDatabase<TripsDB>> | null): Promise<void> {
  if (!p) return;
  try {
    (await p).close();
  } catch {
    // A connection that never opened has nothing to close.
  }
}

function ownerOf(rec: OwnerRecord | SyncRecord | undefined): OwnerRecord | null {
  return rec && "identity" in rec ? rec : null;
}

export async function getOwner(): Promise<OwnerRecord | null> {
  const db = await open();
  return ownerOf(await db.get("meta", "owner"));
}

export async function setOwner(identity: Identity, now: Date): Promise<void> {
  const db = await open();
  const tx = db.transaction(["meta", "trips"], "readwrite");
  const meta = tx.objectStore("meta");
  const current = ownerOf(await meta.get("owner"));
  // Bundles left without an owner are not adopted: clear unless the owner is the same user.
  if (!current || current.identity.id !== identity.id) {
    await tx.objectStore("trips").clear();
    await meta.delete("sync");
  }
  const record: OwnerRecord = { identity, savedAt: now.toISOString() };
  await meta.put(record, "owner");
  await tx.done;
  setOwnerMirror(identity.id);
}

type ReadTx = IDBPTransaction<TripsDB, ["meta", "trips"], "readonly">;

/**
 * Owner-checked read. The owner check and the read share one readonly transaction, so a
 * wipe or a different owner cannot slip in between. Anything but a matching owner gives
 * `empty`. `read` may await IndexedDB requests only.
 */
async function readOwned<T>(ownerId: string, empty: T, read: (tx: ReadTx) => Promise<T>): Promise<T> {
  const db = await open();
  const tx = db.transaction(["meta", "trips"], "readonly");
  const owner = ownerOf(await tx.objectStore("meta").get("owner"));
  if (!owner || owner.identity.id !== ownerId) {
    await tx.done;
    return empty;
  }
  const result = await read(tx);
  await tx.done;
  return result;
}

export function listBundles(ownerId: string): Promise<TripBundle[]> {
  return readOwned<TripBundle[]>(ownerId, [], (tx) => tx.objectStore("trips").getAll());
}

export function listBundleIds(ownerId: string): Promise<string[]> {
  return readOwned<string[]>(ownerId, [], async (tx) => (await tx.objectStore("trips").getAllKeys()) as string[]);
}

export function getBundle(ownerId: string, tripId: string): Promise<TripBundle | undefined> {
  return readOwned<TripBundle | undefined>(ownerId, undefined, (tx) => tx.objectStore("trips").get(tripId));
}

/** Unchecked: the ids of every bundle, whoever owns them. For the session's owner check only. */
export async function listAllBundleIdsUnchecked(): Promise<string[]> {
  const db = await open();
  return (await db.getAllKeys("trips")) as string[];
}

type GuardedTx = IDBPTransaction<TripsDB, ["meta", "trips"], "readwrite">;

/**
 * Runs `body` in one readwrite transaction over both stores, only when the
 * stored owner is `ownerId`. `body` may await IndexedDB requests only.
 */
async function guarded(
  ownerId: string,
  body: (tx: GuardedTx) => Promise<void>,
): Promise<boolean> {
  const db = await open();
  const tx = db.transaction(["meta", "trips"], "readwrite");
  const owner = ownerOf(await tx.objectStore("meta").get("owner"));
  if (!owner || owner.identity.id !== ownerId) {
    await tx.done;
    return false;
  }
  await body(tx);
  await tx.done;
  return true;
}


export function putBundle(ownerId: string, bundle: TripBundle): Promise<boolean> {
  return guarded(ownerId, async (tx) => {
    await tx.objectStore("trips").put(bundle);
  });
}

export function deleteBundle(ownerId: string, tripId: string): Promise<boolean> {
  return guarded(ownerId, async (tx) => {
    await tx.objectStore("trips").delete(tripId);
  });
}

/** Deletes every bundle whose id is not in keepIds. */
export function retainBundles(ownerId: string, keepIds: string[]): Promise<boolean> {
  const keep = new Set(keepIds);
  return guarded(ownerId, async (tx) => {
    const trips = tx.objectStore("trips");
    const ids = (await trips.getAllKeys()) as string[];
    for (const id of ids) {
      if (!keep.has(id)) await trips.delete(id);
    }
  });
}

export async function recordSync(ownerId: string, record: SyncRecord): Promise<boolean> {
  const ok = await guarded(ownerId, async (tx) => {
    await tx.objectStore("meta").put(record, "sync");
  });
  // Written after the commit, so a mirror lost to a race or to blocked storage comes back.
  if (ok) setOwnerMirror(ownerId);
  return ok;
}

async function readStatus(tx: ReadTx): Promise<StoreStatus> {
  const meta = tx.objectStore("meta");
  const [owner, sync, tripCount] = await Promise.all([
    meta.get("owner"),
    meta.get("sync"),
    tx.objectStore("trips").count(),
  ]);
  return {
    owner: ownerOf(owner),
    sync: sync && "at" in sync ? sync : null,
    tripCount,
  };
}

/** Unchecked: the status of whatever the store holds. For the session only. */
export async function getStatus(): Promise<StoreStatus> {
  const db = await open();
  const tx = db.transaction(["meta", "trips"], "readonly");
  const status = await readStatus(tx);
  await tx.done;
  return status;
}

/** Owner-checked: null unless the store's owner is `ownerId`. */
export function getStatusOf(ownerId: string): Promise<StoreStatus | null> {
  return readOwned<StoreStatus | null>(ownerId, null, readStatus);
}

async function clearBoth(): Promise<void> {
  const db = await open();
  const tx = db.transaction(["meta", "trips"], "readwrite");
  await Promise.all([tx.objectStore("meta").clear(), tx.objectStore("trips").clear()]);
  await tx.done;
}

/** True only when the delete finished. A blocked delete is not known to be done. */
function deleteDatabase(): Promise<boolean> {
  return new Promise((resolve) => {
    try {
      const req = indexedDB.deleteDatabase(DB_NAME);
      req.onsuccess = () => resolve(true);
      req.onerror = () => resolve(false);
      req.onblocked = () => resolve(false);
    } catch {
      resolve(false);
    }
  });
}

/**
 * Empties the store. Clears both stores in one transaction; on a failure closes the
 * connection and tries once more on a new one; then deletes the database. Resolves `true`
 * only when the store is known to be empty, and removes the owner mirror only then.
 * Never rejects.
 */
export async function wipe(): Promise<boolean> {
  let ok = false;
  try {
    await clearBoth();
    ok = true;
  } catch {
    closeStore();
    try {
      await clearBoth();
      ok = true;
    } catch {
      try {
        await closeConnection(takeOpen());
        ok = await deleteDatabase();
      } catch {
        ok = false;
      }
    }
  }
  if (ok) clearOwnerMirror();
  return ok;
}
