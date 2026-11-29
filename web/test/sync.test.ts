import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  buildItinerary,
  buildMe,
  buildParticipant,
  buildTrip,
  apiError,
  withLock,
  withLockBusy,
} from "./helpers";
import { fullSync, saveLoadedTrip, SYNC_CONCURRENCY, type SyncApi, type SyncDeps } from "../src/lib/offline/sync";
import * as store from "../src/lib/offline/store";
import type { Itinerary, Participant, Trip } from "../src/lib/types";

const NOW = new Date(2026, 5, 10, 12, 0, 0); // local noon, 10 June 2026
const OWNER = "user-1";

const identity = (id: string) => store.identityOf(buildMe({ id }));
const seedOwner = (id = OWNER) => store.setOwner(identity(id), NOW);
const trip = (id: string, over: Partial<Trip> = {}) =>
  buildTrip({ id, name: `Trip ${id}`, startDate: "2026-06-12", endDate: "2026-06-20", ...over });

interface Fake {
  api: SyncApi;
  calls: { trips: number; participants: string[]; itineraries: string[] };
}

/** A fake API. `parts` and `itins` may be per-trip functions to fail, gate or delay. */
function fakeApi(
  list: Trip[] | (() => Promise<Trip[]>),
  opts: {
    parts?: (id: string) => Promise<Participant[]>;
    itins?: (id: string) => Promise<Itinerary[]>;
  } = {},
): Fake {
  const calls: Fake["calls"] = { trips: 0, participants: [], itineraries: [] };
  return {
    calls,
    api: {
      listTrips: () => {
        calls.trips++;
        return typeof list === "function" ? list() : Promise.resolve(list);
      },
      listParticipants: (id) => {
        calls.participants.push(id);
        return opts.parts ? opts.parts(id) : Promise.resolve([buildParticipant({ id: `p-${id}`, tripId: id })]);
      },
      listItineraries: (id) => {
        calls.itineraries.push(id);
        return opts.itins ? opts.itins(id) : Promise.resolve([buildItinerary({ id: `i-${id}`, tripId: id })]);
      },
    },
  };
}

const deps = (api: SyncApi, over: Partial<SyncDeps> = {}): SyncDeps => ({
  api,
  now: () => NOW,
  withLock,
  ...over,
});

function deferred<T = void>() {
  let resolve!: (v: T) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

async function oldBundle(id: string) {
  const b = {
    id,
    trip: trip(id, { name: "OLD" }),
    participants: [],
    itineraries: [buildItinerary({ id: "old-i", tripId: id, confirmationNumber: "OLD-0001" })],
    syncedAt: "2026-06-01T00:00:00.000Z",
  };
  expect(await store.putBundle(OWNER, b)).toBe(true);
  return b;
}

beforeEach(() => {
  store.closeStore();
});
afterEach(() => {
  store.closeStore();
  vi.restoreAllMocks();
});

describe("fullSync: stored data", () => {
  it("stores exactly { id, trip, participants, itineraries, syncedAt }, deep-equal to the API answer", async () => {
    await seedOwner();
    const t = trip("a");
    const parts = [buildParticipant({ id: "p1", tripId: "a" })];
    const itins = [buildItinerary({ id: "i1", tripId: "a" })];
    const { api } = fakeApi([t], { parts: async () => parts, itins: async () => itins });
    expect(await fullSync(OWNER, deps(api))).toEqual({ status: "ok", saved: 1, failed: 0 });
    const b = await store.getBundle(OWNER, "a");
    expect(Object.keys(b!).sort()).toEqual(["id", "itineraries", "participants", "syncedAt", "trip"]);
    expect(b).toEqual({ id: "a", trip: t, participants: parts, itineraries: itins, syncedAt: NOW.toISOString() });
    const st = await store.getStatus();
    expect(st.sync).toEqual({ at: NOW.toISOString(), complete: true });
  });

  it("downgrade: a Viewer-shaped itinerary without confirmationNumber is not merged with an older bundle", async () => {
    await seedOwner();
    const old = {
      id: "a",
      trip: trip("a", { name: "OLD" }),
      participants: [],
      itineraries: [
        buildItinerary({
          id: "same-id",
          tripId: "a",
          confirmationNumber: "OLD-0001",
          content: { title: "Old", travelers: [{ ticketNumber: "OLD-TKT" }] } as unknown as Itinerary["content"],
        }),
      ],
      syncedAt: "2026-06-01T00:00:00.000Z",
    };
    expect(await store.putBundle(OWNER, old)).toBe(true);
    const viewer = buildItinerary({ id: "same-id", tripId: "a" }) as Partial<Itinerary>;
    delete viewer.confirmationNumber;
    const { api } = fakeApi([trip("a")], { itins: async () => [viewer as Itinerary] });
    await fullSync(OWNER, deps(api));
    const b = await store.getBundle(OWNER, "a");
    expect(b!.itineraries).toEqual([viewer]);
    expect("confirmationNumber" in b!.itineraries[0]).toBe(false);
    const json = JSON.stringify(b);
    expect(json).not.toContain("OLD-0001");
    expect(json).not.toContain("OLD-TKT");
  });

  it("removes a trip that is missing from the new list", async () => {
    await seedOwner();
    await oldBundle("gone");
    const { api } = fakeApi([trip("a")]);
    await fullSync(OWNER, deps(api));
    expect((await store.listBundleIds(OWNER)).sort()).toEqual(["a"]);
  });

  it("skips a trip that ended more than 3 days ago and keeps one that ended yesterday", async () => {
    await seedOwner();
    const { api } = fakeApi([
      trip("old", { startDate: "2026-06-01", endDate: "2026-06-06" }),
      trip("yesterday", { startDate: "2026-06-05", endDate: "2026-06-09" }),
    ]);
    const r = await fullSync(OWNER, deps(api));
    expect(r).toEqual({ status: "ok", saved: 1, failed: 0 });
    expect(await store.listBundleIds(OWNER)).toEqual(["yesterday"]);
  });

  it("60 trips store 50", async () => {
    await seedOwner();
    const list = Array.from({ length: 60 }, (_, i) =>
      trip(`t${String(i).padStart(2, "0")}`, {
        startDate: `2026-07-${String((i % 28) + 1).padStart(2, "0")}`,
        endDate: "2026-08-30",
      }),
    );
    const { api } = fakeApi(list);
    const r = await fullSync(OWNER, deps(api));
    expect(r).toEqual({ status: "ok", saved: 50, failed: 0 });
    expect(await store.listBundleIds(OWNER)).toHaveLength(50);
  });
});

describe("fullSync: per-trip failures", () => {
  it.each([403, 404])("%i on one trip deletes its bundle", async (status) => {
    await seedOwner();
    await oldBundle("a");
    await oldBundle("b");
    const { api } = fakeApi([trip("a"), trip("b")], {
      parts: async (id) => {
        if (id === "a") throw apiError("http", status);
        return [];
      },
    });
    const r = await fullSync(OWNER, deps(api));
    expect(r).toEqual({ status: "ok", saved: 1, failed: 0 });
    expect(await store.getBundle(OWNER, "a")).toBeUndefined();
    expect((await store.getBundle(OWNER, "b"))!.syncedAt).toBe(NOW.toISOString());
    expect((await store.getStatus()).sync!.complete).toBe(true);
  });

  it("network failure, timeout and 503 keep the old bundle while the others update (more failures than workers)", async () => {
    await seedOwner();
    const failIds = ["n1", "t1", "s1", "n2", "t2", "s2", "n3"];
    expect(failIds.length).toBeGreaterThan(SYNC_CONCURRENCY + 1);
    const old = await Promise.all(failIds.map(oldBundle));
    const errFor = (id: string) =>
      id.startsWith("n") ? apiError("network") : id.startsWith("t") ? apiError("timeout") : apiError("http", 503);
    const healthy = ["ok1", "ok2", "ok3", "ok4", "ok5"];
    const { api } = fakeApi([...failIds, ...healthy].map((id) => trip(id)), {
      parts: async (id) => {
        if (failIds.includes(id)) throw errFor(id);
        return [];
      },
    });
    const r = await fullSync(OWNER, deps(api));
    expect(r).toEqual({ status: "ok", saved: healthy.length, failed: failIds.length });
    for (const b of old) expect(await store.getBundle(OWNER, b.id)).toEqual(b);
    for (const id of healthy) expect((await store.getBundle(OWNER, id))!.syncedAt).toBe(NOW.toISOString());
    expect((await store.getStatus()).sync).toEqual({ at: NOW.toISOString(), complete: false });
  });
});

describe("fullSync: step 1 and Access", () => {
  it("an Access redirect at step 1 changes nothing", async () => {
    await seedOwner();
    const b = await oldBundle("a");
    await store.recordSync(OWNER, { at: "2026-06-01T00:00:00.000Z", complete: true });
    const before = await store.getStatus();
    const { api } = fakeApi(() => Promise.reject(apiError("access_redirect")));
    expect(await fullSync(OWNER, deps(api))).toEqual({ status: "signin" });
    expect(await store.getStatus()).toEqual(before);
    expect(await store.getBundle(OWNER, "a")).toEqual(b);
  });

  it("an Access redirect mid-run stops the run, later writes do not happen, earlier ones stay", async () => {
    await seedOwner();
    const gates = { a: deferred<Participant[]>(), b: deferred<Participant[]>(), c: deferred<Participant[]>() };
    const { api, calls } = fakeApi([trip("d"), trip("a"), trip("b"), trip("c")], {
      parts: (id) => (id in gates ? gates[id as "a"].promise : Promise.resolve([])),
    });
    const p = fullSync(OWNER, deps(api));
    await vi.waitFor(async () => expect(await store.getBundle(OWNER, "d")).toBeDefined());
    await vi.waitFor(() => expect(calls.participants).toEqual(expect.arrayContaining(["a", "b", "c"])));
    gates.a.reject(apiError("access_redirect"));
    await new Promise((r) => setTimeout(r, 10));
    gates.b.resolve([]);
    gates.c.resolve([]);
    expect(await p).toEqual({ status: "signin" });
    await new Promise((r) => setTimeout(r, 10));
    expect(await store.getBundle(OWNER, "b")).toBeUndefined();
    expect(await store.getBundle(OWNER, "c")).toBeUndefined();
    expect(await store.getBundle(OWNER, "d")).toBeDefined();
    expect((await store.getStatus()).sync).toBeNull();
  });

  it("step 1 unreachable gives unreachable and leaves the store alone", async () => {
    await seedOwner();
    const b = await oldBundle("a");
    for (const kind of ["network", "timeout"] as const) {
      const { api } = fakeApi(() => Promise.reject(apiError(kind)));
      expect(await fullSync(OWNER, deps(api))).toEqual({ status: "unreachable" });
    }
    expect(await store.getBundle(OWNER, "a")).toEqual(b);
    expect((await store.getStatus()).sync).toBeNull();
  });

  it("another step 1 error gives error and leaves the store alone", async () => {
    await seedOwner();
    const b = await oldBundle("a");
    const { api } = fakeApi(() => Promise.reject(apiError("http", 400)));
    const r = await fullSync(OWNER, deps(api));
    expect(r.status).toBe("error");
    expect(await store.getBundle(OWNER, "a")).toEqual(b);
    expect((await store.getStatus()).sync).toBeNull();
  });
});

describe("fullSync: AC 4 through the sync (listed trips that no longer belong)", () => {
  it("a saved bundle for a listed trip that ended more than 3 days ago is gone after the sync", async () => {
    await seedOwner();
    const ended = trip("ended", { startDate: "2026-06-01", endDate: "2026-06-06" });
    expect(await store.putBundle(OWNER, { id: "ended", trip: ended, participants: [], itineraries: [], syncedAt: "x" })).toBe(true);
    const { api, calls } = fakeApi([ended, trip("current")]);
    expect(await fullSync(OWNER, deps(api))).toEqual({ status: "ok", saved: 1, failed: 0 });
    expect(await store.getBundle(OWNER, "ended")).toBeUndefined();
    expect(await store.listBundleIds(OWNER)).toEqual(["current"]);
    expect(calls.participants).toEqual(["current"]);
  });

  it("a saved bundle for a listed trip beyond the 50 trip cap is gone after the sync", async () => {
    await seedOwner();
    // The cap keeps the 50 earliest start dates. "late" starts last, so it is the 51st.
    const list = Array.from({ length: 50 }, (_, i) =>
      trip(`t${String(i).padStart(2, "0")}`, { startDate: `2026-07-${String((i % 28) + 1).padStart(2, "0")}`, endDate: "2026-08-30" }),
    );
    const late = trip("late", { startDate: "2026-12-01", endDate: "2026-12-05" });
    expect(await store.putBundle(OWNER, { id: "late", trip: late, participants: [], itineraries: [], syncedAt: "x" })).toBe(true);
    const { api } = fakeApi([...list, late]);
    expect(await fullSync(OWNER, deps(api))).toEqual({ status: "ok", saved: 50, failed: 0 });
    expect(await store.getBundle(OWNER, "late")).toBeUndefined();
    expect(await store.listBundleIds(OWNER)).toHaveLength(50);
  });
});

describe("fullSync: a throwing store stops every worker", () => {
  async function settleAfter(mkBreak: () => { spy: { mock: { calls: unknown[] } } }, failFirst: "delete" | "put") {
    await seedOwner();
    const gates = ["b", "c", "d"].map((id) => [id, deferred<Participant[]>()] as const);
    const gateOf = new Map(gates);
    const old = await oldBundle("a");
    const { api, calls } = fakeApi([trip("a"), trip("b"), trip("c"), trip("d"), trip("e"), trip("f")], {
      parts: async (id) => {
        if (id === "a" && failFirst === "delete") throw apiError("http", 404);
        const g = gateOf.get(id);
        return g ? g.promise : [];
      },
    });
    const { spy } = mkBreak();
    const p = fullSync(OWNER, deps(api));
    await vi.waitFor(() => expect(spy.mock.calls.length).toBeGreaterThan(0));
    await vi.waitFor(() => expect(calls.participants).toEqual(expect.arrayContaining(["b", "c", "d"])));
    for (const [, g] of gates) g.resolve([]);
    const result = await p;
    const snap = { participants: [...calls.participants], itineraries: [...calls.itineraries], trips: calls.trips, store: spy.mock.calls.length };
    await new Promise((r) => setTimeout(r, 40));
    expect({ participants: calls.participants, itineraries: calls.itineraries, trips: calls.trips, store: spy.mock.calls.length }).toEqual(snap);
    return { result, old };
  }

  it("deleteBundle throwing gives error, and nothing is fetched or written after fullSync returns", async () => {
    const { result, old } = await settleAfter(() => ({ spy: vi.spyOn(store, "deleteBundle").mockRejectedValue(new Error("disk gone")) }), "delete");
    expect(result).toEqual({ status: "error", message: "disk gone" });
    expect(await store.getBundle(OWNER, "a")).toEqual(old);
    expect(await store.listBundleIds(OWNER)).toEqual(["a"]);
    expect((await store.getStatus()).sync).toBeNull();
  });

  it("putBundle throwing gives error, and nothing is fetched or written after fullSync returns", async () => {
    const { result } = await settleAfter(() => ({ spy: vi.spyOn(store, "putBundle").mockRejectedValue(new Error("quota")) }), "put");
    expect(result).toEqual({ status: "error", message: "quota" });
    expect(await store.listBundleIds(OWNER)).toEqual(["a"]); // only the seeded old bundle
    expect((await store.getStatus()).sync).toBeNull();
  });
});

describe("fullSync: 401", () => {
  it("a 401 on one trip counts as failed and keeps the old bundle", async () => {
    await seedOwner();
    const old = await oldBundle("a");
    const { api } = fakeApi([trip("a"), trip("b")], {
      itins: async (id) => {
        if (id === "a") throw apiError("http", 401);
        return [];
      },
    });
    expect(await fullSync(OWNER, deps(api))).toEqual({ status: "ok", saved: 1, failed: 1 });
    expect(await store.getBundle(OWNER, "a")).toEqual(old);
    expect((await store.getStatus()).sync).toEqual({ at: NOW.toISOString(), complete: false });
  });

  it("a 401 at step 1 gives error and leaves the store untouched", async () => {
    await seedOwner();
    const old = await oldBundle("a");
    await store.recordSync(OWNER, { at: "2026-06-01T00:00:00.000Z", complete: true });
    const before = await store.getStatus();
    const { api, calls } = fakeApi(() => Promise.reject(apiError("http", 401)));
    expect((await fullSync(OWNER, deps(api))).status).toBe("error");
    expect(calls.participants).toEqual([]);
    expect(await store.getStatus()).toEqual(before);
    expect(await store.getBundle(OWNER, "a")).toEqual(old);
  });
});

describe("fullSync: owner and lock", () => {
  it("no owner gives owner_mismatch and no request", async () => {
    const { api, calls } = fakeApi([trip("a")]);
    expect(await fullSync(OWNER, deps(api))).toEqual({ status: "owner_mismatch" });
    expect(calls).toEqual({ trips: 0, participants: [], itineraries: [] });
  });

  it("a different owner gives owner_mismatch and no request", async () => {
    await seedOwner("user-2");
    const { api, calls } = fakeApi([trip("a")]);
    expect(await fullSync(OWNER, deps(api))).toEqual({ status: "owner_mismatch" });
    expect(calls).toEqual({ trips: 0, participants: [], itineraries: [] });
    expect(await store.listAllBundleIdsUnchecked()).toEqual([]);
  });

  it("a wipe between two trips ends in owner_mismatch with nothing written after it", async () => {
    await seedOwner();
    const gate = deferred<Participant[]>();
    const { api, calls } = fakeApi([trip("a"), trip("b")], { parts: () => gate.promise });
    const p = fullSync(OWNER, deps(api));
    await vi.waitFor(() => expect(calls.participants).toHaveLength(2));
    await store.wipe();
    gate.resolve([]);
    expect(await p).toEqual({ status: "owner_mismatch" });
    expect(await store.listAllBundleIdsUnchecked()).toEqual([]);
    expect((await store.getStatus()).sync).toBeNull();
  });

  it("a setOwner to another user mid-run ends in owner_mismatch, nothing written for the old owner", async () => {
    await seedOwner();
    const gate = deferred<Participant[]>();
    const { api, calls } = fakeApi([trip("a"), trip("b")], { parts: () => gate.promise });
    const p = fullSync(OWNER, deps(api));
    await vi.waitFor(() => expect(calls.participants).toHaveLength(2));
    await store.setOwner(identity("user-2"), NOW);
    gate.resolve([]);
    expect(await p).toEqual({ status: "owner_mismatch" });
    expect(await store.listAllBundleIdsUnchecked()).toEqual([]);
    expect((await store.getStatus()).owner!.identity.id).toBe("user-2");
    expect((await store.getStatus()).sync).toBeNull();
  });

  it("answers busy when the lock is held and makes no request", async () => {
    await seedOwner();
    const { api, calls } = fakeApi([trip("a")]);
    expect(await fullSync(OWNER, deps(api, { withLock: withLockBusy }))).toEqual({ status: "busy" });
    expect(calls).toEqual({ trips: 0, participants: [], itineraries: [] });
  });

  it(`runs at most SYNC_CONCURRENCY (${SYNC_CONCURRENCY}) trips at once`, async () => {
    await seedOwner();
    let inFlight = 0;
    let max = 0;
    const list = Array.from({ length: 12 }, (_, i) => trip(`t${i}`));
    const { api } = fakeApi(list, {
      parts: async () => {
        inFlight++;
        max = Math.max(max, inFlight);
        await new Promise((r) => setTimeout(r, 5));
        inFlight--;
        return [];
      },
    });
    const r = await fullSync(OWNER, deps(api));
    expect(r).toEqual({ status: "ok", saved: 12, failed: 0 });
    expect(max).toBeGreaterThan(1);
    expect(max).toBeLessThanOrEqual(SYNC_CONCURRENCY);
  });

  it("never rejects when the store throws", async () => {
    vi.spyOn(indexedDB, "open").mockImplementation(() => {
      throw new Error("store unavailable");
    });
    const { api } = fakeApi([trip("a")]);
    const r = await fullSync(OWNER, deps(api));
    expect(r.status).toBe("error");
  });

  it("never rejects when the lock itself rejects", async () => {
    const { api } = fakeApi([trip("a")]);
    const r = await fullSync(OWNER, deps(api, { withLock: () => Promise.reject(new Error("lock broke")) }));
    expect(r.status).toBe("error");
  });
});

describe("default SyncApi", () => {
  it("makes only the three reads: trips, participants, itineraries", async () => {
    await seedOwner();
    vi.stubGlobal("navigator", { onLine: true, locks: undefined });
    const urls: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: unknown) => {
        const url = String(input);
        urls.push(url);
        const body = /\/trips$/.test(url) ? [trip("a", { startDate: "2099-01-01", endDate: "2099-01-05" })] : [];
        return new Response(JSON.stringify(body), { status: 200, headers: { "Content-Type": "application/json" } });
      }),
    );
    const r = await fullSync(OWNER);
    expect(r).toEqual({ status: "ok", saved: 1, failed: 0 });
    expect(urls).toHaveLength(3);
    expect(urls.filter((u) => /\/trips$/.test(u))).toHaveLength(1);
    expect(urls.filter((u) => /\/trips\/a\/participants$/.test(u))).toHaveLength(1);
    expect(urls.filter((u) => /\/trips\/a\/itineraries$/.test(u))).toHaveLength(1);
  });

  it("with navigator.locks refusing the lock, answers busy and makes no request", async () => {
    await seedOwner();
    vi.stubGlobal("navigator", {
      onLine: true,
      locks: { request: async (_n: string, _o: unknown, cb: (l: unknown) => Promise<unknown>) => cb(null) },
    });
    const fetchSpy = vi.fn();
    vi.stubGlobal("fetch", fetchSpy);
    expect(await fullSync(OWNER)).toEqual({ status: "busy" });
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("without navigator.locks, a second concurrent sync answers busy", async () => {
    await seedOwner();
    vi.stubGlobal("navigator", { onLine: true, locks: undefined });
    const gate = deferred<Response>();
    const fetchSpy = vi.fn(() => gate.promise);
    vi.stubGlobal("fetch", fetchSpy);
    const first = fullSync(OWNER);
    await vi.waitFor(() => expect(fetchSpy).toHaveBeenCalledTimes(1));
    expect(await fullSync(OWNER)).toEqual({ status: "busy" });
    gate.resolve(new Response("[]", { status: 200, headers: { "Content-Type": "application/json" } }));
    expect(await first).toEqual({ status: "ok", saved: 0, failed: 0 });
  });
});

describe("saveLoadedTrip", () => {
  it("puts a trip in the set, makes no request", async () => {
    await seedOwner();
    const fetchSpy = vi.fn();
    vi.stubGlobal("fetch", fetchSpy);
    const t = trip("a");
    const parts = [buildParticipant({ tripId: "a" })];
    const itins = [buildItinerary({ tripId: "a" })];
    await saveLoadedTrip(OWNER, t, parts, itins, NOW);
    expect(await store.getBundle(OWNER, "a")).toEqual({
      id: "a",
      trip: t,
      participants: parts,
      itineraries: itins,
      syncedAt: NOW.toISOString(),
    });
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("deletes a trip outside the set", async () => {
    await seedOwner();
    await oldBundle("a");
    await saveLoadedTrip(OWNER, trip("a", { startDate: "2026-01-01", endDate: "2026-01-05" }), [], [], NOW);
    expect(await store.getBundle(OWNER, "a")).toBeUndefined();
  });

  it("writes nothing for a wrong owner", async () => {
    await seedOwner("user-2");
    await saveLoadedTrip(OWNER, trip("a"), [], [], NOW);
    expect(await store.listAllBundleIdsUnchecked()).toEqual([]);
    await saveLoadedTrip("nobody", trip("a"), [], [], NOW);
    expect(await store.listAllBundleIdsUnchecked()).toEqual([]);
  });

  it("deletes nothing for a wrong owner", async () => {
    await seedOwner("user-2");
    await store.putBundle("user-2", { id: "a", trip: trip("a"), participants: [], itineraries: [], syncedAt: "x" });
    await saveLoadedTrip(OWNER, trip("a", { endDate: "2026-01-05" }), [], [], NOW);
    expect(await store.getBundle("user-2", "a")).toBeDefined();
  });
});
