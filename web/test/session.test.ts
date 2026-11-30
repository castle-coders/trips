import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { buildMe, buildTrip, apiError, withLock } from "./helpers";
import { fullSync } from "../src/lib/offline/sync";
import type { MeResponse } from "../src/lib/api";
import { reportOutcome } from "../src/lib/offline/connection";
import {
  AUTO_SIGNIN_GAP_MS,
  FOREGROUND_AWAY_MS,
  MAX_AGE_DAYS,
  SIGNOUT_RETRY_MS,
  claimAutoSignIn,
  clearAutoSignIn,
  backedOutOfLogin,
  markLoginAttemptNow,
  endSession,
  startSession,
  type SessionDeps,
} from "../src/lib/offline/session";
import { decideAuth } from "../src/lib/offline/authDecision";
import * as store from "../src/lib/offline/store";
import { clearLoginAttemptMark } from "../src/lib/offline/flags";
import { MemoryStorage } from "./helpers";

const NOW = new Date("2026-06-15T12:00:00.000Z");
const DAY = 86_400_000;
const ago = (ms: number) => new Date(NOW.getTime() - ms).toISOString();

const ME_A = buildMe({ id: "user-a" });
const ME_B = buildMe({ id: "user-b" });

function bundle(id: string): store.TripBundle {
  return { id, trip: buildTrip({ id, endDate: "2026-12-31" }), participants: [], itineraries: [], syncedAt: ago(0) };
}

/** Seeds the store as an installed app of `me` would hold it. */
async function seed(
  me: MeResponse,
  opts: { savedAt?: Date; syncAt?: string; bundles?: string[] } = {},
): Promise<void> {
  await store.setOwner(store.identityOf(me), opts.savedAt ?? NOW);
  for (const id of opts.bundles ?? ["trip-1"]) await store.putBundle(me.id, bundle(id));
  if (opts.syncAt) await store.recordSync(me.id, { at: opts.syncAt, complete: true });
}

async function snapshot() {
  return {
    owner: (await store.getOwner())?.identity.id ?? null,
    ids: (await store.listAllBundleIdsUnchecked()).sort(),
  };
}

function deps(
  installed: boolean,
  getMe: () => Promise<MeResponse>,
): SessionDeps {
  return { installed, getMe, now: () => NOW };
}
const ok = (me = ME_A) => () => Promise.resolve(me);
const fails = (e: unknown) => () => Promise.reject(e);

function spyOpen() {
  return vi.spyOn(globalThis.indexedDB, "open");
}

afterEach(() => {
  vi.restoreAllMocks();
});

beforeEach(() => {
  store.closeStore();
  reportOutcome("answer");
});

describe("startSession, installed", () => {
  it("200 returns live with the response and records the owner", async () => {
    const r = await startSession(deps(true, ok()));
    expect(r).toEqual({ kind: "live", user: ME_A });
    expect((await store.getOwner())?.identity.id).toBe("user-a");
    expect(localStorage.getItem("offline_owner_id")).toBe("user-a");
  });

  it.each([
    ["network", () => apiError("network")],
    ["timeout", () => apiError("timeout")],
    ["503", () => apiError("http", 503)],
    ["500", () => apiError("http", 500)],
  ])("unreachable (%s) returns offline with the saved identity", async (_n, mk) => {
    await seed(ME_A, { syncAt: ago(DAY) });
    const r = await startSession(deps(true, fails(mk())));
    expect(r.kind).toBe("offline");
    expect(r.kind === "offline" && r.user?.id).toBe("user-a");
  });

  it("unreachable with nothing saved returns offline with null", async () => {
    expect(await startSession(deps(true, fails(apiError("network"))))).toEqual({ kind: "offline", user: null });
  });

  it("Access redirect returns signin_needed with the saved identity", async () => {
    await seed(ME_A);
    const r = await startSession(deps(true, fails(apiError("access_redirect"))));
    expect(r.kind).toBe("signin_needed");
    expect(r.kind === "signin_needed" && r.user?.id).toBe("user-a");
  });

  it.each([401, 404])("%i wipes and returns no_access", async (status) => {
    await seed(ME_A);
    const r = await startSession(deps(true, fails(apiError("http", status))));
    expect(r).toEqual({ kind: "no_access" });
    expect(await snapshot()).toEqual({ owner: null, ids: [] });
    expect(localStorage.getItem("offline_owner_id")).toBeNull();
  });

  it("another error returns error with its message", async () => {
    const r = await startSession(deps(true, fails(new Error("boom"))));
    expect(r).toEqual({ kind: "error", message: "boom" });
  });

  it("a non-Error rejection returns error", async () => {
    const r = await startSession(deps(true, () => Promise.reject("x")));
    expect(r.kind).toBe("error");
  });

  it("a different user on 200: nothing of the previous user remains when it resolves (criterion 11)", async () => {
    await seed(ME_A, { bundles: ["trip-1", "trip-2"], syncAt: ago(DAY) });
    const r = await startSession(deps(true, ok(ME_B)));
    expect(r.kind).toBe("live");
    expect(await snapshot()).toEqual({ owner: "user-b", ids: [] });
    expect((await store.getStatus()).sync).toBeNull();
    expect(localStorage.getItem("offline_owner_id")).toBe("user-b");
  });

  it("bundles without an owner are wiped", async () => {
    await store.setOwner(store.identityOf(ME_A), NOW);
    await store.putBundle("user-a", bundle("trip-1"));
    // Remove only the owner record.
    const { openDB } = await import("idb");
    store.closeStore();
    const db = await openDB(store.DB_NAME, store.DB_VERSION);
    await db.delete("meta", "owner");
    db.close();
    expect(await store.getOwner()).toBeNull();
    expect(await store.listAllBundleIdsUnchecked()).toHaveLength(1);
    await startSession(deps(true, ok()));
    expect(await snapshot()).toEqual({ owner: "user-a", ids: [] });
  });

  it("the same user keeps the bundles", async () => {
    await seed(ME_A, { bundles: ["trip-1", "trip-2"], syncAt: ago(DAY) });
    await startSession(deps(true, ok()));
    expect(await snapshot()).toEqual({ owner: "user-a", ids: ["trip-1", "trip-2"] });
  });
});

describe("startSession, maximum age (criterion 16)", () => {
  it("a sync older than 30 days is wiped at start", async () => {
    await seed(ME_A, { syncAt: ago(MAX_AGE_DAYS * DAY + 1) });
    await startSession(deps(true, fails(apiError("network"))));
    expect(await snapshot()).toEqual({ owner: null, ids: [] });
  });

  it("exactly 30 days is not wiped", async () => {
    await seed(ME_A, { syncAt: ago(MAX_AGE_DAYS * DAY) });
    await startSession(deps(true, fails(apiError("network"))));
    expect(await snapshot()).toEqual({ owner: "user-a", ids: ["trip-1"] });
  });

  it("sync.at wins over owner.savedAt", async () => {
    await seed(ME_A, { savedAt: new Date(NOW.getTime() - 60 * DAY), syncAt: ago(DAY) });
    await startSession(deps(true, fails(apiError("network"))));
    expect((await snapshot()).ids).toEqual(["trip-1"]);
    store.closeStore();
  });

  it("a recent owner.savedAt does not save an old sync", async () => {
    await seed(ME_A, { savedAt: NOW, syncAt: ago(40 * DAY) });
    await startSession(deps(true, fails(apiError("network"))));
    expect(await snapshot()).toEqual({ owner: null, ids: [] });
  });

  it("owner.savedAt is used when there is no sync", async () => {
    await seed(ME_A, { savedAt: new Date(NOW.getTime() - 31 * DAY) });
    await startSession(deps(true, fails(apiError("network"))));
    expect(await snapshot()).toEqual({ owner: null, ids: [] });
  });

  it("owner.savedAt within 30 days with no sync is kept", async () => {
    await seed(ME_A, { savedAt: new Date(NOW.getTime() - 29 * DAY) });
    await startSession(deps(true, fails(apiError("network"))));
    expect((await snapshot()).owner).toBe("user-a");
  });

  it("after such a wipe an unreachable getMe returns user null", async () => {
    await seed(ME_A, { syncAt: ago(31 * DAY) });
    expect(await startSession(deps(true, fails(apiError("network"))))).toEqual({ kind: "offline", user: null });
  });

  it("after such a wipe an Access redirect returns user null", async () => {
    await seed(ME_A, { syncAt: ago(31 * DAY) });
    expect(await startSession(deps(true, fails(apiError("access_redirect"))))).toEqual({
      kind: "signin_needed",
      user: null,
    });
  });
});

describe("startSession, tab", () => {
  it("200 returns live and never opens the store without a mirror (criterion 17)", async () => {
    const open = spyOpen();
    expect(await startSession(deps(false, ok()))).toEqual({ kind: "live", user: ME_A });
    expect(open).not.toHaveBeenCalled();
  });

  it.each([
    ["network", () => apiError("network")],
    ["timeout", () => apiError("timeout")],
    ["503", () => apiError("http", 503)],
  ])("unreachable (%s) returns null and never opens the store", async (_n, mk) => {
    const open = spyOpen();
    expect(await startSession(deps(false, fails(mk())))).toEqual({ kind: "offline", user: null });
    expect(open).not.toHaveBeenCalled();
  });

  it("Access redirect returns null and never opens the store", async () => {
    const open = spyOpen();
    expect(await startSession(deps(false, fails(apiError("access_redirect"))))).toEqual({
      kind: "signin_needed",
      user: null,
    });
    expect(open).not.toHaveBeenCalled();
  });

  it.each([401, 404])("%i returns no_access without opening the store", async (status) => {
    const open = spyOpen();
    expect(await startSession(deps(false, fails(apiError("http", status))))).toEqual({ kind: "no_access" });
    expect(open).not.toHaveBeenCalled();
  });

  it.each([401, 404])("%i with a mirror wipes the store", async (status) => {
    await seed(ME_A, { syncAt: ago(DAY) });
    expect(await startSession(deps(false, fails(apiError("http", status))))).toEqual({ kind: "no_access" });
    expect(await snapshot()).toEqual({ owner: null, ids: [] });
    expect(localStorage.getItem("offline_owner_id")).toBeNull();
  });

  it("another error returns error without opening the store", async () => {
    const open = spyOpen();
    expect((await startSession(deps(false, fails(new Error("boom"))))).kind).toBe("error");
    expect(open).not.toHaveBeenCalled();
  });

  it("a matching mirror leaves the store untouched", async () => {
    await seed(ME_A, { syncAt: ago(DAY) });
    await startSession(deps(false, ok(ME_A)));
    expect(await snapshot()).toEqual({ owner: "user-a", ids: ["trip-1"] });
  });

  it("a different mirror wipes the store (criterion 19)", async () => {
    await seed(ME_A, { syncAt: ago(DAY) });
    const r = await startSession(deps(false, ok(ME_B)));
    expect(r.kind).toBe("live");
    expect(await snapshot()).toEqual({ owner: null, ids: [] });
    expect(localStorage.getItem("offline_owner_id")).toBeNull();
  });

  it("a tab never writes an owner", async () => {
    await startSession(deps(false, ok()));
    expect(localStorage.getItem("offline_owner_id")).toBeNull();
    expect(await store.getOwner()).toBeNull();
  });

  it("a tab does not apply the maximum age", async () => {
    await seed(ME_A, { syncAt: ago(60 * DAY) });
    await startSession(deps(false, fails(apiError("network"))));
    expect((await snapshot()).ids).toEqual(["trip-1"]);
  });
});

describe.each([true, false])("pending sign-out, installed=%s", (installed) => {
  const FLAG = "offline_signout_pending";
  beforeEach(() => {
    localStorage.setItem(FLAG, "1");
  });

  it("unreachable returns signed_out and keeps the flag", async () => {
    const r = await startSession(deps(installed, fails(apiError("network"))));
    expect(r).toEqual({ kind: "signed_out" });
    expect(localStorage.getItem(FLAG)).toBe("1");
  });

  it.each([
    ["200", () => ok()],
    ["401", () => fails(apiError("http", 401))],
    ["404", () => fails(apiError("http", 404))],
  ])("an answer (%s) returns logout_redirect and records the time in the flag", async (_n, mk) => {
    expect(await startSession(deps(installed, mk()))).toEqual({ kind: "logout_redirect" });
    expect(localStorage.getItem(FLAG)).toBe(NOW.toISOString());
  });

  it("a second start moments later finds the session alive and returns signed_out, keeping the flag", async () => {
    expect(await startSession(deps(installed, ok()))).toEqual({ kind: "logout_redirect" });
    expect(await startSession(deps(installed, ok()))).toEqual({ kind: "signed_out" });
    expect(localStorage.getItem(FLAG)).toBe(NOW.toISOString());
  });

  it("the failed-navigation sequence ends only on an Access redirect, and is never live", async () => {
    let t = NOW.getTime();
    const at = (): SessionDeps["now"] => () => new Date(t);
    const run = (getMe: () => Promise<MeResponse>) => startSession({ installed, getMe, now: at() });
    const owned = async () => (await snapshot()).owner;
    await seed(ME_A, { syncAt: ago(DAY) });
    // Sign out while offline: flag "1", store emptied.
    reportOutcome("unreachable");
    expect(await endSession(deps(installed, ok()))).toBe("signed_out");
    expect(localStorage.getItem(FLAG)).toBe("1");

    expect(await run(ok())).toEqual({ kind: "logout_redirect" });
    expect(localStorage.getItem(FLAG)).toBe(new Date(t).toISOString());
    expect(await owned()).toBeNull();

    t += 5_000;
    expect(await run(ok())).toEqual({ kind: "signed_out" });
    expect(localStorage.getItem(FLAG)).toBe(new Date(t - 5_000).toISOString());
    expect(await owned()).toBeNull();

    t += 2 * 60_000;
    expect(await run(ok())).toEqual({ kind: "logout_redirect" });
    expect(localStorage.getItem(FLAG)).toBe(new Date(t).toISOString());
    expect(await owned()).toBeNull();

    t += 5_000;
    expect(await run(fails(apiError("access_redirect")))).toEqual({ kind: "signed_out" });
    expect(localStorage.getItem(FLAG)).toBeNull();
    expect(await owned()).toBeNull();
  });

  it("unreachable keeps a recorded attempt as it is", async () => {
    localStorage.setItem(FLAG, ago(1000));
    expect(await startSession(deps(installed, fails(apiError("network"))))).toEqual({ kind: "signed_out" });
    expect(localStorage.getItem(FLAG)).toBe(ago(1000));
  });

  describe("the 60 second boundary", () => {
    it("exports 60 seconds", () => {
      expect(SIGNOUT_RETRY_MS).toBe(60_000);
    });

    it.each([
      ["59 seconds old", ago(SIGNOUT_RETRY_MS - 1000), "signed_out"],
      ["59.999 seconds old", ago(SIGNOUT_RETRY_MS - 1), "signed_out"],
      ["exactly 60 seconds old", ago(SIGNOUT_RETRY_MS), "logout_redirect"],
      ["a day old", ago(DAY), "logout_redirect"],
      ["unparseable", "not a date", "logout_redirect"],
      ["in the future", new Date(NOW.getTime() + 5000).toISOString(), "logout_redirect"],
      ["recorded now", NOW.toISOString(), "signed_out"],
    ])("an attempt %s gives %s", async (_n, recorded, kind) => {
      localStorage.setItem(FLAG, recorded);
      expect(await startSession(deps(installed, ok()))).toEqual({ kind });
      expect(localStorage.getItem(FLAG)).toBe(kind === "signed_out" ? recorded : NOW.toISOString());
    });
  });

  it("an epoch change while getMe is in flight returns signed_out and does not record an attempt", async () => {
    const p = pendingGetMe();
    const started = startSession(deps(installed, p.getMe));
    await p.called;
    await endSession(deps(installed, ok()));
    p.resolve(ME_A);
    expect(await started).toEqual({ kind: "signed_out" });
    expect(localStorage.getItem(FLAG)).toBe("1");
  });

  it("a 5xx counts as unreachable: signed_out and the flag stays 1", async () => {
    expect(await startSession(deps(installed, fails(apiError("http", 500))))).toEqual({ kind: "signed_out" });
    expect(localStorage.getItem(FLAG)).toBe("1");
  });

  it("an Access redirect clears the flag and returns signed_out (a recorded sign-out is not an expiry)", async () => {
    expect(await startSession(deps(installed, fails(apiError("access_redirect"))))).toEqual({ kind: "signed_out" });
    expect(localStorage.getItem(FLAG)).toBeNull();
  });

  it.each([
    ["unreachable", () => fails(apiError("network"))],
    ["success", () => ok()],
    ["redirect", () => fails(apiError("access_redirect"))],
  ])("nothing is left in the store (%s)", async (_n, mk) => {
    await seed(ME_A, { syncAt: ago(DAY) });
    await startSession(deps(installed, mk()));
    expect(await snapshot()).toEqual({ owner: null, ids: [] });
  });
});

function breakIdb() {
  vi.spyOn(globalThis.indexedDB, "open").mockImplementation(() => {
    throw new Error("blocked");
  });
  vi.spyOn(globalThis.indexedDB, "deleteDatabase").mockImplementation(() => {
    throw new Error("blocked");
  });
}

function deferred<T>() {
  let resolve!: (v: T) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

/** A getMe the test resolves by hand; `called` settles when the session has asked. */
function pendingGetMe() {
  const d = deferred<MeResponse>();
  const c = deferred<void>();
  return {
    getMe: () => {
      c.resolve();
      return d.promise;
    },
    called: c.promise,
    ...d,
  };
}

describe("pending sign-out, the wipe fails", () => {
  it("clears the flag on an Access redirect even so, and leaves the wipe pending", async () => {
    await seed(ME_A);
    breakIdb();
    store.closeStore();
    localStorage.setItem("offline_signout_pending", "1");
    expect(await startSession(deps(true, fails(apiError("access_redirect"))))).toEqual({ kind: "signed_out" });
    expect(localStorage.getItem("offline_signout_pending")).toBeNull();
    expect(localStorage.getItem("offline_wipe_pending")).toBe("1");
  });

  it("keeps the flag when the session is alive or unreachable", async () => {
    await seed(ME_A);
    vi.spyOn(store, "wipe").mockResolvedValue(false);
    localStorage.setItem("offline_signout_pending", "1");
    expect(await startSession(deps(true, fails(apiError("network"))))).toEqual({ kind: "signed_out" });
    expect(localStorage.getItem("offline_signout_pending")).toBe("1");
    expect(await startSession(deps(true, ok()))).toEqual({ kind: "logout_redirect" });
    expect(localStorage.getItem("offline_signout_pending")).toBe(NOW.toISOString());
  });

  it("a device whose wipe always fails can sign in again: redirect, then 200 is live", async () => {
    await seed(ME_A, { syncAt: ago(DAY) });
    vi.spyOn(store, "wipe").mockResolvedValue(false);
    const setOwner = vi.spyOn(store, "setOwner");
    expect(await endSession(deps(true, ok()))).toBe("logout_redirect");
    expect(localStorage.getItem("offline_signout_pending")).toBe("1");
    expect(localStorage.getItem("offline_wipe_pending")).toBe("1");

    expect(await startSession(deps(true, fails(apiError("access_redirect"))))).toEqual({ kind: "signed_out" });
    expect(localStorage.getItem("offline_signout_pending")).toBeNull();

    expect(await startSession(deps(true, ok()))).toEqual({ kind: "live", user: ME_A });
    expect(setOwner).not.toHaveBeenCalled();
    // The provider clears the recorded sign-out when decideAuth sees a live start.
    clearAutoSignIn();
    // Nothing of the saved identity is returned while the wipe is pending.
    expect(await startSession(deps(true, fails(apiError("network"))))).toEqual({ kind: "offline", user: null });
    expect(await startSession(deps(true, fails(apiError("access_redirect"))))).toEqual({
      kind: "signin_needed",
      user: null,
    });
  });
});

describe("wipe pending with a readable store", () => {
  const WIPE = "offline_wipe_pending";
  beforeEach(async () => {
    await seed(ME_A, { syncAt: ago(DAY) });
    localStorage.setItem(WIPE, "1");
  });

  describe("the wipe still fails", () => {
    beforeEach(() => {
      vi.spyOn(store, "wipe").mockResolvedValue(false);
    });

    it("unreachable returns no saved identity", async () => {
      expect(await startSession(deps(true, fails(apiError("network"))))).toEqual({ kind: "offline", user: null });
    });

    it("an Access redirect returns no saved identity", async () => {
      expect(await startSession(deps(true, fails(apiError("access_redirect"))))).toEqual({
        kind: "signin_needed",
        user: null,
      });
    });

    it("a 200 is live and the owner is not adopted (setOwner is not called)", async () => {
      const setOwner = vi.spyOn(store, "setOwner");
      expect(await startSession(deps(true, ok(ME_A)))).toEqual({ kind: "live", user: ME_A });
      expect(setOwner).not.toHaveBeenCalled();
      expect(localStorage.getItem(WIPE)).toBe("1");
    });
  });

  describe("the wipe now succeeds", () => {
    it("is retried first: the store is emptied, the flag cleared, and no identity is returned", async () => {
      expect(await startSession(deps(true, fails(apiError("network"))))).toEqual({ kind: "offline", user: null });
      expect(await snapshot()).toEqual({ owner: null, ids: [] });
      expect(localStorage.getItem(WIPE)).toBeNull();
    });

    it("a 200 is live and the owner is adopted again", async () => {
      expect(await startSession(deps(true, ok(ME_B)))).toEqual({ kind: "live", user: ME_B });
      expect(await snapshot()).toEqual({ owner: "user-b", ids: [] });
      expect(localStorage.getItem(WIPE)).toBeNull();
    });
  });
});

describe("endSession", () => {
  it("empties the store before getMe is called", async () => {
    await seed(ME_A, { syncAt: ago(DAY) });
    let seen: { owner: string | null; ids: string[] } | null = null;
    const getMe = async () => {
      seen = await snapshot();
      return ME_A;
    };
    expect(await endSession(deps(true, getMe))).toBe("logout_redirect");
    expect(seen).toEqual({ owner: null, ids: [] });
  });

  it("state offline wipes the store, sets the flag, returns signed_out and does not call getMe (criterion 10)", async () => {
    await seed(ME_A, { syncAt: ago(DAY), bundles: ["trip-1", "trip-2"] });
    reportOutcome("unreachable");
    const getMe = vi.fn(ok());
    expect(await endSession(deps(true, getMe))).toBe("signed_out");
    expect(getMe).not.toHaveBeenCalled();
    expect(localStorage.getItem("offline_signout_pending")).toBe("1");
    expect(await snapshot()).toEqual({ owner: null, ids: [] });
    expect(localStorage.getItem("offline_owner_id")).toBeNull();
  });

  it("unreachable getMe sets the flag and returns signed_out", async () => {
    expect(await endSession(deps(true, fails(apiError("timeout"))))).toBe("signed_out");
    expect(localStorage.getItem("offline_signout_pending")).toBe("1");
  });

  it.each([
    ["200", ok()],
    ["401", fails(apiError("http", 401))],
    ["access_redirect", fails(apiError("access_redirect"))],
    ["other error", fails(new Error("boom"))],
  ])("an answer (%s) returns logout_redirect and the flag stays set", async (_n, getMe) => {
    expect(await endSession(deps(true, getMe))).toBe("logout_redirect");
    expect(localStorage.getItem("offline_signout_pending")).toBe("1");
  });

  it("writes signed_out to the auto sign-in flag", async () => {
    await endSession(deps(true, ok()));
    expect(localStorage.getItem("offline_auto_signin_at")).toBe("signed_out");
  });

  it("a tab with no mirror does not open the store", async () => {
    const open = spyOpen();
    expect(await endSession(deps(false, ok()))).toBe("logout_redirect");
    expect(open).not.toHaveBeenCalled();
  });

  it("a tab with a mirror wipes the store", async () => {
    await seed(ME_A);
    await endSession(deps(false, ok()));
    expect(await snapshot()).toEqual({ owner: null, ids: [] });
  });
});

describe("a sign-out while a session check is in flight", () => {
  it("(a) getMe answers 200 afterwards: signed_out, no owner, no bundles, no mirror", async () => {
    await seed(ME_A, { syncAt: ago(DAY) });
    const p = pendingGetMe();
    const started = startSession(deps(true, p.getMe));
    await p.called;
    await endSession(deps(true, ok()));
    p.resolve(ME_A);
    expect(await started).toEqual({ kind: "signed_out" });
    expect(await snapshot()).toEqual({ owner: null, ids: [] });
    expect(localStorage.getItem("offline_owner_id")).toBeNull();
  });

  it("(a) with another user's getMe answer nothing is adopted either", async () => {
    const p = pendingGetMe();
    const started = startSession(deps(true, p.getMe));
    await p.called;
    await endSession(deps(true, ok()));
    p.resolve(ME_B);
    expect(await started).toEqual({ kind: "signed_out" });
    expect(await snapshot()).toEqual({ owner: null, ids: [] });
  });

  it("(b) a fullSync for that user afterwards stores nothing (owner_mismatch)", async () => {
    await seed(ME_A, { syncAt: ago(DAY) });
    const p = pendingGetMe();
    const started = startSession(deps(true, p.getMe));
    await p.called;
    await endSession(deps(true, ok()));
    p.resolve(ME_A);
    await started;
    const api = {
      listTrips: async () => [buildTrip({ id: "trip-9" })],
      listParticipants: async () => [],
      listItineraries: async () => [],
    };
    const r = await fullSync("user-a", { api, now: () => NOW, withLock });
    expect(r).toEqual({ status: "owner_mismatch" });
    expect(await snapshot()).toEqual({ owner: null, ids: [] });
  });

  it("(c) offline sign-out with a probe in flight that then succeeds: signed_out, empty, flag set", async () => {
    await seed(ME_A, { syncAt: ago(DAY) });
    const p = pendingGetMe();
    const probe = startSession(deps(true, p.getMe));
    await p.called;
    reportOutcome("unreachable");
    expect(await endSession(deps(true, ok()))).toBe("signed_out");
    p.resolve(ME_A);
    expect(await probe).toEqual({ kind: "signed_out" });
    expect(await snapshot()).toEqual({ owner: null, ids: [] });
    expect(localStorage.getItem("offline_signout_pending")).toBe("1");
  });

  it.each([
    ["unreachable", () => apiError("network")],
    ["Access redirect", () => apiError("access_redirect")],
  ])("a getMe that rejects (%s) after the sign-out returns no saved identity", async (_n, mk) => {
    await seed(ME_A, { syncAt: ago(DAY) });
    const p = pendingGetMe();
    const started = startSession(deps(true, p.getMe));
    await p.called;
    await endSession(deps(true, ok()));
    p.reject(mk());
    expect(await started).toEqual({ kind: "signed_out" });
  });

  it("a tab: the same race leaves nothing", async () => {
    await seed(ME_A);
    const p = pendingGetMe();
    const started = startSession(deps(false, p.getMe));
    await p.called;
    await endSession(deps(false, ok()));
    p.resolve(ME_B);
    expect(await started).toEqual({ kind: "signed_out" });
    expect(localStorage.getItem("offline_owner_id")).toBeNull();
  });
});

describe("the stale checks after getMe", () => {
  const FLAG = "offline_signout_pending";

  it("(1) the flag set by another window while getMe is in flight: signed_out, no owner", async () => {
    await seed(ME_A, { syncAt: ago(DAY) });
    const setOwner = vi.spyOn(store, "setOwner");
    const started = startSession(
      deps(true, async () => {
        localStorage.setItem(FLAG, "1");
        return ME_A;
      }),
    );
    expect(await started).toEqual({ kind: "signed_out" });
    expect(setOwner).not.toHaveBeenCalled();
    expect(await snapshot()).toEqual({ owner: null, ids: [] });
  });

  it("(2) the epoch alone: endSession with blocked storage stores no flag, yet signed_out", async () => {
    await seed(ME_A, { syncAt: ago(DAY) });
    const p = pendingGetMe();
    const started = startSession(deps(true, p.getMe));
    await p.called;
    const block = vi.spyOn(localStorage, "setItem").mockImplementation(() => {
      throw new Error("blocked");
    });
    await endSession(deps(true, ok()));
    block.mockRestore();
    expect(localStorage.getItem(FLAG)).toBeNull();
    expect(localStorage.getItem("offline_auto_signin_at")).toBeNull();
    p.resolve(ME_A);
    expect(await started).toEqual({ kind: "signed_out" });
    expect(await snapshot()).toEqual({ owner: null, ids: [] });
  });

  it("(3) offline_auto_signin_at becoming signed_out during getMe, with no pending flag", async () => {
    await seed(ME_A, { syncAt: ago(DAY) });
    const setOwner = vi.spyOn(store, "setOwner");
    const started = startSession(
      deps(true, async () => {
        localStorage.setItem("offline_auto_signin_at", "signed_out");
        return ME_A;
      }),
    );
    expect(await started).toEqual({ kind: "signed_out" });
    expect(localStorage.getItem(FLAG)).toBeNull();
    expect(setOwner).not.toHaveBeenCalled();
    expect(await snapshot()).toEqual({ owner: null, ids: [] });
  });

  it("(3) a start that began already signed out is not stale for that reason", async () => {
    localStorage.setItem("offline_auto_signin_at", "signed_out");
    expect(await startSession(deps(true, ok()))).toEqual({ kind: "live", user: ME_A });
    expect((await store.getOwner())?.identity.id).toBe("user-a");
  });

  it.each(["before", "after"])("(4) a sign-out that lands %s the real setOwner: signed_out, empty store", async (when) => {
    const real = store.setOwner;
    vi.spyOn(store, "setOwner").mockImplementation(async (identity, now) => {
      if (when === "before") await endSession(deps(true, ok()));
      await real(identity, now);
      if (when === "after") await endSession(deps(true, ok()));
    });
    expect(await startSession(deps(true, ok()))).toEqual({ kind: "signed_out" });
    expect(await snapshot()).toEqual({ owner: null, ids: [] });
    expect(localStorage.getItem("offline_owner_id")).toBeNull();
  });

  it("(5) a tab: a sign-out that lands during the wipe of a user switch gives signed_out", async () => {
    await seed(ME_A, { syncAt: ago(DAY) });
    const real = store.wipe;
    let first = true;
    vi.spyOn(store, "wipe").mockImplementation(async () => {
      if (first) {
        first = false;
        await endSession(deps(false, ok()));
        return true;
      }
      return real();
    });
    expect(await startSession(deps(false, ok(ME_B)))).toEqual({ kind: "signed_out" });
    expect(await snapshot()).toEqual({ owner: null, ids: [] });
    expect(localStorage.getItem("offline_owner_id")).toBeNull();
  });
});

describe("a tab on a 200 with no mirror", () => {
  it("wipes when indexedDB.databases() lists the store", async () => {
    await seed(ME_A, { syncAt: ago(DAY) });
    localStorage.removeItem("offline_owner_id");
    store.closeStore();
    expect((await indexedDB.databases()).map((d) => d.name)).toContain(store.DB_NAME);
    expect(await startSession(deps(false, ok(ME_B)))).toEqual({ kind: "live", user: ME_B });
    expect(await snapshot()).toEqual({ owner: null, ids: [] });
  });

  it("opens nothing when the store is not listed", async () => {
    const open = spyOpen();
    expect((await indexedDB.databases()).length).toBe(0);
    expect(await startSession(deps(false, ok()))).toEqual({ kind: "live", user: ME_A });
    expect(open).not.toHaveBeenCalled();
  });

  it("the wipe is awaited before startSession resolves", async () => {
    await seed(ME_A, { syncAt: ago(DAY) });
    const real = store.wipe;
    let wiped = false;
    vi.spyOn(store, "wipe").mockImplementation(async () => {
      await new Promise((r) => setTimeout(r, 20));
      const ok = await real();
      wiped = true;
      return ok;
    });
    const r = await startSession(deps(false, ok(ME_B)));
    expect(r.kind).toBe("live");
    expect(wiped).toBe(true);
  });
});

describe("user switch (criterion 11)", () => {
  it("the wipe is awaited: nothing of the previous user is in the store when setOwner runs and at resolution", async () => {
    await seed(ME_A, { bundles: ["trip-1", "trip-2"], syncAt: ago(DAY) });
    const calls: string[] = [];
    const realWipe = store.wipe;
    const realSet = store.setOwner;
    vi.spyOn(store, "wipe").mockImplementation(async () => {
      calls.push("wipe-start");
      const r = await realWipe();
      calls.push("wipe-end");
      return r;
    });
    let atSetOwner: { owner: string | null; ids: string[] } | null = null;
    vi.spyOn(store, "setOwner").mockImplementation(async (identity, now) => {
      calls.push("setOwner");
      atSetOwner = await snapshot();
      return realSet(identity, now);
    });
    const r = await startSession(deps(true, ok(ME_B)));
    expect(r.kind).toBe("live");
    expect(calls).toEqual(["wipe-start", "wipe-end", "setOwner"]);
    expect(atSetOwner).toEqual({ owner: null, ids: [] });
    const now = await snapshot();
    expect(now.owner).toBe("user-b");
    expect(now.ids).toEqual([]);
  });
});

describe("failed wipe", () => {
  it("user switch on 200: live for the new user, no setOwner, wipe pending; later unreachable gives null; recovery clears", async () => {
    await seed(ME_A, { syncAt: ago(DAY) });
    const setOwner = vi.spyOn(store, "setOwner");
    const open = vi.spyOn(globalThis.indexedDB, "open");
    const del = vi.spyOn(globalThis.indexedDB, "deleteDatabase");
    open.mockImplementation(() => {
      throw new Error("blocked");
    });
    del.mockImplementation(() => {
      throw new Error("blocked");
    });
    store.closeStore();
    const r = await startSession(deps(true, ok(ME_B)));
    expect(r).toEqual({ kind: "live", user: ME_B });
    expect(setOwner).not.toHaveBeenCalled();
    expect(localStorage.getItem("offline_wipe_pending")).toBe("1");

    expect(await startSession(deps(true, fails(apiError("network"))))).toEqual({ kind: "offline", user: null });

    open.mockRestore();
    del.mockRestore();
    store.closeStore();
    const r2 = await startSession(deps(true, ok(ME_B)));
    expect(r2.kind).toBe("live");
    expect(localStorage.getItem("offline_wipe_pending")).toBeNull();
    expect(await snapshot()).toEqual({ owner: "user-b", ids: [] });
  });
});

describe("stored identity (criterion 7)", () => {
  it("has exactly id, name, email, role, avatarUrl", async () => {
    const me = buildMe({ id: "user-a", emails: [{ email: "extra@example.invalid" }] } as Partial<MeResponse>);
    await startSession(deps(true, ok(me)));
    const owner = await store.getOwner();
    expect(Object.keys(owner!.identity).sort()).toEqual(["avatarUrl", "email", "id", "name", "role"]);
    expect(JSON.stringify(owner)).not.toContain("extra@example.invalid");
  });
});

describe("step 2 trims ended trips", () => {
  const dayStr = (daysAgo: number) => {
    const d = new Date(NOW.getTime() - daysAgo * DAY);
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
  };
  // The trim runs once per page load (module state): each test loads a fresh graph.
  async function fresh() {
    vi.resetModules();
    const session = await import("../src/lib/offline/session");
    const st = await import("../src/lib/offline/store");
    const putEnded = (id: string, daysAgo: number) =>
      st.putBundle("user-a", { ...bundle(id), trip: buildTrip({ id, endDate: dayStr(daysAgo) }) });
    // ApiError must come from the same module graph as the session code (instanceof).
    const h = await import("./helpers");
    const offlineErr = () => Promise.reject(h.apiError("network"));
    return { session, st, putEnded, offlineErr };
  }
  const idsOf = async (st: typeof store) => (await st.listAllBundleIdsUnchecked()).sort();

  it("drops a trip that ended 4 days ago and keeps one that ended yesterday, with no request", async () => {
    const { session, st, putEnded, offlineErr } = await fresh();
    await st.setOwner(st.identityOf(ME_A), NOW);
    await putEnded("old", 4);
    await putEnded("recent", 1);
    await st.recordSync("user-a", { at: ago(DAY), complete: true });
    const getMe = vi.fn(offlineErr);
    const r = await session.startSession(deps(true, getMe));
    expect(r.kind).toBe("offline");
    expect(await idsOf(st)).toEqual(["recent"]);
    expect(getMe).toHaveBeenCalledTimes(1);
  });

  it("runs once per page load: a second start keeps an ended trip saved in between", async () => {
    const { session, st, putEnded, offlineErr } = await fresh();
    await st.setOwner(st.identityOf(ME_A), NOW);
    await st.recordSync("user-a", { at: ago(DAY), complete: true });
    await putEnded("old-1", 4);
    await session.startSession(deps(true, offlineErr));
    expect(await idsOf(st)).toEqual([]);
    await putEnded("old-2", 4);
    await session.startSession(deps(true, offlineErr));
    expect(await idsOf(st)).toEqual(["old-2"]);
  });

  it("the maximum-age wipe still runs on the second call", async () => {
    const { session, st, putEnded, offlineErr } = await fresh();
    await st.setOwner(st.identityOf(ME_A), NOW);
    await putEnded("recent", 1);
    await st.recordSync("user-a", { at: ago(DAY), complete: true });
    await session.startSession(deps(true, offlineErr));
    expect(await idsOf(st)).toEqual(["recent"]);
    await st.recordSync("user-a", { at: ago(MAX_AGE_DAYS * DAY + 1), complete: true });
    await session.startSession(deps(true, offlineErr));
    expect(await idsOf(st)).toEqual([]);
    expect(await st.getOwner()).toBeNull();
  });
});

describe("store failures", () => {
  beforeEach(() => {
    vi.spyOn(globalThis.indexedDB, "open").mockImplementation(() => {
      throw new Error("blocked");
    });
  });

  it("200 resolves live", async () => {
    expect(await startSession(deps(true, ok()))).toEqual({ kind: "live", user: ME_A });
  });

  it("unreachable returns user null for an installed app", async () => {
    expect(await startSession(deps(true, fails(apiError("network"))))).toEqual({ kind: "offline", user: null });
  });

  it("Access redirect returns user null for an installed app", async () => {
    expect(await startSession(deps(true, fails(apiError("access_redirect"))))).toEqual({
      kind: "signin_needed",
      user: null,
    });
  });

  it("401 resolves no_access", async () => {
    expect(await startSession(deps(true, fails(apiError("http", 401))))).toEqual({ kind: "no_access" });
  });

  it("pending sign-out resolves", async () => {
    localStorage.setItem("offline_signout_pending", "1");
    expect(await startSession(deps(true, fails(apiError("network"))))).toEqual({ kind: "signed_out" });
  });

  it("endSession resolves", async () => {
    expect(await endSession(deps(true, ok()))).toBe("logout_redirect");
  });
});

describe("claimAutoSignIn", () => {
  const KEY = "offline_auto_signin_at";
  const at = (ms: number) => new Date(NOW.getTime() + ms);

  it("pins the documented constants to literal values", () => {
    expect(AUTO_SIGNIN_GAP_MS).toBe(300_000);
    expect(FOREGROUND_AWAY_MS).toBe(900_000);
    expect(MAX_AGE_DAYS).toBe(30);
    expect(SIGNOUT_RETRY_MS).toBe(60_000);
  });

  it("is true the first time and false within 5 minutes", () => {
    expect(claimAutoSignIn(NOW)).toBe(true);
    expect(localStorage.getItem(KEY)).toBe(NOW.toISOString());
    expect(claimAutoSignIn(at(AUTO_SIGNIN_GAP_MS - 1))).toBe(false);
  });

  it("is true at or after 5 minutes", () => {
    claimAutoSignIn(NOW);
    expect(claimAutoSignIn(at(AUTO_SIGNIN_GAP_MS))).toBe(true);
    expect(claimAutoSignIn(at(AUTO_SIGNIN_GAP_MS + 1000))).toBe(false);
    expect(claimAutoSignIn(at(2 * AUTO_SIGNIN_GAP_MS + 1000))).toBe(true);
  });

  it("is false and records nothing when navigator.onLine is false", () => {
    vi.stubGlobal("navigator", { onLine: false });
    expect(claimAutoSignIn(NOW)).toBe(false);
    expect(localStorage.getItem(KEY)).toBeNull();
  });

  it("a recorded time in the future does not block", () => {
    localStorage.setItem(KEY, at(DAY).toISOString());
    expect(claimAutoSignIn(NOW)).toBe(true);
  });

  it("a garbage value does not block", () => {
    localStorage.setItem(KEY, "not a date");
    expect(claimAutoSignIn(NOW)).toBe(true);
  });

  it("is false when localStorage.setItem throws", () => {
    const blocked = {
      getItem: () => null,
      setItem: () => {
        throw new Error("quota");
      },
      removeItem: () => {},
    };
    vi.stubGlobal("localStorage", blocked);
    expect(claimAutoSignIn(NOW)).toBe(false);
  });

  it("clearAutoSignIn resets it and removes the legacy key", () => {
    claimAutoSignIn(NOW);
    localStorage.setItem("auto_signin_at", NOW.toISOString());
    clearAutoSignIn();
    expect(localStorage.getItem(KEY)).toBeNull();
    expect(localStorage.getItem("auto_signin_at")).toBeNull();
    expect(claimAutoSignIn(at(1000))).toBe(true);
  });

  it("is false after endSession, even after 5 minutes, until clearAutoSignIn", async () => {
    await endSession(deps(true, ok()));
    expect(claimAutoSignIn(NOW)).toBe(false);
    expect(claimAutoSignIn(at(AUTO_SIGNIN_GAP_MS + 1000))).toBe(false);
    clearAutoSignIn();
    expect(claimAutoSignIn(at(AUTO_SIGNIN_GAP_MS + 2000))).toBe(true);
  });
});

describe("signed out elsewhere (TDD 11.7)", () => {
  const FLAG = "offline_auto_signin_at";
  const unreachable = () => fails(apiError("network"));
  const redirect = () => fails(apiError("access_redirect"));
  const onScreen = { id: "user-a" };
  const decide = (result: Awaited<ReturnType<typeof startSession>>, currentUser: { id: string } | null = onScreen) =>
    decideAuth({ result, autoSignIn: false, start: false, pathname: "/", backedOutOfLogin: false, currentUser, dev: false, installed: true, claim: () => false });

  /** Reproduces what endSession({installed:false}) leaves behind in another window. */
  async function signOutElsewhere() {
    store.closeStore();
    await endSession(deps(false, ok()));
    // Back from the logout: the pending flag is cleared, the recorded sign-out stays.
    localStorage.removeItem("offline_signout_pending");
    expect(localStorage.getItem(FLAG)).toBe("signed_out");
  }

  it("the installed window's next start with a redirect or an unreachable getMe returns signed_out, and the page unmounts", async () => {
    await seed(ME_A, { syncAt: ago(DAY) });
    await signOutElsewhere();
    expect((await snapshot()).owner).toBeNull();

    const viaRedirect = await startSession(deps(true, redirect()));
    expect(viaRedirect).toEqual({ kind: "signed_out" });
    expect(decide(viaRedirect).user).toBeNull();

    const viaOffline = await startSession(deps(true, unreachable()));
    expect(viaOffline).toEqual({ kind: "signed_out" });
    expect(decide(viaOffline).user).toBeNull();
  });

  it("the same while the pending flag is still set", async () => {
    await seed(ME_A, { syncAt: ago(DAY) });
    await endSession(deps(false, ok()));
    expect(localStorage.getItem("offline_signout_pending")).toBe("1");
    const r = await startSession(deps(true, redirect()));
    expect(r).toEqual({ kind: "signed_out" });
    expect(decide(r).user).toBeNull();
    expect(localStorage.getItem("offline_signout_pending")).toBeNull();
  });

  it("a plain expiry keeps the saved identity and the page", async () => {
    await seed(ME_A, { syncAt: ago(DAY) });
    const r = await startSession(deps(true, redirect()));
    expect(r.kind).toBe("signin_needed");
    expect(r.kind === "signin_needed" && r.user?.id).toBe("user-a");
    expect(decide(r).user).toBe("keep");
  });

  it("unreachable with no sign-out recorded: offline with the saved identity (installed), null (tab)", async () => {
    await seed(ME_A, { syncAt: ago(DAY) });
    const r = await startSession(deps(true, unreachable()));
    expect(r.kind).toBe("offline");
    expect(r.kind === "offline" && r.user?.id).toBe("user-a");
    const t = await startSession(deps(false, unreachable()));
    expect(t).toEqual({ kind: "offline", user: null });
    expect(decide(t).user).toBe("keep");
  });

  it("unreachable with a sign-out recorded but a saved owner present: offline with that identity", async () => {
    await seed(ME_A, { syncAt: ago(DAY) });
    localStorage.setItem(FLAG, "signed_out");
    const r = await startSession(deps(true, unreachable()));
    expect(r.kind).toBe("offline");
    expect(r.kind === "offline" && r.user?.id).toBe("user-a");
  });

  it("a recorded sign-out does not stick: after a live start is cleared, a redirect is signin_needed", async () => {
    await seed(ME_A, { syncAt: ago(DAY) });
    await endSession(deps(true, unreachable()));
    localStorage.removeItem("offline_signout_pending");
    const live = await startSession(deps(true, ok()));
    expect(live).toEqual({ kind: "live", user: ME_A });
    expect(decide(live).clearAutoSignIn).toBe(true);
    clearAutoSignIn();
    const r = await startSession(deps(true, redirect()));
    expect(r.kind).toBe("signin_needed");
    expect(r.kind === "signin_needed" && r.user?.id).toBe("user-a");
  });

  it("a 200 while the flag holds signed_out is live and adopts the owner", async () => {
    localStorage.setItem(FLAG, "signed_out");
    expect(await startSession(deps(true, ok()))).toEqual({ kind: "live", user: ME_A });
    expect((await snapshot()).owner).toBe("user-a");
  });
});

describe("login attempt mark (F1)", () => {
  // The mark has a module-level copy that outlives a test, so reset it around each one.
  beforeEach(() => {
    vi.stubGlobal("sessionStorage", new MemoryStorage());
    clearLoginAttemptMark();
  });
  afterEach(() => clearLoginAttemptMark());

  it("markLoginAttemptNow makes backedOutOfLogin true", () => {
    expect(backedOutOfLogin()).toBe(false);
    markLoginAttemptNow();
    expect(backedOutOfLogin()).toBe(true);
    expect(sessionStorage.getItem("offline_login_attempt")).toBe("1");
  });

  it("clearAutoSignIn clears both the 5 minute record and the mark", () => {
    claimAutoSignIn(NOW);
    markLoginAttemptNow();
    clearAutoSignIn();
    expect(localStorage.getItem("offline_auto_signin_at")).toBeNull();
    expect(sessionStorage.getItem("offline_login_attempt")).toBeNull();
    expect(backedOutOfLogin()).toBe(false);
  });

  it("still reports a back-out when sessionStorage was cleared under the page", () => {
    markLoginAttemptNow();
    sessionStorage.clear();
    expect(backedOutOfLogin()).toBe(true);
  });

  it("a new document with no mark and a 6 minute old record allows claimAutoSignIn (criterion 22)", async () => {
    localStorage.setItem("offline_auto_signin_at", new Date(NOW.getTime() - 6 * 60_000).toISOString());
    vi.resetModules();
    const fresh = await import("../src/lib/offline/session");
    expect(fresh.backedOutOfLogin()).toBe(false);
    expect(fresh.claimAutoSignIn(NOW)).toBe(true);
  });
});
