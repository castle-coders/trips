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
