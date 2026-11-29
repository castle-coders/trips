import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { buildItinerary, buildMe, buildParticipant, buildTrip } from "./helpers";
import { IDBFactory } from "fake-indexeddb";
import { clearWipePending, isWipePending, setWipePending } from "../src/lib/offline/flags";
import { createOffline } from "../src/lib/offline/index";
import * as store from "../src/lib/offline/store";

const OWNER = "user-1";
const SECRET = "Secret Fake Destination Zzyzx";
const trip = buildTrip({ id: "a", name: SECRET, startDate: "2099-01-01", endDate: "2099-01-05" });
const parts = [buildParticipant({ tripId: "a" })];
const itins = [buildItinerary({ tripId: "a" })];

beforeEach(() => {
  store.closeStore();
});
afterEach(() => {
  store.closeStore();
  vi.restoreAllMocks();
});

async function fillStore() {
  await store.setOwner(store.identityOf(buildMe({ id: OWNER })), new Date());
  await createOffline(true).saveLoadedTrip(OWNER, trip, parts, itins);
  expect(await store.listBundleIds(OWNER)).toEqual(["a"]);
  store.closeStore();
}

describe("createOffline(false), the tab column", () => {
  it("opens no database except in wipe, and answers the inert values", async () => {
    const open = vi.spyOn(indexedDB, "open");
    const fetchSpy = vi.fn();
    vi.stubGlobal("fetch", fetchSpy);
    const o = createOffline(false);
    expect(o.installed).toBe(false);

    expect(await o.listBundles(OWNER)).toEqual([]);
    expect(await o.listBundleIds(OWNER)).toEqual([]);
    expect(await o.getBundle(OWNER, "a")).toBeUndefined();
    expect(await o.saveLoadedTrip(OWNER, trip, parts, itins)).toBeUndefined();
    expect(await o.deleteBundle(OWNER, "a")).toBeUndefined();
    expect(await o.fullSync(OWNER)).toEqual({ status: "skipped" });
    expect(await o.status(OWNER)).toBeNull();
    // No offline_owner_id and no listed store: wipe opens nothing either.
    await expect(o.wipe()).resolves.toBe(true);

    expect(open).not.toHaveBeenCalled();
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("wipe opens the store when offline_owner_id is set, and empties what an installed instance filled", async () => {
    await fillStore();
    expect(localStorage.getItem("offline_owner_id")).toBe(OWNER);
    const open = vi.spyOn(indexedDB, "open");
    await expect(createOffline(false).wipe()).resolves.toBe(true);
    expect(open).toHaveBeenCalled();
    store.closeStore();
    const st = await store.getStatus();
    expect(st).toEqual({ owner: null, sync: null, tripCount: 0 });
    expect(localStorage.getItem("offline_owner_id")).toBeNull();
  });

  it("wipe does not reopen once the mirror is cleared", async () => {
    await fillStore();
    const o = createOffline(false);
    await o.wipe();
    const open = vi.spyOn(indexedDB, "open");
    await o.wipe();
    expect(open).not.toHaveBeenCalled();
  });
});

describe("createOffline(true) with a store that throws", () => {
  it("no method rejects, each answers as the tab column does, and no trip data is logged", async () => {
    vi.spyOn(indexedDB, "open").mockImplementation(() => {
      throw new Error("store unavailable");
    });
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const o = createOffline(true);
    expect(o.installed).toBe(true);

    expect(await o.listBundles(OWNER)).toEqual([]);
    expect(await o.listBundleIds(OWNER)).toEqual([]);
    expect(await o.getBundle(OWNER, "a")).toBeUndefined();
    expect(await o.saveLoadedTrip(OWNER, trip, parts, itins)).toBeUndefined();
    expect(await o.deleteBundle(OWNER, "a")).toBeUndefined();
    expect(await o.status(OWNER)).toBeNull();
    // open() throws but deleteDatabase works, so the store is known empty: true.
    await expect(o.wipe()).resolves.toBe(true);

    expect(warn).toHaveBeenCalled();
    const logged = JSON.stringify(
      warn.mock.calls.map((c) => c.map((a) => (a instanceof Error ? a.message : a))),
    );
    expect(logged).not.toContain(SECRET);
    expect(logged).not.toContain("Testville");
    expect(logged).not.toContain("FAKE-0001");
  });
});

describe("createOffline(true) fullSync with a store that throws", () => {
  // TDD 8.4 as amended: fullSync reports its own failure, so the provider can tell
  // "nothing to do" (a tab) from "the store is not working" (an installed app).
  it("does not reject and answers { status: \"error\" }", async () => {
    vi.spyOn(indexedDB, "open").mockImplementation(() => {
      throw new Error("store unavailable");
    });
    vi.spyOn(console, "warn").mockImplementation(() => {});
    expect(await createOffline(true).fullSync(OWNER)).toEqual({ status: "error", message: "store unavailable" });
  });
});

describe("createOffline(false) wipe, deciding whether there is anything to wipe", () => {
  it("wipes when the mirror is gone but indexedDB.databases() lists the store, without opening it to look", async () => {
    await fillStore();
    localStorage.removeItem("offline_owner_id");
    const databases = vi.spyOn(indexedDB, "databases");
    const open = vi.spyOn(indexedDB, "open");
    const o = createOffline(false);

    // databases() itself must not open the store: opening is the wipe's doing, after it.
    let openedBeforeWipe = -1;
    databases.mockImplementationOnce(async () => {
      const list = await IDBFactory.prototype.databases.call(indexedDB);
      openedBeforeWipe = open.mock.calls.length;
      return list;
    });
    await expect(o.wipe()).resolves.toBe(true);
    expect(databases).toHaveBeenCalled();
    expect(openedBeforeWipe).toBe(0);
    expect(open).toHaveBeenCalled();
    store.closeStore();
    expect(await store.getStatus()).toEqual({ owner: null, sync: null, tripCount: 0 });
    expect(await store.listAllBundleIdsUnchecked()).toEqual([]);
  });

  it("does not call indexedDB.open when there is neither a mirror nor a listed store", async () => {
    const open = vi.spyOn(indexedDB, "open");
    await expect(createOffline(false).wipe()).resolves.toBe(true);
    expect(open).not.toHaveBeenCalled();
  });

  it("does not open the store when databases() lists only other databases", async () => {
    vi.spyOn(indexedDB, "databases").mockResolvedValue([{ name: "something-else", version: 1 }]);
    const open = vi.spyOn(indexedDB, "open");
    await expect(createOffline(false).wipe()).resolves.toBe(true);
    expect(open).not.toHaveBeenCalled();
  });

  describe("a browser without indexedDB.databases()", () => {
    beforeEach(() => {
      Object.defineProperty(indexedDB, "databases", { value: undefined, configurable: true });
    });

    it("still wipes when the mirror is set", async () => {
      await fillStore();
      await expect(createOffline(false).wipe()).resolves.toBe(true);
      store.closeStore();
      expect(await store.getStatus()).toEqual({ owner: null, sync: null, tripCount: 0 });
      expect(localStorage.getItem("offline_owner_id")).toBeNull();
    });

    it("does not open the store when there is no mirror", async () => {
      const open = vi.spyOn(indexedDB, "open");
      await expect(createOffline(false).wipe()).resolves.toBe(true);
      expect(open).not.toHaveBeenCalled();
    });
  });

  it("a databases() that rejects is treated as not listed", async () => {
    vi.spyOn(indexedDB, "databases").mockRejectedValue(new Error("fake databases failure"));
    const open = vi.spyOn(indexedDB, "open");
    await expect(createOffline(false).wipe()).resolves.toBe(true);
    expect(open).not.toHaveBeenCalled();
  });

  it("wipes when offline_wipe_pending is set, even with no mirror", async () => {
    await fillStore();
    localStorage.removeItem("offline_owner_id");
    vi.spyOn(indexedDB, "databases").mockResolvedValue([]);
    setWipePending();
    await expect(createOffline(false).wipe()).resolves.toBe(true);
    expect(isWipePending()).toBe(false);
    store.closeStore();
    expect(await store.listAllBundleIdsUnchecked()).toEqual([]);
  });
});

describe("createOffline(true) while offline_wipe_pending is set", () => {
  it("answers as the tab column and opens nothing", async () => {
    await fillStore();
    setWipePending();
    const open = vi.spyOn(indexedDB, "open");
    const fetchSpy = vi.fn();
    vi.stubGlobal("fetch", fetchSpy);
    const o = createOffline(true);

    expect(await o.listBundles(OWNER)).toEqual([]);
    expect(await o.listBundleIds(OWNER)).toEqual([]);
    expect(await o.getBundle(OWNER, "a")).toBeUndefined();
    expect(await o.status(OWNER)).toBeNull();
    expect(await o.saveLoadedTrip(OWNER, buildTrip({ id: "b" }), parts, itins)).toBeUndefined();
    expect(await o.deleteBundle(OWNER, "a")).toBeUndefined();
    expect(await o.fullSync(OWNER)).toEqual({ status: "skipped" });

    expect(open).not.toHaveBeenCalled();
    expect(fetchSpy).not.toHaveBeenCalled();

    // Writes did nothing: with the flag cleared the store is as fillStore left it.
    clearWipePending();
    expect(await store.listBundleIds(OWNER)).toEqual(["a"]);
  });

  it("answers normally again once the flag is cleared", async () => {
    await fillStore();
    setWipePending();
    const o = createOffline(true);
    expect(await o.listBundleIds(OWNER)).toEqual([]);
    clearWipePending();
    expect(await o.listBundleIds(OWNER)).toEqual(["a"]);
  });
});

describe("createOffline(true) wipe and offline_wipe_pending", () => {
  it("resolves true and leaves the flag unset when the wipe works", async () => {
    await fillStore();
    await expect(createOffline(true).wipe()).resolves.toBe(true);
    expect(isWipePending()).toBe(false);
    expect(await store.getStatus()).toEqual({ owner: null, sync: null, tripCount: 0 });
  });

  it("resolves false and sets the flag when the wipe fails, then true and clears it on success", async () => {
    await fillStore();
    vi.spyOn(IDBObjectStore.prototype, "clear").mockImplementation(() => {
      throw new Error("fake clear failure");
    });
    vi.spyOn(indexedDB, "deleteDatabase").mockImplementation((() => {
      const req: { onblocked?: () => void } = {};
      setTimeout(() => req.onblocked?.(), 0);
      return req;
    }) as never);
    const o = createOffline(true);
    await expect(o.wipe()).resolves.toBe(false);
    expect(isWipePending()).toBe(true);
    // Unreadable while pending.
    expect(await o.listBundleIds(OWNER)).toEqual([]);

    vi.restoreAllMocks();
    await expect(o.wipe()).resolves.toBe(true);
    expect(isWipePending()).toBe(false);
    expect(await store.getStatus()).toEqual({ owner: null, sync: null, tripCount: 0 });
  });

  it("a tab whose wipe fails also sets the flag", async () => {
    await fillStore();
    vi.spyOn(IDBObjectStore.prototype, "clear").mockImplementation(() => {
      throw new Error("fake clear failure");
    });
    vi.spyOn(indexedDB, "deleteDatabase").mockImplementation((() => {
      throw new Error("fake delete failure");
    }) as never);
    await expect(createOffline(false).wipe()).resolves.toBe(false);
    expect(isWipePending()).toBe(true);
  });
});
