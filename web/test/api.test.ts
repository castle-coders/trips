// TDD 5 (API client): one case per row of the table, for a read and for a write, plus the
// three cases of the amendment dated 2026-11-28, and the two of 2026-11-29 (the stall limit
// for headers and body, and the tickets that keep an old failure from overriding a newer answer). Everything goes through the public wrappers
// (`trips.list()` for a read, `trips.create` / `update` / `delete` for writes) and the
// connection store's public functions, so a correct rewrite of `request()` still passes.
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  buildTrip,
  emptyResponse,
  fakeResponse,
  fetchCall,
  fetchHanging,
  fetchRejecting,
  fetchResolving,
  fetchStallingBody,
  freshApi,
  jsonResponse,
  opaqueRedirect,
  stubFetch,
  type FetchMock,
  type FreshApi,
} from "./helpers";
import {
  ApiError,
  isAccessRedirect,
  isConnectionChange,
  isUnreachable,
  READ_TIMEOUT_MS,
} from "../src/lib/api";
import type { ConnectionState, Outcome } from "../src/lib/offline/connection";

afterEach(() => {
  vi.unstubAllEnvs();
});

// ---------------------------------------------------------------------------
// Local helpers (candidates for helpers.ts, see the report)
// ---------------------------------------------------------------------------

const OUTCOME_FOR: Record<ConnectionState, Outcome> = {
  live: "answer",
  offline: "unreachable",
  signin_needed: "signin",
};

interface Started extends FreshApi {
  /** Called once per change of the connection state after the start. */
  listener: ReturnType<typeof vi.fn<() => void>>;
}

/**
 * A fresh module graph whose connection state is `state`, with a listener subscribed after
 * the state was set. Starting somewhere other than the expected end state is what tells
 * "reported `answer`" apart from "reported nothing".
 */
async function startIn(state: ConnectionState): Promise<Started> {
  const fresh = await freshApi();
  fresh.connection.reportOutcome(OUTCOME_FOR[state]);
  expect(fresh.connection.getConnectionState()).toBe(state);
  const listener = vi.fn<() => void>();
  fresh.connection.subscribeConnection(listener);
  return { ...fresh, listener };
}

/** The value a promise rejects with. Fails the test if it resolves. */
async function rejection(promise: Promise<unknown>): Promise<unknown> {
  let resolved = false;
  try {
    await promise;
    resolved = true;
  } catch (e) {
    return e;
  }
  throw new Error(`expected a rejection, but the promise resolved (${String(resolved)})`);
}

/** A response-shaped object whose body drops while it is read. */
function droppedBody(status = 200): Response {
  return fakeResponse(() => Promise.reject(new TypeError("fake drop")), status);
}

/**
 * A fetch whose headers arrive `headersAt` ms after the call and whose body arrives `bodyDelay` ms
 * after the headers (Infinity: never). Honours `init.signal` like a real fetch: an abort rejects
 * the fetch before the headers and rejects `json()` after. Local to this file; candidate for helpers.ts.
 */
function fetchTimed(opts: { headersAt: number; bodyDelay: number; status?: number; body?: unknown }): FetchMock {
  const { headersAt, bodyDelay, status = 200, body = [] } = opts;
  return vi.fn<typeof fetch>((_input, init) => {
    const signal = init?.signal;
    const wait = (ms: number): Promise<void> =>
      new Promise<void>((resolve, reject) => {
        if (signal?.aborted) return reject(signal.reason);
        const t = Number.isFinite(ms) ? setTimeout(resolve, ms) : undefined;
        signal?.addEventListener(
          "abort",
          () => {
            if (t !== undefined) clearTimeout(t);
            reject(signal.reason);
          },
          { once: true },
        );
      });
    return wait(headersAt).then(() => fakeResponse(() => wait(bodyDelay).then(() => body), status));
  });
}

/** A real response whose body is not JSON, as a proxy's HTML error page would be. */
function htmlResponse(status: number): Response {
  return new Response("<html>fake page</html>", { status, headers: { "Content-Type": "text/html" } });
}

type Api = FreshApi["api"];

/** The three write wrappers the brief names, each with the method it sends. */
const WRITES: Array<{ name: string; method: string; call: (api: Api) => Promise<unknown> }> = [
  { name: "trips.create", method: "POST", call: (api) => api.trips.create({ name: "Test Trip" }) },
  { name: "trips.update", method: "PUT", call: (api) => api.trips.update("trip-1", { name: "Renamed Test Trip" }) },
  { name: "trips.delete", method: "DELETE", call: (api) => api.trips.delete("trip-1") },
];

const ALL_STATES: ConnectionState[] = ["live", "offline", "signin_needed"];

// ---------------------------------------------------------------------------
// The class and the constant
// ---------------------------------------------------------------------------

describe("ApiError and READ_TIMEOUT_MS", () => {
  it("ApiError is an Error that carries name, kind, status and message", () => {
    const e = new ApiError("http", "fake message", 418);
    expect(e).toBeInstanceOf(Error);
    expect(e).toMatchObject({ name: "ApiError", kind: "http", status: 418, message: "fake message" });
    expect(new ApiError("network", "No connection").status).toBeUndefined();
  });

  it("a read may stall for 5 seconds (before the headers, and again before the body)", () => {
    expect(READ_TIMEOUT_MS).toBe(5000);
  });
});

// ---------------------------------------------------------------------------
// What is sent
// ---------------------------------------------------------------------------

describe("what request() sends", () => {
  it("a read goes to /api with cookies, manual redirects, JSON content type and an abort signal", async () => {
    const { api } = await startIn("live");
    const mock = stubFetch(fetchResolving(jsonResponse([])));

    await api.trips.list();

    const { url, init } = fetchCall(mock);
    expect(url).toBe("/api/trips");
    expect(init?.credentials).toBe("include");
    expect(init?.redirect).toBe("manual");
    expect(init?.headers).toMatchObject({ "Content-Type": "application/json" });
    expect(init?.method ?? "GET").toBe("GET");
    expect(init?.signal).toBeInstanceOf(AbortSignal);
    expect(init?.signal?.aborted).toBe(false);
  });

  it.each(WRITES)("a write ($name) is never given a signal", async ({ call, method }) => {
    const { api } = await startIn("live");
    const mock = stubFetch(fetchResolving(() => emptyResponse()));

    await call(api);

    const { init } = fetchCall(mock);
    expect(init?.method).toBe(method);
    expect(init?.signal ?? undefined).toBeUndefined();
    expect(init?.credentials).toBe("include");
    expect(init?.redirect).toBe("manual");
  });

  it("a write sends its data as the JSON body", async () => {
    const { api } = await startIn("live");
    const mock = stubFetch(fetchResolving(jsonResponse(buildTrip())));

    await api.trips.update("trip-1", { name: "Renamed Test Trip" });

    const { url, init } = fetchCall(mock);
    expect(url).toBe("/api/trips/trip-1");
    expect(JSON.parse(String(init?.body))).toEqual({ name: "Renamed Test Trip" });
  });

  it("sends X-Dev-User-Email when the dev email is in localStorage", async () => {
    const { api } = await startIn("live");
    localStorage.setItem(api.DEV_EMAIL_KEY, "dev-user@example.test");
    const mock = stubFetch(fetchResolving(() => jsonResponse([])));

    await api.trips.list();
    await api.trips.create({ name: "Test Trip" });

    expect(fetchCall(mock, 0).init?.headers).toMatchObject({ "X-Dev-User-Email": "dev-user@example.test" });
    expect(fetchCall(mock, 1).init?.headers).toMatchObject({ "X-Dev-User-Email": "dev-user@example.test" });
  });

  it("does not send X-Dev-User-Email when the dev email is not in localStorage", async () => {
    const { api } = await startIn("live");
    expect(localStorage.getItem(api.DEV_EMAIL_KEY)).toBeNull();
    const mock = stubFetch(fetchResolving(() => jsonResponse([])));

    await api.trips.list();
    await api.trips.create({ name: "Test Trip" });

    expect(fetchCall(mock, 0).init?.headers).not.toHaveProperty("X-Dev-User-Email");
    expect(fetchCall(mock, 1).init?.headers).not.toHaveProperty("X-Dev-User-Email");
  });

  it("does not send X-Dev-User-Email outside a dev build, even when the email is stored", async () => {
    vi.stubEnv("DEV", false);
    const { api } = await startIn("live");
    localStorage.setItem(api.DEV_EMAIL_KEY, "dev-user@example.test");
    const mock = stubFetch(fetchResolving(() => jsonResponse([])));

    await api.trips.list();

    expect(fetchCall(mock).init?.headers).not.toHaveProperty("X-Dev-User-Email");
  });
});

// ---------------------------------------------------------------------------
// Row 1: fetch rejects
// ---------------------------------------------------------------------------

describe("row 1: fetch rejects", () => {
  it.each(ALL_STATES)("read from %s: throws network 'No connection' and reports unreachable", async (state) => {
    const { api, connection } = await startIn(state);
    stubFetch(fetchRejecting());

    const e = await rejection(api.trips.list());

    expect(e).toBeInstanceOf(api.ApiError);
    expect(e).toMatchObject({ name: "ApiError", kind: "network", status: undefined, message: "No connection" });
    expect(connection.getConnectionState()).toBe("offline");
  });

  describe.each(WRITES)("write ($name)", ({ call }) => {
    it.each(ALL_STATES)("from %s: throws network 'No connection' and reports nothing", async (state) => {
      const { api, connection, listener } = await startIn(state);
      stubFetch(fetchRejecting());

      const e = await rejection(call(api));

      expect(e).toMatchObject({ name: "ApiError", kind: "network", status: undefined, message: "No connection" });
      expect(connection.getConnectionState()).toBe(state);
      expect(listener).not.toHaveBeenCalled();
    });
  });
});

// ---------------------------------------------------------------------------
// Row 2: a read passes 5 seconds; writes have no timeout
// ---------------------------------------------------------------------------

describe("row 2: read timeout", () => {
  it.each(ALL_STATES)(
    "read from %s: pending just before 5 s, then throws timeout 'No connection' and reports unreachable",
    async (state) => {
      vi.useFakeTimers();
      const { api, connection } = await startIn(state);
      const mock = stubFetch(fetchHanging());
      let settled = false;
      const result = rejection(api.trips.list()).finally(() => {
        settled = true;
      });

      await vi.advanceTimersByTimeAsync(api.READ_TIMEOUT_MS - 1);
      expect(settled).toBe(false);
      expect(connection.getConnectionState()).toBe(state);

      await vi.advanceTimersByTimeAsync(1);
      expect(await result).toMatchObject({
        name: "ApiError",
        kind: "timeout",
        status: undefined,
        message: "No connection",
      });
      expect(connection.getConnectionState()).toBe("offline");
      expect(fetchCall(mock).init?.signal?.aborted).toBe(true);
      expect(vi.getTimerCount()).toBe(0);
    },
  );

  it.each(WRITES)("write ($name): no timer is set and it is still pending long after 5 s", async ({ call }) => {
    vi.useFakeTimers();
    const { api, connection, listener } = await startIn("live");
    stubFetch(fetchHanging());
    let settled = false;
    void call(api).then(
      () => {
        settled = true;
      },
      () => {
        settled = true;
      },
    );

    await vi.advanceTimersByTimeAsync(0);
    expect(vi.getTimerCount()).toBe(0);

    await vi.advanceTimersByTimeAsync(api.READ_TIMEOUT_MS * 20);
    expect(settled).toBe(false);
    expect(connection.getConnectionState()).toBe("live");
    expect(listener).not.toHaveBeenCalled();
  });

  it("a read that answers in time is not turned into a timeout afterwards", async () => {
    vi.useFakeTimers();
    const { api, connection } = await startIn("offline");
    stubFetch(fetchResolving(jsonResponse([buildTrip()])));

    expect(await api.trips.list()).toEqual([buildTrip()]);
    await vi.advanceTimersByTimeAsync(api.READ_TIMEOUT_MS * 2);

    expect(connection.getConnectionState()).toBe("live");
  });
});

// ---------------------------------------------------------------------------
// Amendment of 2026-11-29: the 5 seconds are a stall limit for the headers and again for the body
// ---------------------------------------------------------------------------

describe("amendment 2026-11-29: stall limit for headers and for body", () => {
  it("headers at 4 s and body at 8 s (4 s after the headers) succeeds", async () => {
    vi.useFakeTimers();
    const { api, connection } = await startIn("offline");
    stubFetch(fetchTimed({ headersAt: 4000, bodyDelay: 4000, body: [buildTrip()] }));
    const result = api.trips.list();
    await vi.advanceTimersByTimeAsync(8000);
    expect(await result).toEqual([buildTrip()]);
    expect(connection.getConnectionState()).toBe("live");
    expect(vi.getTimerCount()).toBe(0);
  });

  it("headers that never arrive: pending at 4.999 s, timeout at 5 s", async () => {
    vi.useFakeTimers();
    const { api, connection } = await startIn("live");
    stubFetch(fetchTimed({ headersAt: Infinity, bodyDelay: 0 }));
    let settled = false;
    const result = rejection(api.trips.list()).finally(() => {
      settled = true;
    });
    await vi.advanceTimersByTimeAsync(4999);
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(await result).toMatchObject({ kind: "timeout", message: "No connection" });
    expect(connection.getConnectionState()).toBe("offline");
    expect(vi.getTimerCount()).toBe(0);
  });

  it("headers at 1 s then a stalled body: pending at 5.999 s, timeout at 6 s, unreachable reported", async () => {
    vi.useFakeTimers();
    const { api, connection } = await startIn("live");
    stubFetch(fetchTimed({ headersAt: 1000, bodyDelay: Infinity }));
    let settled = false;
    const result = rejection(api.trips.list()).finally(() => {
      settled = true;
    });
    await vi.advanceTimersByTimeAsync(5999);
    expect(settled).toBe(false);
    expect(connection.getConnectionState()).toBe("live");
    await vi.advanceTimersByTimeAsync(1);
    expect(await result).toMatchObject({ kind: "timeout", message: "No connection" });
    expect(connection.getConnectionState()).toBe("offline");
    expect(vi.getTimerCount()).toBe(0);
  });

  it("a body that needs more than 5 s after the headers times out even if the total is long", async () => {
    vi.useFakeTimers();
    const { api } = await startIn("live");
    stubFetch(fetchTimed({ headersAt: 4000, bodyDelay: 5001 }));
    const result = rejection(api.trips.list());
    await vi.advanceTimersByTimeAsync(9000);
    expect(await result).toMatchObject({ kind: "timeout" });
  });

  it("a 503 whose error body stalls: settles at 6 s as a 503, reports unreachable, no timer left", async () => {
    vi.useFakeTimers();
    const { api, connection } = await startIn("live");
    stubFetch(fetchTimed({ headersAt: 1000, bodyDelay: Infinity, status: 503 }));
    let settled = false;
    const result = rejection(api.trips.list()).finally(() => {
      settled = true;
    });
    await vi.advanceTimersByTimeAsync(5999);
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(await result).toMatchObject({ kind: "http", status: 503 });
    expect(connection.getConnectionState()).toBe("offline");
    expect(vi.getTimerCount()).toBe(0);
  });

  it("a 404 whose error body stalls: settles at 6 s as a 404 (an answer), not a hang, no timer left", async () => {
    vi.useFakeTimers();
    const { api, connection } = await startIn("offline");
    stubFetch(fetchTimed({ headersAt: 1000, bodyDelay: Infinity, status: 404 }));
    const result = rejection(api.trips.list());
    await vi.advanceTimersByTimeAsync(6000);
    expect(await result).toMatchObject({ kind: "http", status: 404 });
    expect(connection.getConnectionState()).toBe("live");
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each(WRITES)("write ($name): a slow body (60 s after the headers) still succeeds, with no timer", async ({ call }) => {
    vi.useFakeTimers();
    const { api, connection } = await startIn("live");
    stubFetch(fetchTimed({ headersAt: 30000, bodyDelay: 60000, body: buildTrip() }));
    let settled = false;
    const result = call(api).finally(() => {
      settled = true;
    });
    await vi.advanceTimersByTimeAsync(89999);
    expect(settled).toBe(false);
    // Only the fake's own timer is pending: the client set none.
    expect(vi.getTimerCount()).toBe(1);
    await vi.advanceTimersByTimeAsync(1);
    await result;
    expect(connection.getConnectionState()).toBe("live");
    expect(vi.getTimerCount()).toBe(0);
  });
});

// ---------------------------------------------------------------------------
// Amendment of 2026-11-29: tickets
// ---------------------------------------------------------------------------

describe("amendment 2026-11-29: an old failure does not override a newer answer", () => {
  it("a read that stalls while two later reads answer throws timeout but leaves the state live; the next failing read moves it to offline", async () => {
    vi.useFakeTimers();
    const { api, connection, listener } = await startIn("live");
    const hanging = fetchHanging();
    let call = 0;
    const mock = stubFetch(
      vi.fn<typeof fetch>((input, init) => {
        call += 1;
        if (call === 1) return hanging(input, init);
        if (call <= 3) return Promise.resolve(jsonResponse([]));
        return Promise.reject(new TypeError("Failed to fetch"));
      }),
    );
    const a = rejection(api.trips.list());
    await vi.advanceTimersByTimeAsync(1000);
    await api.trips.list();
    await api.trips.list();
    await vi.advanceTimersByTimeAsync(4000);

    expect(await a).toMatchObject({ kind: "timeout", message: "No connection" });
    expect(connection.getConnectionState()).toBe("live");
    expect(listener).not.toHaveBeenCalled();

    expect(await rejection(api.trips.list())).toMatchObject({ kind: "network" });
    expect(mock).toHaveBeenCalledTimes(4);
    expect(connection.getConnectionState()).toBe("offline");
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe("Gate 2 ticket rule, through the real request()", () => {
  it("five parallel reads: the first answers and the other four time out: offline", async () => {
    vi.useFakeTimers();
    const { api, connection } = await startIn("live");
    const hanging = fetchHanging();
    let call = 0;
    stubFetch(
      vi.fn<typeof fetch>((input, init) => {
        call += 1;
        return call === 1 ? Promise.resolve(jsonResponse([])) : hanging(input, init);
      }),
    );
    const reads = Array.from({ length: 5 }, () => api.trips.list().then(() => null, (e: unknown) => e));
    await vi.advanceTimersByTimeAsync(api.READ_TIMEOUT_MS);
    const results = await Promise.all(reads);
    expect(results[0]).toBeNull();
    for (const e of results.slice(1)) expect(e).toMatchObject({ kind: "timeout" });
    expect(connection.getConnectionState()).toBe("offline");
  });

  it("a slow failing read that started before a fast answered read leaves the state live", async () => {
    vi.useFakeTimers();
    const { api, connection, listener } = await startIn("live");
    let call = 0;
    stubFetch(
      vi.fn<typeof fetch>(() => {
        call += 1;
        if (call === 1) return new Promise<Response>((_r, rej) => setTimeout(() => rej(new TypeError("Failed to fetch")), 3000));
        return Promise.resolve(jsonResponse([]));
      }),
    );
    const slow = rejection(api.trips.list());
    await api.trips.list();
    await vi.advanceTimersByTimeAsync(3000);
    expect(await slow).toMatchObject({ kind: "network" });
    expect(connection.getConnectionState()).toBe("live");
    expect(listener).not.toHaveBeenCalled();
  });

  it("a read's 5xx is reported with its ticket: an older 5xx after a newer answer is ignored", async () => {
    vi.useFakeTimers();
    const { api, connection, listener } = await startIn("live");
    const slow5xx = fetchTimed({ headersAt: 3000, bodyDelay: 0, status: 503, body: {} });
    let call = 0;
    stubFetch(
      vi.fn<typeof fetch>((input, init) => {
        call += 1;
        return call === 1 ? slow5xx(input, init) : Promise.resolve(jsonResponse([]));
      }),
    );
    const older = rejection(api.trips.list());
    await api.trips.list();
    await vi.advanceTimersByTimeAsync(3000);
    await vi.advanceTimersByTimeAsync(1);
    expect(await older).toMatchObject({ kind: "http", status: 503 });
    expect(connection.getConnectionState()).toBe("live");
    expect(listener).not.toHaveBeenCalled();
  });

  it("a read's 5xx that started after the last answer still moves the state to offline", async () => {
    const { api, connection } = await startIn("live");
    let call = 0;
    stubFetch(
      vi.fn<typeof fetch>(() => {
        call += 1;
        return Promise.resolve(call === 1 ? jsonResponse([]) : jsonResponse({ error: "fake" }, 503));
      }),
    );
    await api.trips.list();
    expect(await rejection(api.trips.list())).toMatchObject({ kind: "http", status: 503 });
    expect(connection.getConnectionState()).toBe("offline");
  });
});

// ---------------------------------------------------------------------------
// Row 3: Access redirect
// ---------------------------------------------------------------------------

describe("row 3: opaque redirect or status 0", () => {
  it.each(ALL_STATES)("read from %s: throws access_redirect 'Unauthorized' and reports signin", async (state) => {
    const { api, connection } = await startIn(state);
    stubFetch(fetchResolving(opaqueRedirect()));

    const e = await rejection(api.trips.list());

    expect(e).toBeInstanceOf(api.ApiError);
    expect(e).toMatchObject({ name: "ApiError", kind: "access_redirect", status: undefined, message: "Unauthorized" });
    expect(connection.getConnectionState()).toBe("signin_needed");
  });

  describe.each(WRITES)("write ($name)", ({ call }) => {
    it.each(ALL_STATES)("from %s: throws access_redirect and moves the state to signin_needed", async (state) => {
      const { api, connection } = await startIn(state);
      stubFetch(fetchResolving(opaqueRedirect()));

      const e = await rejection(call(api));

      expect(e).toMatchObject({ name: "ApiError", kind: "access_redirect", status: undefined, message: "Unauthorized" });
      expect(connection.getConnectionState()).toBe("signin_needed");
    });
  });

  it("status 0 alone, without the opaqueredirect type, is an Access redirect too", async () => {
    const { api, connection } = await startIn("live");
    stubFetch(fetchResolving(fakeResponse(() => Promise.reject(new TypeError("no body")), 0)));

    const e = await rejection(api.trips.list());

    expect(e).toMatchObject({ name: "ApiError", kind: "access_redirect", message: "Unauthorized" });
    expect(connection.getConnectionState()).toBe("signin_needed");
  });

  it("the opaqueredirect type alone is an Access redirect, whatever the status says", async () => {
    const { api, connection } = await startIn("live");
    const response = { ...fakeResponse(() => Promise.resolve([]), 200), type: "opaqueredirect" } as unknown as Response;
    stubFetch(fetchResolving(response));

    const e = await rejection(api.trips.list());

    expect(e).toMatchObject({ name: "ApiError", kind: "access_redirect", message: "Unauthorized" });
    expect(connection.getConnectionState()).toBe("signin_needed");
  });
});

// ---------------------------------------------------------------------------
// Row 4: 401
// ---------------------------------------------------------------------------

describe("row 4: 401", () => {
  it.each(["offline", "signin_needed"] as const)(
    "read from %s: throws http 401 'Unauthorized' and reports answer",
    async (state) => {
      const { api, connection } = await startIn(state);
      stubFetch(fetchResolving(jsonResponse({ error: "fake detail that is not shown" }, 401)));

      const e = await rejection(api.trips.list());

      expect(e).toBeInstanceOf(api.ApiError);
      expect(e).toMatchObject({ name: "ApiError", kind: "http", status: 401, message: "Unauthorized" });
      expect(connection.getConnectionState()).toBe("live");
    },
  );

  it.each(WRITES)("write ($name) from offline: throws http 401 'Unauthorized' and reports answer", async ({ call }) => {
    const { api, connection } = await startIn("offline");
    stubFetch(fetchResolving(jsonResponse({ error: "fake detail that is not shown" }, 401)));

    const e = await rejection(call(api));

    expect(e).toMatchObject({ name: "ApiError", kind: "http", status: 401, message: "Unauthorized" });
    expect(connection.getConnectionState()).toBe("live");
  });
});

// ---------------------------------------------------------------------------
// Row 5: 5xx
// ---------------------------------------------------------------------------

describe("row 5: 5xx", () => {
  it.each(ALL_STATES)(
    "read from %s: 503 with {error: 'x'} throws http 503 with message 'x' and reports unreachable",
    async (state) => {
      const { api, connection } = await startIn(state);
      stubFetch(fetchResolving(jsonResponse({ error: "x" }, 503)));

      const e = await rejection(api.trips.list());

      expect(e).toBeInstanceOf(api.ApiError);
      expect(e).toMatchObject({ name: "ApiError", kind: "http", status: 503, message: "x" });
      expect(connection.getConnectionState()).toBe("offline");
    },
  );

  it.each([500, 502, 503, 504, 599])("read: %i reports unreachable", async (status) => {
    const { api, connection } = await startIn("live");
    stubFetch(fetchResolving(jsonResponse({}, status)));

    const e = await rejection(api.trips.list());

    expect(e).toMatchObject({ name: "ApiError", kind: "http", status, message: `Request failed: ${status}` });
    expect(connection.getConnectionState()).toBe("offline");
  });

  it("read: a 5xx whose body is not JSON has the message 'Request failed: N'", async () => {
    const { api, connection } = await startIn("live");
    stubFetch(fetchResolving(htmlResponse(502)));

    const e = await rejection(api.trips.list());

    expect(e).toMatchObject({ name: "ApiError", kind: "http", status: 502, message: "Request failed: 502" });
    expect(connection.getConnectionState()).toBe("offline");
  });

  describe.each(WRITES)("write ($name)", ({ call }) => {
    it.each(ALL_STATES)("from %s: 503 throws http 503 with body.error and reports nothing", async (state) => {
      const { api, connection, listener } = await startIn(state);
      stubFetch(fetchResolving(jsonResponse({ error: "x" }, 503)));

      const e = await rejection(call(api));

      expect(e).toMatchObject({ name: "ApiError", kind: "http", status: 503, message: "x" });
      expect(connection.getConnectionState()).toBe(state);
      expect(listener).not.toHaveBeenCalled();
    });

    it("500 with no error in the body has the message 'Request failed: 500' and reports nothing", async () => {
      const { api, connection, listener } = await startIn("live");
      stubFetch(fetchResolving(htmlResponse(500)));

      const e = await rejection(call(api));

      expect(e).toMatchObject({ name: "ApiError", kind: "http", status: 500, message: "Request failed: 500" });
      expect(connection.getConnectionState()).toBe("live");
      expect(listener).not.toHaveBeenCalled();
    });
  });
});

// ---------------------------------------------------------------------------
// Row 6: other non-2xx
// ---------------------------------------------------------------------------

describe("row 6: other non-2xx", () => {
  it.each([400, 403, 404, 409, 422, 429])(
    "read from offline: %i throws http with body.error and reports answer",
    async (status) => {
      const { api, connection } = await startIn("offline");
      stubFetch(fetchResolving(jsonResponse({ error: "fake reason" }, status)));

      const e = await rejection(api.trips.list());

      expect(e).toBeInstanceOf(api.ApiError);
      expect(e).toMatchObject({ name: "ApiError", kind: "http", status, message: "fake reason" });
      expect(connection.getConnectionState()).toBe("live");
    },
  );

  it.each([403, 404])("read from signin_needed: %i reports answer", async (status) => {
    const { api, connection } = await startIn("signin_needed");
    stubFetch(fetchResolving(jsonResponse({ error: "fake reason" }, status)));

    await rejection(api.trips.list());

    expect(connection.getConnectionState()).toBe("live");
  });

  it.each([
    ["a JSON body with no error", () => jsonResponse({}, 404)],
    ["a body that is not JSON", () => htmlResponse(404)],
    ["no body", () => emptyResponse(404)],
  ])("read: 404 with %s has the message 'Request failed: 404'", async (_label, make) => {
    const { api, connection } = await startIn("offline");
    stubFetch(fetchResolving(make()));

    const e = await rejection(api.trips.list());

    expect(e).toMatchObject({ name: "ApiError", kind: "http", status: 404, message: "Request failed: 404" });
    expect(connection.getConnectionState()).toBe("live");
  });

  describe.each(WRITES)("write ($name)", ({ call }) => {
    it.each([400, 403, 404, 409])("from offline: %i throws http with body.error and reports answer", async (status) => {
      const { api, connection } = await startIn("offline");
      stubFetch(fetchResolving(jsonResponse({ error: "fake reason" }, status)));

      const e = await rejection(call(api));

      expect(e).toMatchObject({ name: "ApiError", kind: "http", status, message: "fake reason" });
      expect(connection.getConnectionState()).toBe("live");
    });
  });
});

// ---------------------------------------------------------------------------
// Row 7: 2xx and 204
// ---------------------------------------------------------------------------

describe("row 7: 2xx and 204", () => {
  it.each(["offline", "signin_needed"] as const)("read from %s: resolves with the body and reports answer", async (state) => {
    const { api, connection } = await startIn(state);
    const list = [buildTrip(), buildTrip({ id: "trip-2" })];
    stubFetch(fetchResolving(jsonResponse(list)));

    expect(await api.trips.list()).toEqual(list);
    expect(connection.getConnectionState()).toBe("live");
  });

  it.each(["offline", "signin_needed"] as const)("write from %s: 201 resolves with the body and reports answer", async (state) => {
    const { api, connection } = await startIn(state);
    stubFetch(fetchResolving(jsonResponse(buildTrip(), 201)));

    expect(await api.trips.create({ name: "Test Trip" })).toEqual(buildTrip());
    expect(connection.getConnectionState()).toBe("live");
  });

  it("write: a 200 on update resolves with the body and reports answer", async () => {
    const { api, connection } = await startIn("offline");
    stubFetch(fetchResolving(jsonResponse(buildTrip({ name: "Renamed Test Trip" }))));

    expect(await api.trips.update("trip-1", { name: "Renamed Test Trip" })).toEqual(
      buildTrip({ name: "Renamed Test Trip" }),
    );
    expect(connection.getConnectionState()).toBe("live");
  });

  it.each(["offline", "signin_needed"] as const)(
    "204 on a DELETE from %s: resolves with undefined and reports answer",
    async (state) => {
      const { api, connection } = await startIn(state);
      const mock = stubFetch(fetchResolving(emptyResponse()));

      expect(await api.trips.delete("trip-1")).toBeUndefined();
      expect(fetchCall(mock)).toMatchObject({ url: "/api/trips/trip-1", init: { method: "DELETE" } });
      expect(connection.getConnectionState()).toBe("live");
    },
  );

  it("204 on a read resolves with undefined and reports answer", async () => {
    const { api, connection } = await startIn("offline");
    stubFetch(fetchResolving(emptyResponse()));

    expect(await api.trips.list()).toBeUndefined();
    expect(connection.getConnectionState()).toBe("live");
  });
});

// ---------------------------------------------------------------------------
// Amendment of 2026-11-28
// ---------------------------------------------------------------------------

describe("amendment: the read timeout covers the body", () => {
  it.each(ALL_STATES)("read from %s: a 2xx whose body stalls past 5 s throws timeout and reports unreachable", async (state) => {
    vi.useFakeTimers();
    const { api, connection } = await startIn(state);
    const mock = stubFetch(fetchStallingBody());
    let settled = false;
    const result = rejection(api.trips.list()).finally(() => {
      settled = true;
    });

    await vi.advanceTimersByTimeAsync(api.READ_TIMEOUT_MS - 1);
    expect(settled).toBe(false);
    // The headers arrived, but the answer is not whole: nothing is reported yet.
    expect(connection.getConnectionState()).toBe(state);

    await vi.advanceTimersByTimeAsync(1);
    expect(await result).toMatchObject({
      name: "ApiError",
      kind: "timeout",
      status: undefined,
      message: "No connection",
    });
    expect(mock).toHaveBeenCalledTimes(1);
    expect(connection.getConnectionState()).toBe("offline");
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe("amendment: a 2xx body that fails to read", () => {
  it.each(ALL_STATES)("read from %s: a dropped body throws network 'No connection' and reports unreachable", async (state) => {
    const { api, connection } = await startIn(state);
    stubFetch(fetchResolving(droppedBody()));

    const e = await rejection(api.trips.list());

    expect(e).toBeInstanceOf(api.ApiError);
    expect(e).toMatchObject({ name: "ApiError", kind: "network", status: undefined, message: "No connection" });
    expect(connection.getConnectionState()).toBe("offline");
  });

  it.each(ALL_STATES)("write from %s: a dropped body throws network and reports nothing", async (state) => {
    const { api, connection, listener } = await startIn(state);
    stubFetch(fetchResolving(droppedBody(201)));

    const e = await rejection(api.trips.create({ name: "Test Trip" }));

    expect(e).toMatchObject({ name: "ApiError", kind: "network", status: undefined, message: "No connection" });
    expect(connection.getConnectionState()).toBe(state);
    expect(listener).not.toHaveBeenCalled();
  });

  it.each(["offline", "signin_needed"] as const)(
    "read from %s: a body that is not JSON rethrows the SyntaxError and reports answer",
    async (state) => {
      const { api, connection } = await startIn(state);
      stubFetch(fetchResolving(htmlResponse(200)));

      const e = await rejection(api.trips.list());

      expect(e).toBeInstanceOf(SyntaxError);
      expect(e).not.toBeInstanceOf(api.ApiError);
      expect(api.isConnectionChange(e)).toBe(false);
      expect(connection.getConnectionState()).toBe("live");
    },
  );

  it("the SyntaxError passed on is the one the body threw", async () => {
    const { api } = await startIn("live");
    const cause = new SyntaxError("fake parse failure");
    stubFetch(fetchResolving(fakeResponse(() => Promise.reject(cause))));

    expect(await rejection(api.trips.list())).toBe(cause);
  });

  it("write from offline: a body that is not JSON rethrows the SyntaxError and reports answer", async () => {
    const { api, connection } = await startIn("offline");
    stubFetch(fetchResolving(htmlResponse(200)));

    const e = await rejection(api.trips.create({ name: "Test Trip" }));

    expect(e).toBeInstanceOf(SyntaxError);
    expect(connection.getConnectionState()).toBe("live");
  });
});

// ---------------------------------------------------------------------------
// The timer is cleared on every path
// ---------------------------------------------------------------------------

describe("the read timer is cleared on every path", () => {
  const PATHS: Array<[string, () => FetchMock]> = [
    ["200 with a body", () => fetchResolving(jsonResponse([]))],
    ["204", () => fetchResolving(emptyResponse())],
    ["fetch rejects", () => fetchRejecting()],
    ["opaque redirect", () => fetchResolving(opaqueRedirect())],
    ["401", () => fetchResolving(jsonResponse({}, 401))],
    ["404", () => fetchResolving(jsonResponse({ error: "fake reason" }, 404))],
    ["503", () => fetchResolving(jsonResponse({ error: "x" }, 503))],
    ["503 with a body that is not JSON", () => fetchResolving(htmlResponse(503))],
    ["2xx body that is not JSON", () => fetchResolving(htmlResponse(200))],
    ["2xx body that drops", () => fetchResolving(droppedBody())],
  ];

  it.each(PATHS)("%s: no timer is left, and waiting past 5 s changes nothing", async (_label, makeFetch) => {
    vi.useFakeTimers();
    const { api, connection } = await startIn("live");
    stubFetch(makeFetch());

    await api.trips.list().catch(() => undefined);

    expect(vi.getTimerCount()).toBe(0);
    const after = connection.getConnectionState();
    const listener = vi.fn<() => void>();
    connection.subscribeConnection(listener);
    await vi.advanceTimersByTimeAsync(api.READ_TIMEOUT_MS * 2);
    expect(connection.getConnectionState()).toBe(after);
    expect(listener).not.toHaveBeenCalled();
  });

  it("one read's timer does not leak into the next read", async () => {
    vi.useFakeTimers();
    const { api, connection } = await startIn("live");
    stubFetch(fetchResolving(() => jsonResponse([])));

    await api.trips.list();
    await vi.advanceTimersByTimeAsync(api.READ_TIMEOUT_MS - 1);
    await api.trips.list();
    await vi.advanceTimersByTimeAsync(api.READ_TIMEOUT_MS - 1);

    expect(vi.getTimerCount()).toBe(0);
    expect(connection.getConnectionState()).toBe("live");
  });
});

// ---------------------------------------------------------------------------
// A failed write leaves the state to the next read
// ---------------------------------------------------------------------------

describe("a failed write, then a read", () => {
  it("the write's network failure leaves the state live, and the next failing read moves it to offline", async () => {
    const { api, connection } = await startIn("live");
    stubFetch(fetchRejecting());

    await rejection(api.trips.create({ name: "Test Trip" }));
    expect(connection.getConnectionState()).toBe("live");

    await rejection(api.trips.list());
    expect(connection.getConnectionState()).toBe("offline");
  });

  it("a write that succeeds while offline moves the state back to live", async () => {
    const { api, connection, listener } = await startIn("offline");
    stubFetch(fetchResolving(jsonResponse(buildTrip(), 201)));

    await api.trips.create({ name: "Test Trip" });

    expect(connection.getConnectionState()).toBe("live");
    expect(listener).toHaveBeenCalledTimes(1);
  });
});

// ---------------------------------------------------------------------------
// The predicates
// ---------------------------------------------------------------------------

describe("isUnreachable, isAccessRedirect, isConnectionChange", () => {
  const CASES: Array<[string, unknown, { unreachable: boolean; redirect: boolean }]> = [
    ["network", new ApiError("network", "No connection"), { unreachable: true, redirect: false }],
    ["timeout", new ApiError("timeout", "No connection"), { unreachable: true, redirect: false }],
    ["http 500", new ApiError("http", "Request failed: 500", 500), { unreachable: true, redirect: false }],
    ["http 503", new ApiError("http", "x", 503), { unreachable: true, redirect: false }],
    ["http 599", new ApiError("http", "Request failed: 599", 599), { unreachable: true, redirect: false }],
    ["http 499", new ApiError("http", "Request failed: 499", 499), { unreachable: false, redirect: false }],
    ["http 600", new ApiError("http", "Request failed: 600", 600), { unreachable: false, redirect: false }],
    ["http 401", new ApiError("http", "Unauthorized", 401), { unreachable: false, redirect: false }],
    ["http 403", new ApiError("http", "Forbidden", 403), { unreachable: false, redirect: false }],
    ["http 404", new ApiError("http", "Not found", 404), { unreachable: false, redirect: false }],
    ["http with no status", new ApiError("http", "fake"), { unreachable: false, redirect: false }],
    ["access_redirect", new ApiError("access_redirect", "Unauthorized"), { unreachable: false, redirect: true }],
    ["a plain Error", new Error("No connection"), { unreachable: false, redirect: false }],
    ["a TypeError", new TypeError("Failed to fetch"), { unreachable: false, redirect: false }],
    ["a SyntaxError", new SyntaxError("fake parse failure"), { unreachable: false, redirect: false }],
    ["a string", "No connection", { unreachable: false, redirect: false }],
    ["null", null, { unreachable: false, redirect: false }],
    ["undefined", undefined, { unreachable: false, redirect: false }],
  ];

  it.each(CASES)("%s", (_label, e, expected) => {
    expect(isUnreachable(e)).toBe(expected.unreachable);
    expect(isAccessRedirect(e)).toBe(expected.redirect);
    expect(isConnectionChange(e)).toBe(expected.unreachable || expected.redirect);
  });

  it("classify what request() throws", async () => {
    vi.useFakeTimers();
    const { api } = await startIn("live");

    stubFetch(fetchRejecting());
    const network = await rejection(api.trips.list());
    expect([api.isUnreachable(network), api.isAccessRedirect(network), api.isConnectionChange(network)]).toEqual([
      true,
      false,
      true,
    ]);

    stubFetch(fetchHanging());
    const pending = rejection(api.trips.list());
    await vi.advanceTimersByTimeAsync(api.READ_TIMEOUT_MS);
    const timeout = await pending;
    expect([api.isUnreachable(timeout), api.isAccessRedirect(timeout), api.isConnectionChange(timeout)]).toEqual([
      true,
      false,
      true,
    ]);

    stubFetch(fetchResolving(jsonResponse({ error: "x" }, 503)));
    const unavailable = await rejection(api.trips.list());
    expect([
      api.isUnreachable(unavailable),
      api.isAccessRedirect(unavailable),
      api.isConnectionChange(unavailable),
    ]).toEqual([true, false, true]);

    stubFetch(fetchResolving(opaqueRedirect()));
    const redirect = await rejection(api.trips.list());
    expect([api.isUnreachable(redirect), api.isAccessRedirect(redirect), api.isConnectionChange(redirect)]).toEqual([
      false,
      true,
      true,
    ]);

    for (const status of [401, 403, 404]) {
      stubFetch(fetchResolving(jsonResponse({ error: "fake reason" }, status)));
      const answered = await rejection(api.trips.list());
      expect([
        api.isUnreachable(answered),
        api.isAccessRedirect(answered),
        api.isConnectionChange(answered),
      ]).toEqual([false, false, false]);
    }
  });

  it("isConnectionChange is true for a write's network failure and 5xx, though they report nothing (TDD 5)", async () => {
    const { api, connection } = await startIn("live");

    stubFetch(fetchRejecting());
    expect(api.isConnectionChange(await rejection(api.trips.create({ name: "Test Trip" })))).toBe(true);

    stubFetch(fetchResolving(jsonResponse({ error: "x" }, 503)));
    expect(api.isConnectionChange(await rejection(api.trips.create({ name: "Test Trip" })))).toBe(true);

    expect(connection.getConnectionState()).toBe("live");
  });
});

// ---------------------------------------------------------------------------
// Amendment 2026-11-29 (TDD 11.7): quiet reads, core reads, encoded path ids
// ---------------------------------------------------------------------------

const QUIET_READS: Array<{ name: string; call: (api: FreshApi["api"]) => Promise<unknown> }> = [
  { name: "invitesApi.list", call: (api) => api.invitesApi.list("trip-1") },
  { name: "account.listDevices", call: (api) => api.account.listDevices() },
  { name: "admin.listDevices", call: (api) => api.admin.listDevices() },
  { name: "usersApi.list", call: (api) => api.usersApi.list() },
  { name: "account.listGrants", call: (api) => api.account.listGrants() },
  { name: "audit.trip", call: (api) => api.audit.trip("trip-1") },
];

const CORE_READS: Array<{ name: string; call: (api: FreshApi["api"]) => Promise<unknown> }> = [
  { name: "account.getMe", call: (api) => api.account.getMe() },
  { name: "trips.list", call: (api) => api.trips.list() },
  { name: "trips.get", call: (api) => api.trips.get("trip-1") },
  { name: "participants.list", call: (api) => api.participants.list("trip-1") },
  { name: "itineraries.list", call: (api) => api.itineraries.list("trip-1") },
];

describe("invitesApi.listStepUp is a quiet step-up read (Phase 3 re-review R3)", () => {
  it("network failure and 503 leave the state live; an Access redirect reports nothing either (step-up)", async () => {
    const { api, connection, listener } = await startIn("live");
    stubFetch(fetchRejecting());
    expect(await rejection(api.invitesApi.listStepUp("trip-1"))).toMatchObject({ kind: "network" });
    stubFetch(fetchResolving(jsonResponse({ error: "x" }, 503)));
    expect(await rejection(api.invitesApi.listStepUp("trip-1"))).toMatchObject({ kind: "http", status: 503 });
    stubFetch(fetchResolving(opaqueRedirect()));
    const e = await rejection(api.invitesApi.listStepUp("trip-1"));
    expect(api.isStepUpNeeded(e)).toBe(true);
    expect(connection.getConnectionState()).toBe("live");
    expect(listener).not.toHaveBeenCalled();
  });
});

describe("quiet reads (non-core) do not report unreachable", () => {
  describe.each(QUIET_READS)("$name", ({ call }) => {
    it("network failure: state stays live, no listener call, same error", async () => {
      const { api, connection, listener } = await startIn("live");
      stubFetch(fetchRejecting());
      const e = await rejection(call(api));
      expect(e).toMatchObject({ name: "ApiError", kind: "network", message: "No connection" });
      expect(connection.getConnectionState()).toBe("live");
      expect(listener).not.toHaveBeenCalled();
    });

    it("timeout: state stays live, no listener call, same error", async () => {
      vi.useFakeTimers();
      const { api, connection, listener } = await startIn("live");
      stubFetch(fetchHanging());
      const result = rejection(call(api));
      await vi.advanceTimersByTimeAsync(api.READ_TIMEOUT_MS);
      expect(await result).toMatchObject({ name: "ApiError", kind: "timeout", message: "No connection" });
      expect(connection.getConnectionState()).toBe("live");
      expect(listener).not.toHaveBeenCalled();
    });

    it("503: state stays live, no listener call, same error", async () => {
      const { api, connection, listener } = await startIn("live");
      stubFetch(fetchResolving(jsonResponse({ error: "x" }, 503)));
      const e = await rejection(call(api));
      expect(e).toMatchObject({ name: "ApiError", kind: "http", status: 503, message: "x" });
      expect(connection.getConnectionState()).toBe("live");
      expect(listener).not.toHaveBeenCalled();
    });

    it("Access redirect still moves the state to signin_needed", async () => {
      const { api, connection } = await startIn("live");
      stubFetch(fetchResolving(opaqueRedirect()));
      const e = await rejection(call(api));
      expect(e).toMatchObject({ kind: "access_redirect" });
      expect(connection.getConnectionState()).toBe("signin_needed");
    });

    it("a 200 still reports answer", async () => {
      const { api, connection } = await startIn("offline");
      stubFetch(fetchResolving(jsonResponse([])));
      await call(api);
      expect(connection.getConnectionState()).toBe("live");
    });
  });
});

describe("core reads still move the state to offline", () => {
  describe.each(CORE_READS)("$name", ({ call }) => {
    it("network failure", async () => {
      const { api, connection } = await startIn("live");
      stubFetch(fetchRejecting());
      await rejection(call(api));
      expect(connection.getConnectionState()).toBe("offline");
    });

    it("timeout", async () => {
      vi.useFakeTimers();
      const { api, connection } = await startIn("live");
      stubFetch(fetchHanging());
      const result = rejection(call(api));
      await vi.advanceTimersByTimeAsync(api.READ_TIMEOUT_MS);
      await result;
      expect(connection.getConnectionState()).toBe("offline");
    });

    it("503", async () => {
      const { api, connection } = await startIn("live");
      stubFetch(fetchResolving(jsonResponse({}, 503)));
      await rejection(call(api));
      expect(connection.getConnectionState()).toBe("offline");
    });
  });
});

describe("path ids are one path segment", () => {
  const CRAFTED = ["../auth/login?next=/", "..%2Fauth%2Flogin%3Fnext%3D%2F", "a/../../auth/login"];

  async function requestedUrl(call: (api: FreshApi["api"]) => Promise<unknown>): Promise<URL> {
    const { api } = await startIn("live");
    const mock = stubFetch(fetchResolving(() => jsonResponse({})));
    await call(api).catch(() => undefined);
    return new URL(fetchCall(mock).url, "http://localhost");
  }

  describe.each(CRAFTED)("id %s", (id) => {
    it("trip id", async () => {
      for (const call of [
        (api: FreshApi["api"]) => api.trips.get(id),
        (api: FreshApi["api"]) => api.participants.list(id),
        (api: FreshApi["api"]) => api.invitesApi.list(id),
      ]) {
        const u = await requestedUrl(call);
        expect(u.pathname.startsWith("/api/trips/")).toBe(true);
        expect(u.pathname).not.toContain("/auth/login");
        expect(u.search).toBe("");
        expect(u.pathname.split("/")[3]).toBeDefined();
        expect(u.pathname.split("/").slice(0, 4).join("/")).toBe(`/api/trips/${encodeURIComponent(id)}`);
      }
    });

    it("invite token", async () => {
      const u = await requestedUrl((api) => api.invitesApi.getInfo(id));
      expect(u.pathname.startsWith("/api/auth/invite/")).toBe(true);
      expect(u.pathname).not.toContain("/auth/login");
      expect(u.search).toBe("");
      expect(u.pathname.split("/")).toHaveLength(5);
    });

    it("participant id", async () => {
      const u = await requestedUrl((api) => api.participants.update("trip-1", id, {}));
      expect(u.pathname.startsWith("/api/trips/trip-1/participants/")).toBe(true);
      expect(u.pathname).not.toContain("/auth/login");
      expect(u.search).toBe("");
      expect(u.pathname.split("/")).toHaveLength(6);
    });
  });
});

// ===========================================================================
// DEVICE_SESSION_TDD 10.2 (consolidated, amended, "As built (Phase 2 line 1)"), 10.3 `resolveIdentity`,
// 7.2 step-up calls, and gap 6 (the client's path list). Everything goes through the public wrappers.
// `INSTALLED` is fixed at module load, so each case builds a fresh graph with `freshDevice`
// (helpers.ts) in which `navigator.locks` is a working stand-in. The module graph has its own
// `ApiError` class: errors are read by `kind`, `status` and `message`.
// Not observable through a public wrapper, so not tested here: that a repeat keeps the caller's
// `signal` and `stepUp` (no wrapper takes a signal, and a step-up call is never on the device entrance).
// ===========================================================================

import {
  buildMe,
  deferred,
  flush,
  freshDevice,
  gate401,
  markedResponse,
  routedFetch,
  sentHeaders,
  sentTo,
  type FreshDevice,
  type FreshDeviceOptions,
  type RouteAnswer,
} from "./helpers";

const D_TRIPS = "GET /api/device/trips";
const A_TRIPS = "GET /api/trips";
const D_POST = "POST /api/device/trips";
const A_POST = "POST /api/trips";
const D_EXCHANGE = "POST /api/device/session/exchange";
const D_ME = "GET /api/device/auth/me";
const A_ME = "GET /api/auth/me";
const A_ENROLL = "POST /api/auth/device";
const DAY_MS = 24 * 60 * 60 * 1000;

type DRoutes = Record<string, RouteAnswer | RouteAnswer[]>;
type Dev = FreshDevice & {
  fetchMock: ReturnType<typeof routedFetch>;
  /** Connection states observed after the start, in order. */
  states: ConnectionState[];
};

/** A fresh installed-app graph, routed fetch, connection state `state`, device enrolled a day ago (unless `enrolled: false`). */
async function dev(
  routes: DRoutes,
  state: ConnectionState = "live",
  opts: FreshDeviceOptions & { enrolled?: boolean; enrolledAgoMs?: number; deviceUser?: string } = {},
): Promise<Dev> {
  const { enrolled = true, enrolledAgoMs = DAY_MS, deviceUser, ...fresh } = opts;
  const f = await freshDevice(fresh);
  const fetchMock = stubFetch(routedFetch(routes)) as ReturnType<typeof routedFetch>;
  f.connection.reportOutcome(OUTCOME_FOR[state]);
  expect(f.connection.getConnectionState()).toBe(state);
  const states: ConnectionState[] = [];
  f.connection.subscribeConnection(() => states.push(f.connection.getConnectionState()));
  if (enrolled) f.flags.setDeviceEnrolled(new Date(Date.now() - enrolledAgoMs).toISOString());
  // The confirmed user of the device (G2), set with the flag as `enroll` does.
  if (enrolled && deviceUser !== undefined) f.flags.setDeviceUser(deviceUser);
  return { ...f, fetchMock, states };
}

const ok = (body: unknown = [], status = 200): (() => Response) => () => jsonResponse(body, status);
const hangUntilAborted: RouteAnswer = (init) =>
  new Promise<Response>((_res, reject) => {
    init?.signal?.addEventListener("abort", () => reject(init.signal?.reason), { once: true });
  });

describe("entrance and header selection (TDD 10.2)", () => {
  it("installed and enrolled: /api/device with the client header, credentials include, no dev header", async () => {
    const f = await dev({ [D_TRIPS]: ok() });
    localStorage.setItem("dev_user_email", "dev@example.test");
    await f.api.trips.list();
    expect(sentTo(f.fetchMock)).toEqual([D_TRIPS]);
    const h = sentHeaders(f.fetchMock);
    expect(h["X-Trips-Client"]).toBe("pwa");
    expect(h["X-Dev-User-Email"]).toBeUndefined();
    expect(fetchCall(f.fetchMock).init?.credentials).toBe("include");
    expect(fetchCall(f.fetchMock).init?.redirect).toBe("manual");
  });

  it("installed and not enrolled: /api (the Access entrance) with the dev header", async () => {
    const f = await dev({ [A_TRIPS]: ok() }, "live", { enrolled: false });
    localStorage.setItem("dev_user_email", "dev@example.test");
    await f.api.trips.list();
    expect(sentTo(f.fetchMock)).toEqual([A_TRIPS]);
    expect(sentHeaders(f.fetchMock)["X-Dev-User-Email"]).toBe("dev@example.test");
  });

  it("a tab with the flag set still uses /api: a tab never touches the device entrance", async () => {
    const f = await dev({ [A_TRIPS]: ok(), [A_POST]: ok(buildTrip(), 201) }, "live", { installed: false });
    await f.api.trips.list();
    await f.api.trips.create({ name: "Test Trip" });
    expect(sentTo(f.fetchMock)).toEqual([A_TRIPS, A_POST]);
  });

  it("account.getMe follows the entrance; getAccessMe is always /api/auth/me", async () => {
    const f = await dev({ [D_ME]: ok(buildMe()), [A_ME]: ok(buildMe()) });
    await f.api.account.getMe();
    await f.api.account.getAccessMe();
    expect(sentTo(f.fetchMock)).toEqual([D_ME, A_ME]);
  });

  it("in a non-DEV build the device entrance sends no dev header either", async () => {
    const f = await dev({ [D_TRIPS]: ok() }, "live", { dev: false });
    localStorage.setItem("dev_user_email", "dev@example.test");
    await f.api.trips.list();
    expect(sentTo(f.fetchMock)).toEqual([D_TRIPS]);
    expect(sentHeaders(f.fetchMock)["X-Dev-User-Email"]).toBeUndefined();
    expect(sentHeaders(f.fetchMock)["X-Trips-Client"]).toBe("pwa");
  });
});

describe("request() on the device entrance, one case per row of the 10.2 table", () => {
  it("gate 401, the flag gone since the send: no request, signin, access_redirect Unauthorized", async () => {
    const f = await dev({
      [D_TRIPS]: () => {
        f.flags.clearDeviceEnrolled();
        return gate401();
      },
    });
    const e = (await rejection(f.api.trips.list())) as InstanceType<typeof ApiError>;
    expect(e.kind).toBe("access_redirect");
    expect(e.message).toBe("Unauthorized");
    expect(sentTo(f.fetchMock)).toEqual([D_TRIPS]);
    expect(f.connection.getConnectionState()).toBe("signin_needed");
  });

  it("gate 401, the flag holds another enrollment time since the send: no request, signin", async () => {
    const f = await dev({
      [D_TRIPS]: () => {
        f.flags.setDeviceEnrolled(new Date(Date.now() - 1000).toISOString());
        return gate401();
      },
    });
    const e = (await rejection(f.api.trips.list())) as InstanceType<typeof ApiError>;
    expect(e.kind).toBe("access_redirect");
    expect(sentTo(f.fetchMock)).toEqual([D_TRIPS]);
    expect(f.connection.getConnectionState()).toBe("signin_needed");
    expect(f.flags.isDeviceEnrolled()).toBe(true);
  });

  it("gate 401, the flag gone, with fallback (resolveIdentity): no outcome, the Access entrance answers", async () => {
    const f = await dev({
      [D_ME]: () => {
        f.flags.clearDeviceEnrolled();
        return gate401();
      },
      [A_ME]: ok(buildMe()),
    });
    expect((await f.api.account.resolveIdentity()).id).toBe("user-1");
    expect(f.states).not.toContain("signin_needed");
    expect(sentTo(f.fetchMock)).toEqual([D_ME, A_ME]);
  });

  it("gate 401, generation moved since the send: repeat once, no exchange", async () => {
    const f = await dev({
      [D_TRIPS]: [
        async () => {
          // This page renews while the request is out.
          await f.device.exchange(f.flags.getDeviceExchangedAt());
          // The cross-window counter is not what is under test here (it would also avoid a second
          // exchange): lose it, as blocked storage does, so only the generation can.
          localStorage.removeItem("device_exchanged_at");
          return gate401();
        },
        ok([]),
      ],
      [D_EXCHANGE]: emptyResponse(200),
    });
    expect(await f.api.trips.list()).toEqual([]);
    expect(sentTo(f.fetchMock)).toEqual([D_TRIPS, D_EXCHANGE, D_TRIPS]);
  });

  it("renewed: one exchange and one repeat; the repeat answer is reported", async () => {
    const f = await dev({ [D_TRIPS]: [gate401(), ok([buildTrip()])], [D_EXCHANGE]: emptyResponse(200) }, "offline");
    expect(await f.api.trips.list()).toEqual([buildTrip()]);
    expect(sentTo(f.fetchMock)).toEqual([D_TRIPS, D_EXCHANGE, D_TRIPS]);
    expect(f.connection.getConnectionState()).toBe("live");
    expect(f.flags.getDeviceExchangedAt()).toBe(1);
  });

  it("renewed, a write: the repeat has the same method and body", async () => {
    const f = await dev({ [D_POST]: [gate401(), ok(buildTrip(), 201)], [D_EXCHANGE]: markedResponse(409, "session") });
    await f.api.trips.create({ name: "Renamed Test Trip" });
    expect(sentTo(f.fetchMock)).toEqual([D_POST, D_EXCHANGE, D_POST]);
    expect(fetchCall(f.fetchMock, 2).init?.body).toBe(JSON.stringify({ name: "Renamed Test Trip" }));
  });

  it("renewed keeps quiet: the repeat of a quiet read failing with 5xx reports no unreachable", async () => {
    const D_ITIN = "GET /api/device/trips/fx-a/itineraries/fx-b";
    const f = await dev({ [D_ITIN]: [gate401(), markedResponse(503, "x")], [D_EXCHANGE]: emptyResponse(200) });
    const e = (await rejection(f.api.itineraries.get("fx-a", "fx-b"))) as InstanceType<typeof ApiError>;
    expect(e.status).toBe(503);
    expect(f.connection.getConnectionState()).toBe("live");
  });

  it("renewed keeps fallback: a repeat refused again reports no signin, and falls through to Access", async () => {
    const f = await dev({ [D_ME]: [gate401(), gate401()], [D_EXCHANGE]: emptyResponse(200), [A_ME]: ok(buildMe()) });
    await f.api.account.resolveIdentity();
    expect(f.states).not.toContain("signin_needed");
    expect(sentTo(f.fetchMock)).toEqual([D_ME, D_EXCHANGE, D_ME, A_ME]);
    expect(f.flags.isDeviceEnrolled()).toBe(false);
  });

  it("refused: signin, access_redirect, the flag removed", async () => {
    const f = await dev({ [D_TRIPS]: gate401(), [D_EXCHANGE]: gate401() });
    const e = (await rejection(f.api.trips.list())) as InstanceType<typeof ApiError>;
    expect(e.kind).toBe("access_redirect");
    expect(e.message).toBe("Unauthorized");
    expect(f.api.isAccessRedirect(e)).toBe(true);
    expect(f.connection.getConnectionState()).toBe("signin_needed");
    expect(f.flags.isDeviceEnrolled()).toBe(false);
    expect(sentTo(f.fetchMock)).toEqual([D_TRIPS, D_EXCHANGE]);
  });

  it("refused, a write: signin too", async () => {
    const f = await dev({ [D_POST]: gate401(), [D_EXCHANGE]: gate401() });
    const e = (await rejection(f.api.trips.create({ name: "Test Trip" }))) as InstanceType<typeof ApiError>;
    expect(e.kind).toBe("access_redirect");
    expect(f.connection.getConnectionState()).toBe("signin_needed");
  });

  it("off: the flag removed and one repeat on the Access entrance, with the dev header", async () => {
    const f = await dev({ [D_TRIPS]: gate401(), [D_EXCHANGE]: markedResponse(404, "off"), [A_TRIPS]: ok([buildTrip()]) });
    localStorage.setItem("dev_user_email", "dev@example.test");
    expect(await f.api.trips.list()).toEqual([buildTrip()]);
    expect(sentTo(f.fetchMock)).toEqual([D_TRIPS, D_EXCHANGE, A_TRIPS]);
    expect(f.flags.isDeviceEnrolled()).toBe(false);
    expect(sentHeaders(f.fetchMock, 2)["X-Dev-User-Email"]).toBe("dev@example.test");
    expect(sentHeaders(f.fetchMock, 2)["X-Trips-Client"]).toBeUndefined();
  });

  it("failed 5xx, a non-quiet read: unreachable and an http error; the flag stays", async () => {
    const f = await dev({ [D_TRIPS]: gate401(), [D_EXCHANGE]: emptyResponse(503) });
    const e = (await rejection(f.api.trips.list())) as InstanceType<typeof ApiError>;
    expect(e.kind).toBe("http");
    expect(e.status).toBe(503);
    expect(e.message).toBe("Request failed: 503");
    expect(f.connection.getConnectionState()).toBe("offline");
    expect(f.flags.isDeviceEnrolled()).toBe(true);
    expect(sentTo(f.fetchMock)).toEqual([D_TRIPS, D_EXCHANGE]);
  });

  it("failed 5xx, a quiet read: nothing reported", async () => {
    const f = await dev({ "GET /api/device/admin/users": gate401(), [D_EXCHANGE]: emptyResponse(500) });
    await rejection(f.api.admin.listUsers());
    expect(f.connection.getConnectionState()).toBe("live");
    expect(f.states).toEqual([]);
  });

  it("failed 5xx, a write: nothing reported (from offline it stays offline: the 401 reported nothing either)", async () => {
    const f = await dev({ [D_POST]: gate401(), [D_EXCHANGE]: emptyResponse(500) }, "offline");
    await rejection(f.api.trips.create({ name: "Test Trip" }));
    expect(f.connection.getConnectionState()).toBe("offline");
    expect(f.states).toEqual([]);
    expect(f.flags.isDeviceEnrolled()).toBe(true);
  });

  // Amended (TDD 10.4a G7): a failed exchange's 4xx other than 429 carries no status, so no page reads
  // it as "the trip is gone". 429 keeps its status. The outcome (answer) is unchanged.
  it.each([
    [429, 429],
    [403, undefined],
  ])("failed %i: answer, the flag stays, no signin, status %s", async (status, expected) => {
    const f = await dev({ [D_TRIPS]: gate401(), [D_EXCHANGE]: markedResponse(status, "session") }, "offline");
    const e = (await rejection(f.api.trips.list())) as InstanceType<typeof ApiError>;
    expect(e.kind).toBe("http");
    expect(e.status).toBe(expected);
    expect(e.message).toBe(`Request failed: ${status}`);
    expect(f.connection.getConnectionState()).toBe("live");
    expect(f.states).not.toContain("signin_needed");
    expect(f.flags.isDeviceEnrolled()).toBe(true);
  });

  it("failed: an unmarked 404 from the exchange is a failure too, not a switched-off device (no status, G7)", async () => {
    const f = await dev({ [D_TRIPS]: gate401(), [D_EXCHANGE]: emptyResponse(404) });
    const e = (await rejection(f.api.trips.list())) as InstanceType<typeof ApiError>;
    expect(e.kind).toBe("http");
    expect(e.status).toBeUndefined();
    expect(e.message).toBe("Request failed: 404");
    expect(f.flags.isDeviceEnrolled()).toBe(true);
    expect(sentTo(f.fetchMock)).toEqual([D_TRIPS, D_EXCHANGE]);
  });

  it("the exchange rejects (no answer): network, No connection, unreachable for a read", async () => {
    const f = await dev({ [D_TRIPS]: gate401(), [D_EXCHANGE]: new TypeError("Failed to fetch") });
    const e = (await rejection(f.api.trips.list())) as InstanceType<typeof ApiError>;
    expect(e.kind).toBe("network");
    expect(e.message).toBe("No connection");
    expect(f.connection.getConnectionState()).toBe("offline");
    expect(f.flags.isDeviceEnrolled()).toBe(true);
  });

  it("the exchange rejects, a write or a quiet read: nothing reported", async () => {
    const f = await dev({ [D_POST]: gate401(), "GET /api/device/admin/users": gate401(), [D_EXCHANGE]: new TypeError("Failed to fetch") });
    await rejection(f.api.trips.create({ name: "Test Trip" }));
    await rejection(f.api.admin.listUsers());
    expect(f.states).toEqual([]);
  });

  it("the exchange stalls: timeout, No connection, unreachable for a read", async () => {
    vi.useFakeTimers();
    const f = await dev({ [D_TRIPS]: gate401(), [D_EXCHANGE]: hangUntilAborted });
    const p = rejection(f.api.trips.list());
    await vi.advanceTimersByTimeAsync(f.device.DEVICE_STALL_MS);
    const e = (await p) as InstanceType<typeof ApiError>;
    expect(e.kind).toBe("timeout");
    expect(e.message).toBe("No connection");
    expect(f.connection.getConnectionState()).toBe("offline");
  });

  it("the exchange waits for a lock that is not granted: timeout", async () => {
    vi.useFakeTimers();
    const f = await dev({ [D_TRIPS]: gate401() });
    const held = await (f.locks as NonNullable<typeof f.locks>).hold();
    const p = rejection(f.api.trips.list());
    await vi.advanceTimersByTimeAsync(f.device.LOCK_WAIT_MS);
    expect(((await p) as InstanceType<typeof ApiError>).kind).toBe("timeout");
    held.release();
  });

  it("a repeat refused after a newer exchange repeats once more, never a third time", async () => {
    const renewThen401: RouteAnswer = async () => {
      await dev1.device.exchange(dev1.flags.getDeviceExchangedAt());
      return gate401();
    };
    const dev1 = await dev({ [D_TRIPS]: [gate401(), renewThen401, ok([buildTrip()])], [D_EXCHANGE]: emptyResponse(200) });
    expect(await dev1.api.trips.list()).toEqual([buildTrip()]);
    expect(sentTo(dev1.fetchMock).filter((s) => s === D_TRIPS)).toHaveLength(3);
  });

  it("... and when the second repeat is refused after yet another exchange it is not repeated: refused", async () => {
    const renewThen401: RouteAnswer = async () => {
      await dev1.device.exchange(dev1.flags.getDeviceExchangedAt());
      return gate401();
    };
    const dev1 = await dev({ [D_TRIPS]: [gate401(), renewThen401, renewThen401, ok([])], [D_EXCHANGE]: emptyResponse(200) });
    const e = (await rejection(dev1.api.trips.list())) as InstanceType<typeof ApiError>;
    expect(e.kind).toBe("access_redirect");
    expect(sentTo(dev1.fetchMock).filter((s) => s === D_TRIPS)).toHaveLength(3);
    expect(dev1.flags.isDeviceEnrolled()).toBe(false);
    expect(dev1.connection.getConnectionState()).toBe("signin_needed");
  });

  // Amended (TDD 10.4a G1): the 7-day rule is gone; a refused repeat never pauses enrolling.
  it("a gate 401 with noExchange (a repeat refused again, nothing renewed since): the flag goes, enrolling is not paused", async () => {
    const f = await dev({ [D_TRIPS]: gate401(), [D_EXCHANGE]: emptyResponse(200) }, "live", { enrolledAgoMs: DAY_MS });
    const e = (await rejection(f.api.trips.list())) as InstanceType<typeof ApiError>;
    expect(e.kind).toBe("access_redirect");
    expect(f.connection.getConnectionState()).toBe("signin_needed");
    expect(sentTo(f.fetchMock)).toEqual([D_TRIPS, D_EXCHANGE, D_TRIPS]);
    expect(f.flags.isDeviceEnrolled()).toBe(false);
    expect(f.flags.getDeviceEnrollAfter()).toBeNull();
  });

  it("... enrolled 8 days ago: the flag goes and enrolling is not paused", async () => {
    const f = await dev({ [D_TRIPS]: gate401(), [D_EXCHANGE]: emptyResponse(200) }, "live", { enrolledAgoMs: 8 * DAY_MS });
    await rejection(f.api.trips.list());
    expect(f.flags.isDeviceEnrolled()).toBe(false);
    expect(f.flags.getDeviceEnrollAfter()).toBeNull();
  });

  it("an unmarked 401: an http 401 as before, answer, no exchange, no repeat (a read and a write)", async () => {
    const f = await dev({ [D_TRIPS]: emptyResponse(401), [D_POST]: emptyResponse(401) }, "offline");
    const e = (await rejection(f.api.trips.list())) as InstanceType<typeof ApiError>;
    expect(e.kind).toBe("http");
    expect(e.status).toBe(401);
    expect(f.connection.getConnectionState()).toBe("live");
    const w = (await rejection(f.api.trips.create({ name: "Test Trip" }))) as InstanceType<typeof ApiError>;
    expect(w.status).toBe(401);
    expect(sentTo(f.fetchMock)).toEqual([D_TRIPS, D_POST]);
    expect(f.flags.isDeviceEnrolled()).toBe(true);
  });

  it("an unmarked 404: passed on, answer, the flag stays, no exchange, no repeat", async () => {
    const f = await dev({ "GET /api/device/trips/fx-a": jsonResponse({ error: "Trip not found" }, 404) });
    const e = (await rejection(f.api.trips.get("fx-a"))) as InstanceType<typeof ApiError>;
    expect(e.status).toBe(404);
    expect(e.message).toBe("Trip not found");
    expect(sentTo(f.fetchMock)).toEqual(["GET /api/device/trips/fx-a"]);
    expect(f.flags.isDeviceEnrolled()).toBe(true);
  });

  it("a marked 404 that is not `off` (not-allowed) is passed on too: no repeat, the flag stays", async () => {
    const f = await dev({ [D_TRIPS]: markedResponse(404, "not-allowed") });
    const e = (await rejection(f.api.trips.list())) as InstanceType<typeof ApiError>;
    expect(e.status).toBe(404);
    expect(sentTo(f.fetchMock)).toEqual([D_TRIPS]);
    expect(f.flags.isDeviceEnrolled()).toBe(true);
  });

  it("404 with X-Trips-Device: off (switched off): the flag removed, one repeat on Access (a write keeps its body)", async () => {
    const f = await dev({ [D_POST]: markedResponse(404, "off"), [A_POST]: ok(buildTrip(), 201) });
    await f.api.trips.create({ name: "Renamed Test Trip" });
    expect(sentTo(f.fetchMock)).toEqual([D_POST, A_POST]);
    expect(f.flags.isDeviceEnrolled()).toBe(false);
    expect(fetchCall(f.fetchMock, 1).init?.body).toBe(JSON.stringify({ name: "Renamed Test Trip" }));
  });

  it("an opaque redirect on the device entrance: the flag removed, one repeat on Access; a second redirect is signin", async () => {
    const f = await dev({ [D_TRIPS]: () => opaqueRedirect(), [A_TRIPS]: ok([buildTrip()]) });
    expect(await f.api.trips.list()).toEqual([buildTrip()]);
    expect(sentTo(f.fetchMock)).toEqual([D_TRIPS, A_TRIPS]);
    expect(f.flags.isDeviceEnrolled()).toBe(false);

    const g = await dev({ [D_TRIPS]: () => opaqueRedirect(), [A_TRIPS]: () => opaqueRedirect() });
    const e = (await rejection(g.api.trips.list())) as InstanceType<typeof ApiError>;
    expect(e.kind).toBe("access_redirect");
    expect(g.connection.getConnectionState()).toBe("signin_needed");
    expect(sentTo(g.fetchMock)).toEqual([D_TRIPS, A_TRIPS]);
  });
});

describe("one exchange for many refused requests (H2)", () => {
  /** n reads sent before any answer; their gate 401s are released by the test. */
  async function manyRefused(n: number, exchangeAnswer: RouteAnswer) {
    const gates = Array.from({ length: n }, () => deferred<Response>());
    const answers: RouteAnswer[] = gates.map((g) => () => g.promise);
    answers.push(ok([buildTrip()]));
    const f = await dev({ [D_TRIPS]: answers, [D_EXCHANGE]: exchangeAnswer });
    const calls = Array.from({ length: n }, () => f.api.trips.list());
    await flush();
    expect(sentTo(f.fetchMock)).toHaveLength(n);
    return { f, gates, calls };
  }

  it.each([
    ["the counter kept", false],
    ["the counter lost (only the generation can tell)", true],
  ])("four gate 401s that arrive after the first exchange has settled make exactly one exchange, %s", async (_n, loseCounter) => {
    const { f, gates, calls } = await manyRefused(4, emptyResponse(200));
    gates[0].resolve(gate401());
    expect(await calls[0]).toEqual([buildTrip()]);
    if (loseCounter) localStorage.removeItem("device_exchanged_at");
    for (const g of gates.slice(1)) g.resolve(gate401());
    for (const c of calls.slice(1)) expect(await c).toEqual([buildTrip()]);
    expect(sentTo(f.fetchMock).filter((s) => s === D_EXCHANGE)).toHaveLength(1);
    expect(sentTo(f.fetchMock).filter((s) => s === D_TRIPS)).toHaveLength(8);
  });

  it("three concurrent gate 401s make one exchange", async () => {
    const hold = deferred<Response>();
    const { f, gates, calls } = await manyRefused(3, () => hold.promise);
    for (const g of gates) g.resolve(gate401());
    await flush(50);
    hold.resolve(emptyResponse(200));
    for (const c of calls) expect(await c).toEqual([buildTrip()]);
    expect(sentTo(f.fetchMock).filter((s) => s === D_EXCHANGE)).toHaveLength(1);
  });

  it("a renewal by another window after the requests were sent (device_exchanged_at greater) makes no exchange request", async () => {
    const gate = deferred<Response>();
    const f = await dev({ [D_TRIPS]: [() => gate.promise, ok([])], [D_EXCHANGE]: emptyResponse(200) });
    const p = f.api.trips.list();
    await flush();
    f.flags.bumpDeviceExchangedAt(); // another window renewed after this request left
    gate.resolve(gate401());
    expect(await p).toEqual([]);
    expect(sentTo(f.fetchMock)).toEqual([D_TRIPS, D_TRIPS]);
  });
});

describe("send order and tickets (correctness re-review N4)", () => {
  it("a read waiting behind a running exchange does not time out while it waits, and is not sent before it settles", async () => {
    vi.useFakeTimers();
    const exchangeGate = deferred<Response>();
    const f = await dev({ [D_EXCHANGE]: () => exchangeGate.promise, [D_TRIPS]: ok([buildTrip()]) });
    void f.device.exchange(0).catch(() => undefined);
    await flush();
    const read = observeApi(f.api.trips.list());
    await vi.advanceTimersByTimeAsync(READ_TIMEOUT_MS * 3);
    expect(read.state()).toBeNull();
    expect(sentTo(f.fetchMock)).toEqual([D_EXCHANGE]);
    exchangeGate.resolve(emptyResponse(200));
    expect(await read.done).toEqual({ ok: true, value: [buildTrip()] });
    expect(sentTo(f.fetchMock)).toEqual([D_EXCHANGE, D_TRIPS]);
  });

  it("... and once sent, the read has its own full stall limit", async () => {
    vi.useFakeTimers();
    const exchangeGate = deferred<Response>();
    const f = await dev({ [D_EXCHANGE]: () => exchangeGate.promise, [D_TRIPS]: hangUntilAborted });
    void f.device.exchange(0).catch(() => undefined);
    await flush();
    const read = observeApi(f.api.trips.list());
    await vi.advanceTimersByTimeAsync(READ_TIMEOUT_MS * 2);
    exchangeGate.resolve(emptyResponse(200));
    await flush();
    await vi.advanceTimersByTimeAsync(READ_TIMEOUT_MS - 1);
    expect(read.state()).toBeNull();
    await vi.advanceTimersByTimeAsync(1);
    const r = await read.done;
    expect(r.ok).toBe(false);
    expect((!r.ok && (r.error as InstanceType<typeof ApiError>).kind) || "").toBe("timeout");
  });

  it("the exchange's outcome is reported with its own ticket: a failure after a newer request answered still counts", async () => {
    const gate = deferred<Response>();
    const f = await dev({
      [D_TRIPS]: () => gate.promise,
      [D_EXCHANGE]: emptyResponse(503),
      "GET /api/auth/invite/fx-t": ok({ tripName: "T", inviterName: "I", role: "viewer", expiresAt: "2026-01-01" }),
    });
    const read = rejection(f.api.trips.list()); // ticket 1, sent
    await flush();
    await f.api.invitesApi.getInfo("fx-t"); // a later ticket, answered: the state is live and answerTicket is 2
    gate.resolve(gate401()); // the 401 arrives, the exchange starts (a newer ticket) and fails with 503
    const e = (await read) as InstanceType<typeof ApiError>;
    expect(e.status).toBe(503);
    expect(f.connection.getConnectionState()).toBe("offline");
  });
});

describe("account.resolveIdentity (TDD 10.3)", () => {
  const noEnroll = (f: Dev) => expect(sentTo(f.fetchMock)).not.toContain(A_ENROLL);

  it("device success: the device answer, one request, no Access request", async () => {
    const f = await dev({ [D_ME]: ok(buildMe({ id: "u-9" })) }, "live", { deviceUser: "u-9" });
    expect((await f.api.account.resolveIdentity()).id).toBe("u-9");
    expect(sentTo(f.fetchMock)).toEqual([D_ME]);
    expect(sentHeaders(f.fetchMock)["X-Trips-Client"]).toBe("pwa");
    noEnroll(f);
  });

  it("not enrolled: the Access entrance alone", async () => {
    const f = await dev({ [A_ME]: ok(buildMe()) }, "live", { enrolled: false });
    await f.api.account.resolveIdentity();
    expect(sentTo(f.fetchMock)).toEqual([A_ME]);
  });

  it("refused, then Access success: the person, no signin ever reported, the flag gone", async () => {
    const f = await dev({ [D_ME]: gate401(), [D_EXCHANGE]: gate401(), [A_ME]: ok(buildMe({ id: "u-2" })) });
    expect((await f.api.account.resolveIdentity()).id).toBe("u-2");
    expect(sentTo(f.fetchMock)).toEqual([D_ME, D_EXCHANGE, A_ME]);
    expect(f.states).not.toContain("signin_needed");
    expect(f.flags.isDeviceEnrolled()).toBe(false);
    noEnroll(f);
  });

  it("refused, then an Access redirect: access_redirect and signin_needed", async () => {
    const f = await dev({ [D_ME]: gate401(), [D_EXCHANGE]: gate401(), [A_ME]: () => opaqueRedirect() });
    const e = (await rejection(f.api.account.resolveIdentity())) as InstanceType<typeof ApiError>;
    expect(e.kind).toBe("access_redirect");
    expect(f.connection.getConnectionState()).toBe("signin_needed");
    expect(f.flags.isDeviceEnrolled()).toBe(false);
  });

  it("refused, then an Access http 401 or 404: thrown, so only Access can reach no_access", async () => {
    for (const status of [401, 404]) {
      localStorage.clear();
      const f = await dev({ [D_ME]: gate401(), [D_EXCHANGE]: gate401(), [A_ME]: emptyResponse(status) });
      const e = (await rejection(f.api.account.resolveIdentity())) as InstanceType<typeof ApiError>;
      expect(e.kind).toBe("http");
      expect(e.status).toBe(status);
    }
  });

  it("an unmarked 404 from the device entrance: falls through to Access and removes the flag", async () => {
    const f = await dev({ [D_ME]: emptyResponse(404), [A_ME]: ok(buildMe({ id: "u-3" })) });
    expect((await f.api.account.resolveIdentity()).id).toBe("u-3");
    expect(sentTo(f.fetchMock)).toEqual([D_ME, A_ME]);
    expect(f.flags.isDeviceEnrolled()).toBe(false);
    noEnroll(f);
  });

  it("... and then an Access 404 is what reaches the caller, never the device's", async () => {
    const f = await dev({ [D_ME]: emptyResponse(404), [A_ME]: emptyResponse(404) });
    const e = (await rejection(f.api.account.resolveIdentity())) as InstanceType<typeof ApiError>;
    expect(e.status).toBe(404);
    expect(sentTo(f.fetchMock)).toEqual([D_ME, A_ME]);
  });

  // Amended (TDD 10.4a G3): a 403 removes the flag and falls through; a 429 is thrown with the flag kept.
  it("403 from the device entrance falls through to Access; the flag is removed", async () => {
    const f = await dev({ [D_ME]: markedResponse(403, "client"), [A_ME]: ok(buildMe({ id: "u-4" })) });
    expect((await f.api.account.resolveIdentity()).id).toBe("u-4");
    expect(sentTo(f.fetchMock)).toEqual([D_ME, A_ME]);
    expect(f.flags.isDeviceEnrolled()).toBe(false);
  });

  it("429 from the device entrance is thrown with its status, no Access request; the flag stays", async () => {
    const f = await dev({ [D_ME]: markedResponse(429, "client"), [A_ME]: ok(buildMe({ id: "u-4" })) });
    const e = (await rejection(f.api.account.resolveIdentity())) as InstanceType<typeof ApiError>;
    expect(e.kind).toBe("http");
    expect(e.status).toBe(429);
    expect(sentTo(f.fetchMock)).toEqual([D_ME]);
    expect(f.flags.isDeviceEnrolled()).toBe(true);
  });

  it("a switched-off device entrance: the request itself repeats on Access", async () => {
    const f = await dev({ [D_ME]: markedResponse(404, "off"), [A_ME]: ok(buildMe({ id: "u-5" })) });
    expect((await f.api.account.resolveIdentity()).id).toBe("u-5");
    expect(sentTo(f.fetchMock)).toEqual([D_ME, A_ME]);
    expect(f.flags.isDeviceEnrolled()).toBe(false);
  });

  it("5xx is thrown, with no Access request", async () => {
    const f = await dev({ [D_ME]: emptyResponse(502), [A_ME]: ok(buildMe()) });
    const e = (await rejection(f.api.account.resolveIdentity())) as InstanceType<typeof ApiError>;
    expect(e.status).toBe(502);
    expect(sentTo(f.fetchMock)).toEqual([D_ME]);
    expect(f.flags.isDeviceEnrolled()).toBe(true);
  });

  it("no answer is thrown as network, with no Access request", async () => {
    const f = await dev({ [D_ME]: new TypeError("Failed to fetch"), [A_ME]: ok(buildMe()) });
    const e = (await rejection(f.api.account.resolveIdentity())) as InstanceType<typeof ApiError>;
    expect(e.kind).toBe("network");
    expect(sentTo(f.fetchMock)).toEqual([D_ME]);
    expect(f.connection.getConnectionState()).toBe("offline");
  });

  it("a timeout is thrown as timeout, with no Access request", async () => {
    vi.useFakeTimers();
    const f = await dev({ [D_ME]: hangUntilAborted, [A_ME]: ok(buildMe()) });
    const p = rejection(f.api.account.resolveIdentity());
    await vi.advanceTimersByTimeAsync(READ_TIMEOUT_MS);
    expect(((await p) as InstanceType<typeof ApiError>).kind).toBe("timeout");
    expect(sentTo(f.fetchMock)).toEqual([D_ME]);
  });

  it("an exchange that gets no answer during it is thrown, with no Access request", async () => {
    const f = await dev({ [D_ME]: gate401(), [D_EXCHANGE]: new TypeError("Failed to fetch"), [A_ME]: ok(buildMe()) });
    const e = (await rejection(f.api.account.resolveIdentity())) as InstanceType<typeof ApiError>;
    expect(e.kind).toBe("network");
    expect(sentTo(f.fetchMock)).toEqual([D_ME, D_EXCHANGE]);
  });

  it("a tab never touches the device entrance, even with the flag set", async () => {
    const f = await dev({ [A_ME]: ok(buildMe({ id: "u-6" })) }, "live", { installed: false });
    expect((await f.api.account.resolveIdentity()).id).toBe("u-6");
    expect(sentTo(f.fetchMock)).toEqual([A_ME]);
  });

  it("never enrolls: no POST to /api/auth/device in any path", async () => {
    for (const routes of [
      { [A_ME]: ok(buildMe()) },
      { [D_ME]: ok(buildMe()) },
      { [D_ME]: gate401(), [D_EXCHANGE]: gate401(), [A_ME]: ok(buildMe()) },
    ] as DRoutes[]) {
      localStorage.clear();
      const f = await dev(routes, "live", { enrolled: D_ME in routes, deviceUser: "user-1" });
      await f.api.account.resolveIdentity();
      noEnroll(f);
    }
  });
});

// ---------------------------------------------------------------------------
// Phase 2 review amendments (TDD 10.4a): G2, G3, G6, G8, and the gaps of correctness finding 9 and
// security L7 (the exchange-rejection ticket, the tab forcing in request()).
// ---------------------------------------------------------------------------

const D_LOGOUT = "POST /api/device/session/logout";

describe("resolveIdentity: the device's user is checked (G2)", () => {
  it("a device 200 for the stored device_user is the answer, with no Access request and no logout", async () => {
    const f = await dev({ [D_ME]: ok(buildMe({ id: "u-1" })), [A_ME]: ok(buildMe({ id: "u-2" })) }, "live", { deviceUser: "u-1" });
    expect((await f.api.account.resolveIdentity()).id).toBe("u-1");
    await flush();
    expect(sentTo(f.fetchMock)).toEqual([D_ME]);
    expect(f.flags.isDeviceEnrolled()).toBe(true);
    expect(f.flags.getDeviceUser()).toBe("u-1");
  });

  it("a device 200 for another id ends the device (logout) and returns the Access answer", async () => {
    const f = await dev(
      { [D_ME]: ok(buildMe({ id: "u-planted" })), [D_LOGOUT]: emptyResponse(204), [A_ME]: ok(buildMe({ id: "u-1" })) },
      "live",
      { deviceUser: "u-1" },
    );
    expect((await f.api.account.resolveIdentity()).id).toBe("u-1");
    await vi.waitFor(() => expect(sentTo(f.fetchMock)).toContain(D_LOGOUT));
    expect(sentTo(f.fetchMock).filter((s) => s === A_ME)).toHaveLength(1);
    expect(sentTo(f.fetchMock)[0]).toBe(D_ME);
    expect(f.flags.isDeviceEnrolled()).toBe(false);
    expect(f.flags.getDeviceUser()).toBeNull();
  });

  it("a device 200 while the flag is set but device_user is missing behaves the same: logout, then the Access answer", async () => {
    const f = await dev({ [D_ME]: ok(buildMe({ id: "u-1" })), [D_LOGOUT]: emptyResponse(204), [A_ME]: ok(buildMe({ id: "u-1" })) });
    expect(f.flags.getDeviceUser()).toBeNull();
    expect((await f.api.account.resolveIdentity()).id).toBe("u-1");
    await vi.waitFor(() => expect(sentTo(f.fetchMock)).toContain(D_LOGOUT));
    expect(sentTo(f.fetchMock).filter((s) => s === A_ME)).toHaveLength(1);
    expect(f.flags.isDeviceEnrolled()).toBe(false);
  });

  it("the logout's failure does not reach the caller: a logout with no answer still returns the Access answer", async () => {
    const f = await dev(
      { [D_ME]: ok(buildMe({ id: "u-planted" })), [D_LOGOUT]: new TypeError("Failed to fetch"), [A_ME]: ok(buildMe({ id: "u-1" })) },
      "live",
      { deviceUser: "u-1" },
    );
    expect((await f.api.account.resolveIdentity()).id).toBe("u-1");
    await vi.waitFor(() => expect(f.flags.isDeviceEndPending()).toBe(true));
  });
});

describe("resolveIdentity: which device answers fall through (G3)", () => {
  const cleared: Array<[string, DRoutes]> = [
    ["a 403", { [D_ME]: markedResponse(403, "client") }],
    ["an unmarked 404", { [D_ME]: emptyResponse(404) }],
    ["a 404 marked not-allowed", { [D_ME]: markedResponse(404, "not-allowed") }],
    ["an unmarked 401", { [D_ME]: emptyResponse(401) }],
    ["a failed exchange's 403 (no status, G7)", { [D_ME]: gate401(), [D_EXCHANGE]: markedResponse(403, "client") }],
    ["a failed exchange's unmarked 404 (no status, G7)", { [D_ME]: gate401(), [D_EXCHANGE]: emptyResponse(404) }],
  ];

  it.each(cleared)("%s: the flag and device_user removed, falls through to one Access request", async (_n, routes) => {
    const f = await dev({ ...routes, [A_ME]: ok(buildMe({ id: "u-7" })) }, "live", { deviceUser: "u-1" });
    expect((await f.api.account.resolveIdentity()).id).toBe("u-7");
    expect(sentTo(f.fetchMock).filter((s) => s === A_ME)).toHaveLength(1);
    expect(sentTo(f.fetchMock).at(-1)).toBe(A_ME);
    expect(f.flags.isDeviceEnrolled()).toBe(false);
    expect(f.flags.getDeviceUser()).toBeNull();
    expect(f.states).not.toContain("signin_needed");
  });

  const thrown: Array<[string, DRoutes, (e: InstanceType<typeof ApiError>) => void]> = [
    ["a 429", { [D_ME]: markedResponse(429, "client") }, (e) => expect([e.kind, e.status]).toEqual(["http", 429])],
    ["a 500", { [D_ME]: emptyResponse(500) }, (e) => expect([e.kind, e.status]).toEqual(["http", 500])],
    ["no answer", { [D_ME]: new TypeError("Failed to fetch") }, (e) => expect(e.kind).toBe("network")],
    ["a failed exchange's 429", { [D_ME]: gate401(), [D_EXCHANGE]: markedResponse(429, "session") }, (e) => expect([e.kind, e.status]).toEqual(["http", 429])],
    ["a failed exchange's 503", { [D_ME]: gate401(), [D_EXCHANGE]: emptyResponse(503) }, (e) => expect([e.kind, e.status]).toEqual(["http", 503])],
  ];

  it.each(thrown)("%s: thrown as it is, the flag kept, no Access request", async (_n, routes, check) => {
    const f = await dev({ ...routes, [A_ME]: ok(buildMe()) }, "live", { deviceUser: "u-1" });
    const e = (await rejection(f.api.account.resolveIdentity())) as InstanceType<typeof ApiError>;
    check(e);
    expect(sentTo(f.fetchMock)).not.toContain(A_ME);
    expect(f.flags.isDeviceEnrolled()).toBe(true);
    expect(f.flags.getDeviceUser()).toBe("u-1");
  });

  it("a timeout: thrown as timeout, the flag kept, no Access request", async () => {
    vi.useFakeTimers();
    const f = await dev({ [D_ME]: hangUntilAborted, [A_ME]: ok(buildMe()) }, "live", { deviceUser: "u-1" });
    const p = rejection(f.api.account.resolveIdentity());
    await vi.advanceTimersByTimeAsync(READ_TIMEOUT_MS);
    expect(((await p) as InstanceType<typeof ApiError>).kind).toBe("timeout");
    expect(sentTo(f.fetchMock)).toEqual([D_ME]);
    expect(f.flags.isDeviceEnrolled()).toBe(true);
  });

  // Every device-entrance answer, with an Access entrance that answers 200: none may come out of
  // resolveIdentity as an http 401 or 404, the only errors startSession turns into no_access (M1).
  const everyDeviceAnswer: Array<[string, DRoutes]> = [
    ...cleared,
    ["a gate 401 then a refused exchange", { [D_ME]: gate401(), [D_EXCHANGE]: gate401() }],
    ["a gate 401 then a no-token exchange 401", { [D_ME]: gate401(), [D_EXCHANGE]: markedResponse(401, "no-token") }],
    ["a gate 401 then a renewed exchange and a 404 repeat", { [D_ME]: [gate401(), emptyResponse(404)], [D_EXCHANGE]: emptyResponse(200) }],
    ["a gate 401 then a renewed exchange and an unmarked 401 repeat", { [D_ME]: [gate401(), emptyResponse(401)], [D_EXCHANGE]: emptyResponse(200) }],
    ["a 429", { [D_ME]: markedResponse(429, "client") }],
    ["a 500", { [D_ME]: emptyResponse(500) }],
    ["no answer", { [D_ME]: new TypeError("Failed to fetch") }],
  ];

  it.each(everyDeviceAnswer)("%s never comes out as an http 401 or 404, so startSession never says no_access", async (_n, routes) => {
    const f = await dev({ ...routes, [A_ME]: ok(buildMe({ id: "u-7" })) }, "live", { deviceUser: "u-1" });
    const r = await f.api.account.resolveIdentity().then(
      (me) => ({ ok: true as const, me }),
      (e: unknown) => ({ ok: false as const, e: e as InstanceType<typeof ApiError> }),
    );
    if (r.ok) expect(r.me.id).toBe("u-7");
    else expect(r.e.kind === "http" && (r.e.status === 401 || r.e.status === 404)).toBe(false);

    // The same answers through startSession (a fresh flag, same routes): never no_access.
    localStorage.clear();
    const g = await dev({ ...routes, [A_ME]: ok(buildMe({ id: "u-7" })) }, "live", { deviceUser: "u-1" });
    const session = await import("../src/lib/offline/session");
    const start = await session.startSession({ installed: true, getMe: g.api.account.resolveIdentity, now: () => new Date() });
    expect(start.kind).not.toBe("no_access");
  });
});

describe("no device repeat after the flag changed (G6)", () => {
  it("renewed, but another window enrolled afresh while the exchange ran: no repeat, refused", async () => {
    const f = await dev({
      [D_TRIPS]: [gate401(), ok([])],
      [D_EXCHANGE]: () => {
        f.flags.setDeviceEnrolled(new Date(Date.now() - 1234).toISOString());
        return emptyResponse(200);
      },
    });
    const e = (await rejection(f.api.trips.list())) as InstanceType<typeof ApiError>;
    expect(e.kind).toBe("access_redirect");
    expect(sentTo(f.fetchMock)).toEqual([D_TRIPS, D_EXCHANGE]);
    expect(f.connection.getConnectionState()).toBe("signin_needed");
  });

  it("renewed, but a sign-out (the ending mark) began while the exchange ran: no repeat, refused", async () => {
    const logout = deferred<Response>();
    let ending: Promise<unknown> | undefined;
    const f = await dev({
      [D_TRIPS]: [gate401(), ok([])],
      [D_LOGOUT]: () => logout.promise,
      [D_EXCHANGE]: () => {
        // endDevice removes the flag at once; put the same value back so only the ending mark differs.
        const flag = f.flags.getDeviceEnrolled() as string;
        ending = f.device.endDevice().catch(() => undefined);
        f.flags.setDeviceEnrolled(flag);
        return emptyResponse(200);
      },
    });
    const e = (await rejection(f.api.trips.list())) as InstanceType<typeof ApiError>;
    expect(e.kind).toBe("access_redirect");
    expect(sentTo(f.fetchMock).filter((s) => s === D_TRIPS)).toHaveLength(1);
    logout.resolve(emptyResponse(204));
    await ending;
    expect(sentTo(f.fetchMock)).toEqual([D_TRIPS, D_EXCHANGE, D_LOGOUT]);
  });

  it("generation moved, but another window enrolled afresh meanwhile: no repeat, refused", async () => {
    const f = await dev({
      [D_TRIPS]: [
        async () => {
          await f.device.exchange(f.flags.getDeviceExchangedAt());
          localStorage.removeItem("device_exchanged_at");
          f.flags.setDeviceEnrolled(new Date(Date.now() - 1234).toISOString());
          return gate401();
        },
        ok([]),
      ],
      [D_EXCHANGE]: emptyResponse(200),
    });
    const e = (await rejection(f.api.trips.list())) as InstanceType<typeof ApiError>;
    expect(e.kind).toBe("access_redirect");
    expect(sentTo(f.fetchMock)).toEqual([D_TRIPS, D_EXCHANGE]);
  });

  it("generation moved, but a sign-out (the ending mark) began meanwhile: no repeat, refused", async () => {
    let ending: Promise<unknown> | undefined;
    let held: { release: () => void } | undefined;
    const f = await dev({
      [D_TRIPS]: [
        async () => {
          await f.device.exchange(f.flags.getDeviceExchangedAt());
          localStorage.removeItem("device_exchanged_at");
          // Another window holds the lock, so the sign-out waits for it with its ending mark set and
          // cannot clear the flag again inside the lock: only the ending mark differs from the send.
          held = await (f.locks as NonNullable<typeof f.locks>).hold();
          const flag = f.flags.getDeviceEnrolled() as string;
          ending = f.device.endDevice().catch(() => undefined);
          f.flags.setDeviceEnrolled(flag);
          return gate401();
        },
        ok([]),
      ],
      [D_EXCHANGE]: emptyResponse(200),
      [D_LOGOUT]: emptyResponse(204),
    });
    const e = (await rejection(f.api.trips.list())) as InstanceType<typeof ApiError>;
    expect(e.kind).toBe("access_redirect");
    expect(sentTo(f.fetchMock)).toEqual([D_TRIPS, D_EXCHANGE]);
    held?.release();
    await ending;
    expect(sentTo(f.fetchMock)).toEqual([D_TRIPS, D_EXCHANGE, D_LOGOUT]);
  });
});

describe("resolveIdentity asks the Access entrance once after a fallback (G8)", () => {
  const fallbacks: Array<[string, DRoutes]> = [
    ["a switched-off device entrance (marked 404)", { [D_ME]: markedResponse(404, "off") }],
    ["an opaque redirect on the device entrance", { [D_ME]: () => opaqueRedirect() }],
    ["an exchange answered off", { [D_ME]: gate401(), [D_EXCHANGE]: markedResponse(404, "off") }],
  ];

  it.each(fallbacks)("%s, then Access success: exactly one Access request, its answer returned", async (_n, routes) => {
    const f = await dev({ ...routes, [A_ME]: ok(buildMe({ id: "u-8" })) }, "live", { deviceUser: "u-1" });
    expect((await f.api.account.resolveIdentity()).id).toBe("u-8");
    await flush();
    expect(sentTo(f.fetchMock).filter((s) => s === A_ME)).toHaveLength(1);
    expect(sentTo(f.fetchMock)).not.toContain(D_LOGOUT);
  });

  it.each(fallbacks)("%s, then an Access redirect: exactly one Access request, access_redirect thrown", async (_n, routes) => {
    const f = await dev({ ...routes, [A_ME]: () => opaqueRedirect() }, "live", { deviceUser: "u-1" });
    const e = (await rejection(f.api.account.resolveIdentity())) as InstanceType<typeof ApiError>;
    expect(e.kind).toBe("access_redirect");
    expect(sentTo(f.fetchMock).filter((s) => s === A_ME)).toHaveLength(1);
  });

  it.each(fallbacks)("%s, then an Access 404: exactly one Access request, the Access 404 thrown", async (_n, routes) => {
    const f = await dev({ ...routes, [A_ME]: () => emptyResponse(404) }, "live", { deviceUser: "u-1" });
    const e = (await rejection(f.api.account.resolveIdentity())) as InstanceType<typeof ApiError>;
    expect([e.kind, e.status]).toEqual(["http", 404]);
    expect(sentTo(f.fetchMock).filter((s) => s === A_ME)).toHaveLength(1);
  });
});

describe("coverage gaps (correctness finding 9, security L7)", () => {
  it("an exchange with no answer reports unreachable with its own ticket: a newer request's answer does not hide it", async () => {
    const gate = deferred<Response>();
    const f = await dev({
      [D_TRIPS]: () => gate.promise,
      [D_EXCHANGE]: new TypeError("Failed to fetch"),
      "GET /api/auth/invite/fx-t": ok({ tripName: "T", inviterName: "I", role: "viewer", expiresAt: "2026-01-01" }),
    });
    const read = rejection(f.api.trips.list()); // the first ticket, sent
    await flush();
    await f.api.invitesApi.getInfo("fx-t"); // a later ticket, answered
    gate.resolve(gate401()); // the exchange starts with a newer ticket still, and gets no answer
    const e = (await read) as InstanceType<typeof ApiError>;
    expect(e.kind).toBe("network");
    expect(f.connection.getConnectionState()).toBe("offline");
  });

  it("a tab (INSTALLED false) with the flag set never uses the device entrance, even when asked for it", async () => {
    // A deviceSession whose currentMount always says "device": every wrapper and resolveIdentity then
    // ask request() for the device entrance, and only request()'s own tab rule keeps them on /api.
    vi.doMock("../src/lib/deviceSession", async (importOriginal) => {
      const actual = await importOriginal<typeof import("../src/lib/deviceSession")>();
      return { ...actual, currentMount: () => "device" as const };
    });
    try {
      const f = await dev(
        { [A_TRIPS]: ok([]), [A_POST]: ok(buildTrip(), 201), [A_ME]: ok(buildMe({ id: "u-1" })) },
        "live",
        { installed: false, deviceUser: "u-1" },
      );
      expect(f.device.currentMount()).toBe("device");
      await f.api.trips.list();
      await f.api.trips.create({ name: "Test Trip" });
      expect((await f.api.account.resolveIdentity()).id).toBe("u-1");
      expect(sentTo(f.fetchMock)).toEqual([A_TRIPS, A_POST, A_ME]);
      for (let i = 0; i < 3; i++) expect(sentHeaders(f.fetchMock, i)["X-Trips-Client"]).toBeUndefined();
    } finally {
      vi.doUnmock("../src/lib/deviceSession");
    }
  });
});

// ---------------------------------------------------------------------------
// Step-up calls (TDD 7.2, 10.2) and the client's path list (gap 6)
// ---------------------------------------------------------------------------

type ClientKind = "device" | "stepup" | "access";
/** Copied from `WEB_CLIENT_PATHS` in `api/test/device.mount.test.ts`: keep the two in step. */
const WEB_CLIENT_PATHS: ReadonlyArray<{ method: string; path: string; kind: ClientKind }> = [
  { method: "GET", path: "/trips", kind: "device" },
  { method: "GET", path: "/trips/{id}", kind: "device" },
  { method: "POST", path: "/trips", kind: "device" },
  { method: "PUT", path: "/trips/{id}", kind: "device" },
  { method: "DELETE", path: "/trips/{id}", kind: "device" },
  { method: "GET", path: "/trips/{id}/participants", kind: "device" },
  { method: "POST", path: "/trips/{id}/participants", kind: "device" },
  { method: "PUT", path: "/trips/{id}/participants/{id}", kind: "device" },
  { method: "DELETE", path: "/trips/{id}/participants/{id}", kind: "device" },
  { method: "GET", path: "/trips/{id}/itineraries", kind: "device" },
  { method: "GET", path: "/trips/{id}/itineraries/{id}", kind: "device" },
  { method: "POST", path: "/trips/{id}/itineraries", kind: "device" },
  { method: "PUT", path: "/trips/{id}/itineraries/{id}", kind: "device" },
  { method: "DELETE", path: "/trips/{id}/itineraries/{id}", kind: "device" },
  { method: "GET", path: "/trips/{id}/audit", kind: "device" },
  { method: "GET", path: "/trips/{id}/audit/{type}/{id}", kind: "device" },
  { method: "GET", path: "/trips/{id}/invites", kind: "device" },
  { method: "POST", path: "/trips/{id}/invites", kind: "stepup" },
  { method: "DELETE", path: "/trips/{id}/invites/{id}", kind: "device" },
  { method: "GET", path: "/auth/me", kind: "device" },
  { method: "PUT", path: "/auth/me", kind: "device" },
  { method: "POST", path: "/auth/me/link-token", kind: "stepup" },
  { method: "POST", path: "/auth/me/link-preview", kind: "stepup" },
  { method: "POST", path: "/auth/me/link", kind: "stepup" },
  { method: "DELETE", path: "/auth/me/emails/{id}", kind: "stepup" },
  { method: "PUT", path: "/auth/me/emails/{id}/primary", kind: "stepup" },
  { method: "GET", path: "/auth/me/grants", kind: "device" },
  { method: "DELETE", path: "/auth/me/grants/{id}", kind: "device" },
  { method: "GET", path: "/auth/me/devices", kind: "device" },
  { method: "DELETE", path: "/auth/me/devices/{id}", kind: "device" },
  { method: "GET", path: "/auth/users", kind: "device" },
  { method: "GET", path: "/auth/invite/{token}", kind: "access" },
  { method: "POST", path: "/auth/invite/{token}/accept", kind: "access" },
  { method: "GET", path: "/admin/users", kind: "device" },
  { method: "POST", path: "/admin/users", kind: "stepup" },
  { method: "PUT", path: "/admin/users/{id}", kind: "stepup" },
  { method: "DELETE", path: "/admin/users/{id}", kind: "stepup" },
  { method: "POST", path: "/admin/users/merge", kind: "stepup" },
  { method: "GET", path: "/admin/service-identities", kind: "device" },
  { method: "POST", path: "/admin/service-identities", kind: "stepup" },
  { method: "DELETE", path: "/admin/service-identities/{id}", kind: "stepup" },
  { method: "GET", path: "/admin/grants", kind: "device" },
  { method: "DELETE", path: "/admin/grants/{id}/{id}", kind: "device" },
  { method: "GET", path: "/admin/devices", kind: "device" },
  { method: "DELETE", path: "/admin/devices/{id}", kind: "device" },
  { method: "GET", path: "/admin/oauth-clients", kind: "device" },
  { method: "POST", path: "/admin/oauth-clients", kind: "stepup" },
  { method: "DELETE", path: "/admin/oauth-clients/{id}", kind: "stepup" },
  { method: "GET", path: "/admin/audit", kind: "device" },
];

const shape = (p: string) => p.replace(/\{[^}]*\}/g, "{}");
const A = "fx-a";
const B = "fx-b";
const C = "fx-c";

interface WrapperCase {
  /** `group.name`. */
  name: string;
  method: string;
  /** The list entry's path (with `{id}`). */
  path: string;
  call: (api: Api) => Promise<unknown>;
  /** Set when the wrapper deliberately differs from the list's kind for its path (`getAccessMe`). */
  kind?: ClientKind;
}

const WRAPPERS: WrapperCase[] = [
  { name: "trips.list", method: "GET", path: "/trips", call: (a) => a.trips.list() },
  { name: "trips.get", method: "GET", path: "/trips/{id}", call: (a) => a.trips.get(A) },
  { name: "trips.create", method: "POST", path: "/trips", call: (a) => a.trips.create({ name: "Test Trip" }) },
  { name: "trips.update", method: "PUT", path: "/trips/{id}", call: (a) => a.trips.update(A, { name: "Renamed" }) },
  { name: "trips.delete", method: "DELETE", path: "/trips/{id}", call: (a) => a.trips.delete(A) },
  { name: "participants.list", method: "GET", path: "/trips/{id}/participants", call: (a) => a.participants.list(A) },
  { name: "participants.create", method: "POST", path: "/trips/{id}/participants", call: (a) => a.participants.create(A, { name: "Test Person" }) },
  { name: "participants.update", method: "PUT", path: "/trips/{id}/participants/{id}", call: (a) => a.participants.update(A, B, { name: "Renamed" }) },
  { name: "participants.remove", method: "DELETE", path: "/trips/{id}/participants/{id}", call: (a) => a.participants.remove(A, B) },
  { name: "itineraries.list", method: "GET", path: "/trips/{id}/itineraries", call: (a) => a.itineraries.list(A) },
  { name: "itineraries.get", method: "GET", path: "/trips/{id}/itineraries/{id}", call: (a) => a.itineraries.get(A, B) },
  { name: "itineraries.create", method: "POST", path: "/trips/{id}/itineraries", call: (a) => a.itineraries.create(A, {}) },
  { name: "itineraries.update", method: "PUT", path: "/trips/{id}/itineraries/{id}", call: (a) => a.itineraries.update(A, B, {}) },
  { name: "itineraries.delete", method: "DELETE", path: "/trips/{id}/itineraries/{id}", call: (a) => a.itineraries.delete(A, B) },
  { name: "audit.trip", method: "GET", path: "/trips/{id}/audit", call: (a) => a.audit.trip(A) },
  { name: "audit.entity", method: "GET", path: "/trips/{id}/audit/{type}/{id}", call: (a) => a.audit.entity(A, B, C) },
  { name: "invitesApi.list", method: "GET", path: "/trips/{id}/invites", call: (a) => a.invitesApi.list(A) },
  // H1: the same route as `invitesApi.list` but sent to the Access entrance with the step-up rule. The path list is keyed by
  // method and path, so it has no second entry for this wrapper: `kind` overrides it, as for `getAccessMe`.
  { name: "invitesApi.listStepUp", method: "GET", path: "/trips/{id}/invites", call: (a) => a.invitesApi.listStepUp(A), kind: "stepup" },
  { name: "invitesApi.create", method: "POST", path: "/trips/{id}/invites", call: (a) => a.invitesApi.create(A, { name: "Test Guest" }) },
  { name: "invitesApi.revoke", method: "DELETE", path: "/trips/{id}/invites/{id}", call: (a) => a.invitesApi.revoke(A, B) },
  { name: "account.getMe", method: "GET", path: "/auth/me", call: (a) => a.account.getMe() },
  { name: "account.getAccessMe", method: "GET", path: "/auth/me", call: (a) => a.account.getAccessMe(), kind: "access" },
  { name: "account.updateProfile", method: "PUT", path: "/auth/me", call: (a) => a.account.updateProfile({ name: "Test User" }) },
  { name: "account.generateLinkToken", method: "POST", path: "/auth/me/link-token", call: (a) => a.account.generateLinkToken() },
  { name: "account.previewLinkToken", method: "POST", path: "/auth/me/link-preview", call: (a) => a.account.previewLinkToken("fx-t") },
  { name: "account.consumeLinkToken", method: "POST", path: "/auth/me/link", call: (a) => a.account.consumeLinkToken("fx-t") },
  { name: "account.removeEmail", method: "DELETE", path: "/auth/me/emails/{id}", call: (a) => a.account.removeEmail(A) },
  { name: "account.setPrimaryEmail", method: "PUT", path: "/auth/me/emails/{id}/primary", call: (a) => a.account.setPrimaryEmail(A) },
  { name: "account.listGrants", method: "GET", path: "/auth/me/grants", call: (a) => a.account.listGrants() },
  { name: "account.revokeGrant", method: "DELETE", path: "/auth/me/grants/{id}", call: (a) => a.account.revokeGrant(A) },
  { name: "account.listDevices", method: "GET", path: "/auth/me/devices", call: (a) => a.account.listDevices() },
  { name: "account.revokeDevice", method: "DELETE", path: "/auth/me/devices/{id}", call: (a) => a.account.revokeDevice(A) },
  { name: "usersApi.list", method: "GET", path: "/auth/users", call: (a) => a.usersApi.list() },
  { name: "invitesApi.getInfo", method: "GET", path: "/auth/invite/{token}", call: (a) => a.invitesApi.getInfo("fx-t") },
  { name: "invitesApi.accept", method: "POST", path: "/auth/invite/{token}/accept", call: (a) => a.invitesApi.accept("fx-t") },
  { name: "admin.listUsers", method: "GET", path: "/admin/users", call: (a) => a.admin.listUsers() },
  { name: "admin.createUser", method: "POST", path: "/admin/users", call: (a) => a.admin.createUser({ email: "x@example.test", name: "X" }) },
  { name: "admin.updateUser", method: "PUT", path: "/admin/users/{id}", call: (a) => a.admin.updateUser(A, { name: "X" }) },
  { name: "admin.deleteUser", method: "DELETE", path: "/admin/users/{id}", call: (a) => a.admin.deleteUser(A) },
  { name: "admin.mergeUsers", method: "POST", path: "/admin/users/merge", call: (a) => a.admin.mergeUsers(A, B) },
  { name: "admin.listServiceIdentities", method: "GET", path: "/admin/service-identities", call: (a) => a.admin.listServiceIdentities() },
  { name: "admin.createServiceIdentity", method: "POST", path: "/admin/service-identities", call: (a) => a.admin.createServiceIdentity({ cfAccessSubject: "s", commonName: "c", userId: A }) },
  { name: "admin.deleteServiceIdentity", method: "DELETE", path: "/admin/service-identities/{id}", call: (a) => a.admin.deleteServiceIdentity(A) },
  { name: "admin.listGrants", method: "GET", path: "/admin/grants", call: (a) => a.admin.listGrants() },
  { name: "admin.revokeGrant", method: "DELETE", path: "/admin/grants/{id}/{id}", call: (a) => a.admin.revokeGrant(A, B) },
  { name: "admin.listDevices", method: "GET", path: "/admin/devices", call: (a) => a.admin.listDevices() },
  { name: "admin.revokeDevice", method: "DELETE", path: "/admin/devices/{id}", call: (a) => a.admin.revokeDevice(A) },
  { name: "admin.listOAuthClients", method: "GET", path: "/admin/oauth-clients", call: (a) => a.admin.listOAuthClients() },
  { name: "admin.createOAuthClient", method: "POST", path: "/admin/oauth-clients", call: (a) => a.admin.createOAuthClient({ clientName: "App", redirectUris: ["https://app.example.test/cb"] } as never) },
  { name: "admin.deleteOAuthClient", method: "DELETE", path: "/admin/oauth-clients/{id}", call: (a) => a.admin.deleteOAuthClient(A) },
  { name: "admin.audit", method: "GET", path: "/admin/audit", call: (a) => a.admin.audit() },
];

/** Wrappers that are not one request to one listed path. */
const NOT_A_PATH_WRAPPER = new Set(["account.resolveIdentity"]);

function entryFor(w: WrapperCase) {
  return WEB_CLIENT_PATHS.find((e) => e.method === w.method && shape(e.path) === shape(w.path));
}

/** The pathname a request was sent to, after the entrance prefix, with the fake ids as `{}`. */
function splitUrl(url: string): { mount: "device" | "access"; path: string } {
  const pathname = url.split("?")[0];
  const mount = pathname.startsWith("/api/device/") ? "device" : "access";
  const rest = pathname.slice(mount === "device" ? "/api/device".length : "/api".length);
  return { mount, path: rest.replace(/\/fx-[a-z]+/g, "/{}") };
}

function anyFetch(): FetchMock {
  return vi.fn<typeof fetch>(async () => jsonResponse({}));
}

describe("the client's path list against the allow-list (gap 6)", () => {
  it("every entry of the list is called by exactly one wrapper of this table, and the other way round", () => {
    for (const e of WEB_CLIENT_PATHS) {
      const hits = WRAPPERS.filter((w) => w.method === e.method && shape(w.path) === shape(e.path) && w.kind === undefined);
      expect(hits.length, `${e.method} ${e.path}`).toBe(1);
    }
    for (const w of WRAPPERS) expect(entryFor(w), w.name).toBeDefined();
  });

  it("every wrapper the module exports is in the table: a new one that is not on the list fails", async () => {
    const f = await freshDevice();
    const found: string[] = [];
    for (const [group, value] of Object.entries(f.api)) {
      if (typeof value !== "object" || value === null) continue;
      for (const [name, fn] of Object.entries(value)) if (typeof fn === "function") found.push(`${group}.${name}`);
    }
    const known = new Set([...WRAPPERS.map((w) => w.name), ...NOT_A_PATH_WRAPPER]);
    expect(found.filter((n) => !known.has(n))).toEqual([]);
    expect(WRAPPERS.map((w) => w.name).filter((n) => !found.includes(n))).toEqual([]);
  });

  it.each(WRAPPERS.map((w) => [w.name, w] as const))("%s: its URL and mount match the list (device, step-up and access kinds)", async (_n, w) => {
    const f = await freshDevice();
    const mock = stubFetch(anyFetch());
    f.flags.setDeviceEnrolled(new Date().toISOString());
    await w.call(f.api).catch(() => undefined);
    expect(mock).toHaveBeenCalledTimes(1);
    const { url, init } = fetchCall(mock);
    expect((init?.method ?? "GET").toUpperCase()).toBe(w.method);
    const sent = splitUrl(url);
    expect(sent.path).toBe(shape(w.path));
    const kind = w.kind ?? (entryFor(w) as { kind: ClientKind }).kind;
    expect(sent.mount).toBe(kind === "device" ? "device" : "access");
    if (kind === "device") expect((init?.headers as Record<string, string>)["X-Trips-Client"]).toBe("pwa");
  });

  it.each(WRAPPERS.map((w) => [w.name, w] as const))("%s: in a tab it is always on /api", async (_n, w) => {
    const f = await freshDevice({ installed: false });
    const mock = stubFetch(anyFetch());
    f.flags.setDeviceEnrolled(new Date().toISOString());
    await w.call(f.api).catch(() => undefined);
    expect(fetchCall(mock).url.startsWith("/api/device")).toBe(false);
  });
});

describe("step-up calls (TDD 7.2, 10.2)", () => {
  const STEP = WRAPPERS.filter((w) => entryFor(w)?.kind === "stepup");

  it("the step-up wrappers are the ones the list says", () => {
    expect(STEP.map((w) => w.name).sort()).toEqual(
      [
        "invitesApi.create",
        "account.generateLinkToken",
        "account.previewLinkToken",
        "account.consumeLinkToken",
        "account.removeEmail",
        "account.setPrimaryEmail",
        "admin.createUser",
        "admin.updateUser",
        "admin.deleteUser",
        "admin.mergeUsers",
        "admin.createServiceIdentity",
        "admin.deleteServiceIdentity",
        "admin.createOAuthClient",
        "admin.deleteOAuthClient",
      ].sort(),
    );
  });

  it.each(STEP.map((w) => [w.name, w] as const))(
    "%s: sent to /api with the Access entrance; a redirect reports no outcome and says to sign in again",
    async (_n, w) => {
      const f = await dev({ [`${w.method} /api${w.path.replace(/\{[^}]*\}/g, "fx-a")}`]: () => opaqueRedirect() });
      const mock = f.fetchMock;
      mock.mockClear();
      // A fetch that redirects, whatever the address: the wrapper's own URL is checked below.
      const redirecting = stubFetch(vi.fn<typeof fetch>(async () => opaqueRedirect()));
      const e = (await rejection(w.call(f.api))) as InstanceType<typeof ApiError>;
      expect(splitUrl(fetchCall(redirecting).url).mount).toBe("access");
      expect(redirecting).toHaveBeenCalledTimes(1);
      expect(e.kind).toBe("access_redirect");
      expect(e.message).toBe("Sign in again to do this");
      expect(f.api.isStepUpNeeded(e)).toBe(true);
      expect(f.api.isConnectionChange(e)).toBe(false);
      expect(f.api.isAccessRedirect(e)).toBe(true);
      expect(f.states).toEqual([]);
      expect(f.connection.getConnectionState()).toBe("live");
      expect(f.flags.isDeviceEnrolled()).toBe(true);
    },
  );

  it("invitesApi.listStepUp (H1): GET on /api, a redirect says to sign in again and changes no state; list stays on the device entrance", async () => {
    const f = await dev({ "GET /api/device/trips/fx-a/invites": ok([]) });
    await f.api.invitesApi.list(A);
    expect(sentTo(f.fetchMock)).toEqual(["GET /api/device/trips/fx-a/invites"]);
    const redirecting = stubFetch(vi.fn<typeof fetch>(async () => opaqueRedirect()));
    const e = (await rejection(f.api.invitesApi.listStepUp(A))) as InstanceType<typeof ApiError>;
    expect(splitUrl(fetchCall(redirecting).url)).toEqual({ mount: "access", path: "/trips/{}/invites" });
    expect(f.api.isStepUpNeeded(e)).toBe(true);
    expect(f.states).toEqual([]);
    expect(f.flags.isDeviceEnrolled()).toBe(true);
    // Answered: the rows come back with their tokens.
    stubFetch(vi.fn<typeof fetch>(async () => jsonResponse([{ id: "fx-i", token: "fx-tok" }])));
    expect(await f.api.invitesApi.listStepUp(A)).toEqual([{ id: "fx-i", token: "fx-tok" }]);
  });

  it("an ordinary Access redirect is not a step-up: signin reported, isConnectionChange true, isStepUpNeeded false", async () => {
    const f = await dev({ [A_TRIPS]: () => opaqueRedirect() }, "live", { enrolled: false });
    const e = (await rejection(f.api.trips.list())) as InstanceType<typeof ApiError>;
    expect(f.api.isStepUpNeeded(e)).toBe(false);
    expect(f.api.isConnectionChange(e)).toBe(true);
    expect(f.connection.getConnectionState()).toBe("signin_needed");
  });

  it("a step-up call that is answered normally reports an answer", async () => {
    const f = await dev({ "POST /api/auth/me/link-token": ok({ token: "fx-t", expiresAt: "2026-01-01" }) }, "offline");
    await f.api.account.generateLinkToken();
    expect(f.connection.getConnectionState()).toBe("live");
  });

  it.each([
    ["create with a userId", (a: Api) => a.participants.create(A, { userId: "fx-u" }), "POST /api/trips/fx-a/participants"],
    ["create with userId null", (a: Api) => a.participants.create(A, { userId: null }), "POST /api/trips/fx-a/participants"],
    ["update with a userId", (a: Api) => a.participants.update(A, B, { userId: "fx-u" }), "PUT /api/trips/fx-a/participants/fx-b"],
    ["update with userId null", (a: Api) => a.participants.update(A, B, { userId: null }), "PUT /api/trips/fx-a/participants/fx-b"],
  ] as Array<[string, (a: Api) => Promise<unknown>, string]>)("participants %s is a step-up call on /api", async (_n, call, key) => {
    const f = await dev({ [key]: () => opaqueRedirect() });
    const e = (await rejection(call(f.api))) as InstanceType<typeof ApiError>;
    expect(sentTo(f.fetchMock)).toEqual([key]);
    expect(f.api.isStepUpNeeded(e)).toBe(true);
    expect(f.states).toEqual([]);
  });

  it.each([
    ["create without userId", (a: Api) => a.participants.create(A, { name: "Test Person" }), "POST /api/device/trips/fx-a/participants"],
    ["update without userId", (a: Api) => a.participants.update(A, B, { name: "Renamed" }), "PUT /api/device/trips/fx-a/participants/fx-b"],
  ] as Array<[string, (a: Api) => Promise<unknown>, string]>)("participants %s stays on the device entrance", async (_n, call, key) => {
    const f = await dev({ [key]: ok({}) });
    await call(f.api);
    expect(sentTo(f.fetchMock)).toEqual([key]);
  });
});

/** A promise's outcome, observed at once so a rejection is never unhandled. */
function observeApi<T>(p: Promise<T>) {
  let r: { ok: true; value: T } | { ok: false; error: unknown } | null = null;
  const done = p.then(
    (value) => (r = { ok: true as const, value }),
    (error) => (r = { ok: false as const, error }),
  );
  return { state: () => r, done };
}
