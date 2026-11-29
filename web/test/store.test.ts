import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { IDBFactory } from "fake-indexeddb";
import { openDB } from "idb";
import {
  DB_NAME,
  DB_VERSION,
  closeStore,
  deleteBundle,
  getBundle,
  getOwner,
  getStatus,
  identityOf,
  listAllBundleIdsUnchecked,
  getStatusOf,
  listBundleIds,
  listBundles,
  putBundle,
  recordSync,
  retainBundles,
  setOwner,
  wipe,
  type TripBundle,
} from "../src/lib/offline/store";
import { getOwnerMirror } from "../src/lib/offline/flags";
import { buildItinerary, buildMe, buildParticipant, buildTrip } from "./helpers";

const NOW = new Date("2026-03-01T10:00:00.000Z");
const A = identityOf(buildMe({ id: "user-a" }));
const B = identityOf(buildMe({ id: "user-b" }));

function bundle(id: string, syncedAt = "2026-03-01T09:00:00.000Z"): TripBundle {
  return {
    id,
    trip: buildTrip({ id }),
    participants: [buildParticipant({ tripId: id })],
    itineraries: [buildItinerary({ tripId: id })],
    syncedAt,
  };
}

async function snapshot() {
  return {
    owner: await getOwner(),
    bundles: await listAllBundleIdsUnchecked(),
    status: await getStatus(),
  };
}

afterEach(() => {
  vi.restoreAllMocks();
});

beforeEach(() => {
  // setup.ts has already installed a fresh IDBFactory; drop the memoized connection.
  closeStore();
});

describe("test isolation", () => {
  it("gives every test an empty database", async () => {
    await setOwner(A, NOW);
    await putBundle(A.id, bundle("t1"));
    expect((await getStatus()).tripCount).toBe(1);

    // What the beforeEach does: new factory (setup.ts) plus closeStore.
    closeStore();
    vi.stubGlobal("indexedDB", new IDBFactory());
    expect(await getOwner()).toBeNull();
    expect(await listAllBundleIdsUnchecked()).toEqual([]);
    expect(await getStatus()).toEqual({ owner: null, sync: null, tripCount: 0 });
  });
});

describe("constants and identityOf", () => {
  it("exports the database name and version", () => {
    expect(DB_NAME).toBe("trips-offline");
    expect(DB_VERSION).toBeGreaterThanOrEqual(1);
  });

  it("drops the emails list", () => {
    const me = buildMe({ id: "user-a", avatarUrl: "https://example.test/a.png" });
    const identity = identityOf(me);
    expect(identity).toEqual({
      id: "user-a",
      name: me.name,
      email: me.email,
      role: me.role,
      avatarUrl: "https://example.test/a.png",
    });
    expect("emails" in identity).toBe(false);
  });
});

describe("round trip", () => {
  it("reads back owner, bundle and sync record", async () => {
    expect(await getOwner()).toBeNull();
    await setOwner(A, NOW);
    expect(await getOwner()).toEqual({ identity: A, savedAt: NOW.toISOString() });

    const b = bundle("t1");
    expect(await putBundle(A.id, b)).toBe(true);
    expect(await getBundle(A.id, "t1")).toEqual(b);
    expect(await getBundle(A.id, "missing")).toBeUndefined();
    expect(await listBundles(A.id)).toEqual([b]);
    expect(await listBundleIds(A.id)).toEqual(["t1"]);

    const sync = { at: "2026-03-01T09:30:00.000Z", complete: true };
    expect(await recordSync(A.id, sync)).toBe(true);
    expect((await getStatus()).sync).toEqual(sync);
  });

  it("putBundle replaces a bundle with the same id", async () => {
    await setOwner(A, NOW);
    await putBundle(A.id, bundle("t1", "2026-03-01T01:00:00.000Z"));
    await putBundle(A.id, bundle("t1", "2026-03-01T02:00:00.000Z"));
    expect(await listBundleIds(A.id)).toEqual(["t1"]);
    expect((await getBundle(A.id, "t1"))?.syncedAt).toBe("2026-03-01T02:00:00.000Z");
  });

  it("deleteBundle removes one bundle", async () => {
    await setOwner(A, NOW);
    await putBundle(A.id, bundle("t1"));
    await putBundle(A.id, bundle("t2"));
    expect(await deleteBundle(A.id, "t1")).toBe(true);
    expect(await listBundleIds(A.id)).toEqual(["t2"]);
  });

  it("retainBundles keeps only the listed ids", async () => {
    await setOwner(A, NOW);
    for (const id of ["t1", "t2", "t3"]) await putBundle(A.id, bundle(id));
    expect(await retainBundles(A.id, ["t2", "unknown"])).toBe(true);
    expect(await listBundleIds(A.id)).toEqual(["t2"]);
  });

  it("retainBundles with an empty list deletes every bundle and leaves meta alone", async () => {
    await setOwner(A, NOW);
    const sync = { at: "2026-03-01T09:30:00.000Z", complete: false };
    await recordSync(A.id, sync);
    await putBundle(A.id, bundle("t1"));
    await putBundle(A.id, bundle("t2"));
    expect(await retainBundles(A.id, [])).toBe(true);
    expect(await listBundles(A.id)).toEqual([]);
    expect(await getOwner()).toEqual({ identity: A, savedAt: NOW.toISOString() });
    expect((await getStatus()).sync).toEqual(sync);
  });
});

describe("getStatus", () => {
  it("is empty on a new database", async () => {
    expect(await getStatus()).toEqual({ owner: null, sync: null, tripCount: 0 });
  });

  it("counts trips and reports owner and sync", async () => {
    await setOwner(A, NOW);
    await putBundle(A.id, bundle("t1"));
    await putBundle(A.id, bundle("t2"));
    await putBundle(A.id, bundle("t3"));
    await recordSync(A.id, { at: "2026-03-01T09:30:00.000Z", complete: true });
    const s = await getStatus();
    expect(s.tripCount).toBe(3);
    expect(s.owner?.identity.id).toBe("user-a");
    expect(s.sync).toEqual({ at: "2026-03-01T09:30:00.000Z", complete: true });
  });

  it("does not mistake the sync record for an owner or the owner for a sync record", async () => {
    await setOwner(A, NOW);
    const s = await getStatus();
    expect(s.sync).toBeNull();
    expect(s.owner).not.toBeNull();
  });
});

describe("owner guard", () => {
  type Write = [string, (id: string | null) => Promise<boolean>];
  const writes: Write[] = [
    ["putBundle", (id) => putBundle(id as string, bundle("new"))],
    ["deleteBundle", (id) => deleteBundle(id as string, "existing")],
    ["retainBundles", (id) => retainBundles(id as string, [])],
    ["recordSync", (id) => recordSync(id as string, { at: "2026-03-02T00:00:00.000Z", complete: true })],
  ];

  describe.each(writes)("%s", (_name, write) => {
    it("returns false and changes nothing for a wrong owner", async () => {
      await setOwner(A, NOW);
      await putBundle(A.id, bundle("existing"));
      await recordSync(A.id, { at: "2026-03-01T00:00:00.000Z", complete: true });
      const before = await snapshot();

      expect(await write(B.id)).toBe(false);
      expect(await snapshot()).toEqual(before);
    });

    it("returns false and changes nothing when there is no owner", async () => {
      // Database exists (opened by a read) but has no owner.
      expect(await getOwner()).toBeNull();
      expect(await write("user-a")).toBe(false);
      expect(await snapshot()).toEqual({
        owner: null,
        bundles: [],
        status: { owner: null, sync: null, tripCount: 0 },
      });
    });

    it("returns false after wipe", async () => {
      await setOwner(A, NOW);
      await wipe();
      expect(await write(A.id)).toBe(false);
      expect(await listAllBundleIdsUnchecked()).toEqual([]);
      expect((await getStatus()).sync).toBeNull();
    });

    it("returns true for the right owner", async () => {
      await setOwner(A, NOW);
      await putBundle(A.id, bundle("existing"));
      expect(await write(A.id)).toBe(true);
    });
  });
});

describe("setOwner", () => {
  it("over a different owner clears trips and sync, and the old owner can no longer write", async () => {
    await setOwner(A, NOW);
    await putBundle(A.id, bundle("t1"));
    await recordSync(A.id, { at: "2026-03-01T09:30:00.000Z", complete: true });

    await setOwner(B, NOW);
    expect(await listAllBundleIdsUnchecked()).toEqual([]);
    const s = await getStatus();
    expect(s.sync).toBeNull();
    expect(s.owner?.identity.id).toBe("user-b");

    expect(await putBundle(A.id, bundle("late"))).toBe(false);
    expect(await recordSync(A.id, { at: "x", complete: true })).toBe(false);
    expect(await listAllBundleIdsUnchecked()).toEqual([]);
    expect(await putBundle(B.id, bundle("mine"))).toBe(true);
  });

  it("with the same id keeps trips and sync, and refreshes the identity", async () => {
    await setOwner(A, NOW);
    await putBundle(A.id, bundle("t1"));
    const sync = { at: "2026-03-01T09:30:00.000Z", complete: true };
    await recordSync(A.id, sync);

    const later = new Date("2026-03-05T00:00:00.000Z");
    await setOwner({ ...A, name: "Renamed Fake" }, later);
    expect(await listBundleIds(A.id)).toEqual(["t1"]);
    const s = await getStatus();
    expect(s.sync).toEqual(sync);
    expect(s.owner?.identity.name).toBe("Renamed Fake");
    expect(s.owner?.savedAt).toBe(later.toISOString());
  });

  it("writes the offline_owner_id mirror, and wipe removes it", async () => {
    expect(getOwnerMirror()).toBeNull();
    await setOwner(A, NOW);
    expect(localStorage.getItem("offline_owner_id")).toBe("user-a");
    await setOwner(B, NOW);
    expect(localStorage.getItem("offline_owner_id")).toBe("user-b");
    await wipe();
    expect(localStorage.getItem("offline_owner_id")).toBeNull();
  });
});

describe("wipe", () => {
  it("empties both stores and leaves the database usable", async () => {
    await setOwner(A, NOW);
    await putBundle(A.id, bundle("t1"));
    await recordSync(A.id, { at: "2026-03-01T09:30:00.000Z", complete: true });

    await wipe();
    expect(await getStatus()).toEqual({ owner: null, sync: null, tripCount: 0 });

    await setOwner(B, NOW);
    expect(await putBundle(B.id, bundle("t9"))).toBe(true);
    expect(await listBundleIds(B.id)).toEqual(["t9"]);
  });

  it("works on a database that was never written", async () => {
    await expect(wipe()).resolves.toBe(true);
    expect(await getStatus()).toEqual({ owner: null, sync: null, tripCount: 0 });
  });

  it("works when called twice", async () => {
    await expect(wipe()).resolves.toBe(true);
    await expect(wipe()).resolves.toBe(true);
  });
});

describe("races", () => {
  async function expectNoBundleFromA(ownerAfter: string | null) {
    const owner = await getOwner();
    expect(owner?.identity.id ?? null).toBe(ownerAfter);
    // A bundle written for A must not survive under B or under no owner.
    expect(await listAllBundleIdsUnchecked()).toEqual([]);
  }

  it("putBundle(A) then setOwner(B) in one tick leaves no A bundle under B", async () => {
    await setOwner(A, NOW);
    const [put] = await Promise.all([putBundle(A.id, bundle("a1")), setOwner(B, NOW)]);
    expect(typeof put).toBe("boolean");
    await expectNoBundleFromA("user-b");
  });

  it("setOwner(B) then putBundle(A) in one tick leaves no A bundle under B", async () => {
    await setOwner(A, NOW);
    const [, put] = await Promise.all([setOwner(B, NOW), putBundle(A.id, bundle("a1"))]);
    expect(put).toBe(false);
    await expectNoBundleFromA("user-b");
  });

  it("putBundle(A) then wipe() in one tick leaves no bundle and no owner", async () => {
    await setOwner(A, NOW);
    await Promise.all([putBundle(A.id, bundle("a1")), wipe()]);
    await expectNoBundleFromA(null);
  });

  it("wipe() then putBundle(A) in one tick leaves no bundle and no owner", async () => {
    await setOwner(A, NOW);
    const [, put] = await Promise.all([wipe(), putBundle(A.id, bundle("a1"))]);
    expect(put).toBe(false);
    await expectNoBundleFromA(null);
  });

  it("many puts racing a switch of owner never leave an A bundle under B", async () => {
    await setOwner(A, NOW);
    await Promise.all([
      ...[1, 2, 3, 4, 5].map((n) => putBundle(A.id, bundle(`a${n}`))),
      setOwner(B, NOW),
      ...[6, 7, 8].map((n) => putBundle(A.id, bundle(`a${n}`))),
    ]);
    await expectNoBundleFromA("user-b");
  });

  it("recordSync(A) racing setOwner(B) leaves no sync record under B", async () => {
    await setOwner(A, NOW);
    await Promise.all([recordSync(A.id, { at: "x", complete: true }), setOwner(B, NOW)]);
    expect((await getStatus()).sync).toBeNull();
    await setOwner(A, NOW);
    await Promise.all([setOwner(B, NOW), recordSync(A.id, { at: "x", complete: true })]);
    expect((await getStatus()).sync).toBeNull();
  });
});

describe("upgrade", () => {
  // DB_VERSION is a constant, so the version the store opens with is raised by wrapping
  // indexedDB.open: a database the store created at DB_VERSION is then "lower" than the
  // requested one and the real upgrade callback runs, as it would in a release with a higher
  // DB_VERSION.
  function openAtHigherVersion() {
    const real = indexedDB;
    vi.stubGlobal("indexedDB", {
      open: (name: string, version?: number) => real.open(name, (version ?? 1) + 1),
    });
  }

  it("ends with only meta and trips, and starts empty, when the database has other stores", async () => {
    const old = await openDB(DB_NAME, DB_VERSION, {
      upgrade(db) {
        db.createObjectStore("legacy");
        const trips = db.createObjectStore("trips", { keyPath: "oldKey" });
        trips.put({ oldKey: "x" });
        db.createObjectStore("meta").put("stale", "owner");
      },
    });
    await old.put("legacy", 1, "k");
    old.close();

    openAtHigherVersion();
    expect(await getOwner()).toBeNull();
    expect(await listAllBundleIdsUnchecked()).toEqual([]);
    expect(await getStatus()).toEqual({ owner: null, sync: null, tripCount: 0 });
    // Later writes work against the rebuilt stores (keyPath "id").
    await setOwner(A, NOW);
    expect(await putBundle(A.id, bundle("t1"))).toBe(true);
    closeStore();

    const check = await openDB(DB_NAME);
    expect(check.version).toBe(DB_VERSION + 1);
    expect([...check.objectStoreNames].sort()).toEqual(["meta", "trips"]);
    check.close();
  });

  it("a higher version than the one that stored data starts empty", async () => {
    await setOwner(A, NOW);
    await putBundle(A.id, bundle("t1"));
    await recordSync(A.id, { at: "x", complete: true });
    closeStore();

    openAtHigherVersion();
    expect(await getStatus()).toEqual({ owner: null, sync: null, tripCount: 0 });
  });
});

describe("failed open", () => {
  it("does not poison later calls", async () => {
    const real = indexedDB;
    let calls = 0;
    vi.stubGlobal("indexedDB", {
      open: (name: string, version?: number) => {
        calls += 1;
        if (calls === 1) throw new Error("fake open failure");
        return real.open(name, version);
      },
    });

    await expect(getOwner()).rejects.toThrow("fake open failure");
    expect(await getOwner()).toBeNull();
    await setOwner(A, NOW);
    expect((await getOwner())?.identity.id).toBe("user-a");
  });
});

describe("setOwner with no owner (Gate 2)", () => {
  async function seedOrphans() {
    // The store has no API for bundles without an owner: write them through the raw database.
    const raw = await openDB(DB_NAME, DB_VERSION, {
      upgrade(db) {
        db.createObjectStore("meta");
        db.createObjectStore("trips", { keyPath: "id" });
      },
    });
    await raw.put("trips", bundle("orphan1"));
    await raw.put("trips", bundle("orphan2"));
    await raw.put("meta", { at: "2026-03-01T09:30:00.000Z", complete: true }, "sync");
    raw.close();
  }

  it("clears orphan bundles and a stale sync record instead of adopting them", async () => {
    await seedOrphans();
    expect(await listAllBundleIdsUnchecked()).toEqual(["orphan1", "orphan2"]);
    expect(await getOwner()).toBeNull();

    await setOwner(A, NOW);
    expect(await listAllBundleIdsUnchecked()).toEqual([]);
    expect(await listBundles(A.id)).toEqual([]);
    const s = await getStatus();
    expect(s.sync).toBeNull();
    expect(s.tripCount).toBe(0);
    expect(s.owner?.identity.id).toBe("user-a");
  });

  it("still keeps trips when the same user signs in again", async () => {
    await setOwner(A, NOW);
    await putBundle(A.id, bundle("t1"));
    await setOwner(A, NOW);
    expect(await listBundleIds(A.id)).toEqual(["t1"]);
  });
});

describe("owner-checked reads", () => {
  it("answer empty for the wrong owner", async () => {
    await setOwner(A, NOW);
    await putBundle(A.id, bundle("t1"));
    await recordSync(A.id, { at: "2026-03-01T09:30:00.000Z", complete: true });

    expect(await listBundles(B.id)).toEqual([]);
    expect(await listBundleIds(B.id)).toEqual([]);
    expect(await getBundle(B.id, "t1")).toBeUndefined();
    expect(await getStatusOf(B.id)).toBeNull();
    // The right owner still sees everything.
    expect(await listBundleIds(A.id)).toEqual(["t1"]);
    expect((await getStatusOf(A.id))?.tripCount).toBe(1);
  });

  it("answer empty when there is no owner, even with bundles in the store", async () => {
    const raw = await openDB(DB_NAME, DB_VERSION, {
      upgrade(db) {
        db.createObjectStore("meta");
        db.createObjectStore("trips", { keyPath: "id" });
      },
    });
    await raw.put("trips", bundle("orphan"));
    raw.close();

    expect(await listBundles(A.id)).toEqual([]);
    expect(await listBundleIds(A.id)).toEqual([]);
    expect(await getBundle(A.id, "orphan")).toBeUndefined();
    expect(await getStatusOf(A.id)).toBeNull();
    // The unchecked reads still show it, for the session's owner check.
    expect(await listAllBundleIdsUnchecked()).toEqual(["orphan"]);
  });

  it("answer empty after a wipe", async () => {
    await setOwner(A, NOW);
    await putBundle(A.id, bundle("t1"));
    await wipe();
    expect(await listBundleIds(A.id)).toEqual([]);
    expect(await getStatusOf(A.id)).toBeNull();
  });
});

describe("recordSync and the mirror", () => {
  it("restores a removed offline_owner_id mirror", async () => {
    await setOwner(A, NOW);
    localStorage.removeItem("offline_owner_id");
    expect(await recordSync(A.id, { at: "2026-03-01T09:30:00.000Z", complete: true })).toBe(true);
    expect(localStorage.getItem("offline_owner_id")).toBe("user-a");
  });

  it("does not write the mirror for a wrong owner", async () => {
    await setOwner(A, NOW);
    localStorage.removeItem("offline_owner_id");
    expect(await recordSync(B.id, { at: "x", complete: true })).toBe(false);
    expect(localStorage.getItem("offline_owner_id")).toBeNull();
  });
});

describe("wipe stages", () => {
  async function fill() {
    await setOwner(A, NOW);
    await putBundle(A.id, bundle("t1"));
    await recordSync(A.id, { at: "2026-03-01T09:30:00.000Z", complete: true });
  }
  const EMPTY = { owner: null, sync: null, tripCount: 0 };

  it("retries once on a new connection when clear throws once", async () => {
    await fill();
    const clear = vi.spyOn(IDBObjectStore.prototype, "clear").mockImplementationOnce(() => {
      throw new Error("fake clear failure");
    });
    const del = vi.spyOn(indexedDB, "deleteDatabase");
    await expect(wipe()).resolves.toBe(true);
    expect(clear).toHaveBeenCalled();
    expect(del).not.toHaveBeenCalled();
    clear.mockRestore();
    expect(await getStatus()).toEqual(EMPTY);
    expect(localStorage.getItem("offline_owner_id")).toBeNull();
  });

  it("falls back to deleteDatabase when clear throws twice", async () => {
    await fill();
    const clear = vi.spyOn(IDBObjectStore.prototype, "clear").mockImplementation(() => {
      throw new Error("fake clear failure");
    });
    const del = vi.spyOn(indexedDB, "deleteDatabase");
    await expect(wipe()).resolves.toBe(true);
    expect(del).toHaveBeenCalledWith(DB_NAME);
    clear.mockRestore();
    expect(await getStatus()).toEqual(EMPTY);
    expect(localStorage.getItem("offline_owner_id")).toBeNull();
    // The store is usable again afterwards.
    await setOwner(B, NOW);
    expect(await putBundle(B.id, bundle("t2"))).toBe(true);
  });

  function failingDelete(how: "error" | "blocked" | "throw") {
    const clear = vi.spyOn(IDBObjectStore.prototype, "clear").mockImplementation(() => {
      throw new Error("fake clear failure");
    });
    vi.spyOn(indexedDB, "deleteDatabase").mockImplementation((() => {
      if (how === "throw") throw new Error("fake delete failure");
      const req: { onerror?: () => void; onblocked?: () => void } = {};
      setTimeout(() => (how === "error" ? req.onerror?.() : req.onblocked?.()), 0);
      return req;
    }) as never);
    return clear;
  }

  it.each(["error", "blocked", "throw"] as const)(
    "resolves false and keeps the mirror when the delete fails (%s)",
    async (how) => {
      await fill();
      failingDelete(how);
      await expect(wipe()).resolves.toBe(false);
      expect(localStorage.getItem("offline_owner_id")).toBe("user-a");
    },
  );

  it("never rejects, and a later wipe that works resolves true and removes the mirror", async () => {
    await fill();
    const clear = failingDelete("error");
    await expect(wipe()).resolves.toBe(false);
    clear.mockRestore();
    vi.restoreAllMocks();
    await expect(wipe()).resolves.toBe(true);
    expect(await getStatus()).toEqual(EMPTY);
    expect(localStorage.getItem("offline_owner_id")).toBeNull();
  });
});
