// Harness check: proves the runner, the two storage stubs in setup.ts and the helpers the
// later test files are briefed on. It tests no production behavior beyond what it needs to
// show that a helper is wired to the real modules.
import { openDB } from "idb";
import { describe, expect, it, vi } from "vitest";
import {
  apiError,
  buildItinerary,
  buildMe,
  buildParticipant,
  buildTrip,
  fetchCall,
  fetchHanging,
  fetchRejecting,
  fetchResolving,
  fetchStallingBody,
  freshApi,
  jsonResponse,
  MemoryStorage,
  opaqueRedirect,
  stubFetch,
  withLock,
  withLockBusy,
} from "./helpers";
import { ApiError, isAccessRedirect, isUnreachable } from "../src/lib/api";

describe("harness: runner", () => {
  it("runs in Node with no DOM", () => {
    expect(typeof process.versions.node).toBe("string");
    expect(typeof window).toBe("undefined");
    expect(typeof document).toBe("undefined");
  });

  it("defines the build-time globals src reads", () => {
    expect(__APP_VERSION__).toBe("test");
    expect(__SW_ENABLED__).toBe(false);
    expect(import.meta.env.DEV).toBe(true);
  });
});

describe("harness: indexedDB is fresh for each test", () => {
  async function names(): Promise<string[]> {
    return (await indexedDB.databases()).map((d) => d.name ?? "");
  }

  it("first test: starts empty, then creates a database and writes to it", async () => {
    expect(await names()).toEqual([]);
    const db = await openDB("harness-check", 1, {
      upgrade(d) {
        d.createObjectStore("things");
      },
    });
    await db.put("things", { fake: true }, "key-1");
    expect(await db.get("things", "key-1")).toEqual({ fake: true });
    db.close();
    expect(await names()).toEqual(["harness-check"]);
  });

  it("second test: the database of the first test is gone", async () => {
    expect(await names()).toEqual([]);
  });

  it("supports a multi-store transaction and IDBKeyRange", async () => {
    const db = await openDB("harness-check", 1, {
      upgrade(d) {
        d.createObjectStore("a");
        d.createObjectStore("b");
      },
    });
    const tx = db.transaction(["a", "b"], "readwrite");
    await Promise.all([tx.objectStore("a").put(1, "x"), tx.objectStore("b").put(2, "y"), tx.done]);
    expect(await db.getAll("a", IDBKeyRange.only("x"))).toEqual([1]);
    expect(await db.get("b", "y")).toBe(2);
    db.close();
  });
});

describe("harness: localStorage is in memory and fresh for each test", () => {
  it("first test: is a MemoryStorage, starts empty, and stores strings", () => {
    expect(localStorage).toBeInstanceOf(MemoryStorage);
    expect(localStorage.length).toBe(0);
    expect(localStorage.getItem("fake_key")).toBeNull();
    localStorage.setItem("fake_key", "fake value");
    localStorage.setItem("other_key", "2");
    expect(localStorage.getItem("fake_key")).toBe("fake value");
    expect(localStorage.length).toBe(2);
    expect(localStorage.key(0)).toBe("fake_key");
    expect(localStorage.key(2)).toBeNull();
    localStorage.removeItem("fake_key");
    expect(localStorage.getItem("fake_key")).toBeNull();
    expect(localStorage.length).toBe(1);
  });

  it("second test: what the first test stored is gone", () => {
    expect(localStorage.length).toBe(0);
    expect(localStorage.getItem("other_key")).toBeNull();
  });

  it("clear empties it", () => {
    localStorage.setItem("fake_key", "1");
    localStorage.clear();
    expect(localStorage.length).toBe(0);
  });
});

describe("harness: stubs a test makes are undone after it", () => {
  const realFetch = globalThis.fetch;

  it("first test: stubs fetch and switches to fake timers", () => {
    stubFetch(fetchRejecting());
    vi.useFakeTimers();
    expect(globalThis.fetch).not.toBe(realFetch);
    expect(vi.isFakeTimers()).toBe(true);
  });

  it("second test: fetch and timers are the real ones again", () => {
    expect(globalThis.fetch).toBe(realFetch);
    expect(vi.isFakeTimers()).toBe(false);
  });
});

describe("harness: builders", () => {
  it("build complete objects and apply overrides", () => {
    expect(buildTrip({ id: "trip-9", endDate: null })).toMatchObject({ id: "trip-9", endDate: null, name: "Test Trip" });
    expect(buildParticipant({ role: "Viewer" })).toMatchObject({ tripId: "trip-1", role: "Viewer" });
    expect(buildItinerary({ type: "Flight" })).toMatchObject({ tripId: "trip-1", type: "Flight" });
    expect(buildMe()).toMatchObject({ id: "user-1", email: "user-1@example.test" });
    expect(buildMe({ id: "user-2" }).emails).toEqual([
      { id: "email-user-2", email: "user-2@example.test", isPrimary: true },
    ]);
  });

  it("return a new object each call", () => {
    expect(buildTrip()).not.toBe(buildTrip());
    expect(buildTrip()).toEqual(buildTrip());
  });
});

describe("harness: apiError and the locks", () => {
  it("apiError builds the real ApiError with the message request() uses", () => {
    expect(apiError("network")).toBeInstanceOf(ApiError);
    expect(apiError("network").message).toBe("No connection");
    expect(apiError("timeout").message).toBe("No connection");
    expect(apiError("access_redirect").message).toBe("Unauthorized");
    expect(apiError("http", 401)).toMatchObject({ kind: "http", status: 401, message: "Unauthorized" });
    expect(apiError("http", 503)).toMatchObject({ kind: "http", status: 503, message: "Request failed: 503" });
    expect(isUnreachable(apiError("http", 503))).toBe(true);
    expect(isUnreachable(apiError("http", 404))).toBe(false);
    expect(isAccessRedirect(apiError("access_redirect"))).toBe(true);
  });

  it("withLock always runs fn, withLockBusy never does", async () => {
    const fn = vi.fn(async () => "ran");
    expect(await withLock(fn)).toBe("ran");
    expect(fn).toHaveBeenCalledTimes(1);
    expect(await withLockBusy(fn)).toBe("busy");
    expect(fn).toHaveBeenCalledTimes(1);
  });
});

describe("harness: fake fetch and freshApi", () => {
  it("freshApi gives api and connection from one graph, with the state reset", async () => {
    const first = await freshApi();
    stubFetch(fetchResolving(opaqueRedirect()));
    await expect(first.api.trips.list()).rejects.toMatchObject({ name: "ApiError", kind: "access_redirect" });
    expect(first.connection.getConnectionState()).toBe("signin_needed");

    const second = await freshApi();
    expect(second.connection).not.toBe(first.connection);
    expect(second.connection.getConnectionState()).toBe("live");
    expect(first.connection.getConnectionState()).toBe("signin_needed");
  });

  it("request() reads the stubbed localStorage and fetchCall shows what was sent", async () => {
    const { api } = await freshApi();
    localStorage.setItem(api.DEV_EMAIL_KEY, "dev-user@example.test");
    const mock = stubFetch(fetchResolving(() => jsonResponse([buildTrip()])));

    expect(await api.trips.list()).toEqual([buildTrip()]);
    expect(await api.trips.list()).toEqual([buildTrip()]);

    const { url, init } = fetchCall(mock);
    expect(url).toBe("/api/trips");
    expect(init?.headers).toMatchObject({ "X-Dev-User-Email": "dev-user@example.test" });
    expect(mock).toHaveBeenCalledTimes(2);
    expect(() => fetchCall(mock, 2)).toThrow(/no call 2/);
  });

  it("fetchHanging settles only when the read's signal aborts", async () => {
    vi.useFakeTimers();
    const { api } = await freshApi();
    stubFetch(fetchHanging());
    let settled = false;
    const result = api.trips.list().then(
      () => "resolved",
      (e: unknown) => e,
    );
    void result.then(() => {
      settled = true;
    });

    await vi.advanceTimersByTimeAsync(api.READ_TIMEOUT_MS - 1);
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(await result).toMatchObject({ name: "ApiError", kind: "timeout" });
  });

  it("fetchStallingBody answers, then stalls in json() until the signal aborts", async () => {
    vi.useFakeTimers();
    const { api } = await freshApi();
    const mock = stubFetch(fetchStallingBody());
    const result = api.trips.list().then(
      () => "resolved",
      (e: unknown) => e,
    );
    await vi.advanceTimersByTimeAsync(api.READ_TIMEOUT_MS);
    expect(mock).toHaveBeenCalledTimes(1);
    expect(await result).toMatchObject({ name: "ApiError", kind: "timeout" });
  });
});
