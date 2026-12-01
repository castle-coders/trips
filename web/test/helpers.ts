// Shared test helpers (QA-owned). All fixture values are fake.
import { vi, type Mock } from "vitest";
import { ApiError, type ApiFailure, type MeResponse } from "../src/lib/api";
import type { Itinerary, Participant, Trip } from "../src/lib/types";

// ---------------------------------------------------------------------------
// Storage
// ---------------------------------------------------------------------------

/**
 * An in-memory `Storage`. setup.ts installs a new one as `localStorage` before each test.
 * Only the methods are supported: `localStorage.someKey` property access is not.
 */
export class MemoryStorage implements Storage {
  // Declared without the `private` keyword on purpose: `Storage` has an index signature.
  readonly #items = new Map<string, string>();

  [name: string]: unknown;

  get length(): number {
    return this.#items.size;
  }

  key(index: number): string | null {
    return [...this.#items.keys()][index] ?? null;
  }

  getItem(key: string): string | null {
    return this.#items.get(key) ?? null;
  }

  setItem(key: string, value: string): void {
    this.#items.set(key, String(value));
  }

  removeItem(key: string): void {
    this.#items.delete(key);
  }

  clear(): void {
    this.#items.clear();
  }
}

// ---------------------------------------------------------------------------
// Builders
// ---------------------------------------------------------------------------

/** A fixed timestamp for `createdAt` and `updatedAt`, so builders are deterministic. */
export const FIXTURE_TIMESTAMP = "2026-01-01T00:00:00.000Z";

export function buildTrip(overrides: Partial<Trip> = {}): Trip {
  return {
    id: "trip-1",
    name: "Test Trip",
    destination: "Testville",
    startDate: "2026-06-01",
    endDate: "2026-06-07",
    description: null,
    splitwiseGroupId: null,
    createdAt: FIXTURE_TIMESTAMP,
    updatedAt: FIXTURE_TIMESTAMP,
    ...overrides,
  };
}

export function buildParticipant(overrides: Partial<Participant> = {}): Participant {
  return {
    id: "participant-1",
    tripId: "trip-1",
    userId: "user-1",
    email: "user-1@example.test",
    name: "Test User One",
    role: "Owner",
    traveling: true,
    createdAt: FIXTURE_TIMESTAMP,
    updatedAt: FIXTURE_TIMESTAMP,
    ...overrides,
  };
}

export function buildItinerary(overrides: Partial<Itinerary> = {}): Itinerary {
  return {
    id: "itinerary-1",
    tripId: "trip-1",
    type: "Activity",
    status: "Confirmed",
    schemaVersion: 1,
    content: { title: "Test Activity" },
    confirmationNumber: "FAKE-0001",
    totalCost: null,
    currency: null,
    notes: null,
    createdAt: FIXTURE_TIMESTAMP,
    updatedAt: FIXTURE_TIMESTAMP,
    ...overrides,
  };
}

export function buildMe(overrides: Partial<MeResponse> = {}): MeResponse {
  const id = overrides.id ?? "user-1";
  const email = overrides.email ?? `${id}@example.test`;
  return {
    id,
    email,
    name: "Test User One",
    role: "user",
    avatarUrl: null,
    emails: [{ id: `email-${id}`, email, isPrimary: true }],
    ...overrides,
  };
}

// ---------------------------------------------------------------------------
// Errors and the sync lock
// ---------------------------------------------------------------------------

/**
 * An `ApiError` with the message `request()` gives that kind (TDD 5): "No connection" for
 * `network` and `timeout`, "Unauthorized" for `access_redirect` and for `http` 401, and
 * "Request failed: N" for any other `http` status. Pass `status` with `http`.
 *
 * This is the `ApiError` class of the statically imported `src/lib/api`. After `freshApi()`
 * or `vi.resetModules()` the re-imported module has a different class object, so its
 * `isUnreachable` and `instanceof` do not recognize errors built here: build with
 * `new api.ApiError(...)` from the fresh module there, or assert on `name`, `kind` and `status`.
 */
export function apiError(kind: ApiFailure, status?: number): ApiError {
  if (kind === "network" || kind === "timeout") return new ApiError(kind, "No connection");
  if (kind === "access_redirect") return new ApiError(kind, "Unauthorized");
  if (status === 401) return new ApiError(kind, "Unauthorized", 401);
  return new ApiError(kind, status === undefined ? "Request failed" : `Request failed: ${status}`, status);
}

/** The `SyncDeps.withLock` of TDD 8.2 that always gets the lock, so `fn` always runs. */
export function withLock<T>(fn: () => Promise<T>): Promise<T | "busy"> {
  return fn();
}

/** The `SyncDeps.withLock` for a lock another sync holds: `fn` never runs, resolves "busy". */
export function withLockBusy<T>(fn: () => Promise<T>): Promise<T | "busy"> {
  void fn;
  return Promise.resolve("busy");
}

// ---------------------------------------------------------------------------
// Fresh module graph
// ---------------------------------------------------------------------------

export interface FreshApi {
  api: typeof import("../src/lib/api");
  connection: typeof import("../src/lib/offline/connection");
}

/**
 * Resets the module registry and imports `api.ts` and `connection.ts` again, from one graph.
 *
 * `connection.ts` keeps its state at module level and has no reset, so each test that reads
 * the connection state starts with `const { api, connection } = await freshApi()`. The `api`
 * returned reports to the `connection` returned. A statically imported copy of either module
 * belongs to an older graph and would not see the calls.
 *
 * The initial state is read from `navigator.onLine` when the module is evaluated, so stub
 * `navigator` before the call if the test needs a particular starting state.
 */
export async function freshApi(): Promise<FreshApi> {
  vi.resetModules();
  const api = await import("../src/lib/api");
  const connection = await import("../src/lib/offline/connection");
  return { api, connection };
}

// ---------------------------------------------------------------------------
// Fake fetch
// ---------------------------------------------------------------------------

export type FetchMock = Mock<typeof fetch>;

/** A real `Response` with a JSON body. Not for 204 (use `emptyResponse`) or status 0 (use `opaqueRedirect`). */
export function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

/** A real `Response` with no body, 204 by default. Its `json()` rejects with a SyntaxError. */
export function emptyResponse(status = 204): Response {
  return new Response(null, { status });
}

/**
 * What `fetch` resolves with under `redirect: "manual"` when Cloudflare Access redirects to
 * its login. A plain object, because a real `Response` cannot have status 0.
 */
export function opaqueRedirect(): Response {
  return {
    type: "opaqueredirect",
    status: 0,
    ok: false,
    statusText: "",
    redirected: false,
    url: "",
    headers: new Headers(),
    json: () => Promise.reject(new TypeError("opaque redirect has no body")),
    text: () => Promise.resolve(""),
  } as unknown as Response;
}

/**
 * A response-shaped object whose `json()` is the function given. For a body that is not a
 * real one: a stream that drops (`() => Promise.reject(new TypeError("fake drop"))`), or one
 * that stalls (see `fetchStallingBody`).
 */
export function fakeResponse(json: () => Promise<unknown>, status = 200): Response {
  return {
    type: "basic",
    status,
    ok: status >= 200 && status <= 299,
    statusText: "",
    redirected: false,
    url: "",
    headers: new Headers(),
    json,
  } as unknown as Response;
}

/** Rejects when `signal` aborts, with the signal's reason. Never settles without a signal. */
function untilAborted(signal: AbortSignal | null | undefined): Promise<never> {
  return new Promise<never>((_resolve, reject) => {
    if (!signal) return;
    if (signal.aborted) {
      reject(signal.reason);
      return;
    }
    signal.addEventListener("abort", () => reject(signal.reason), { once: true });
  });
}

/** Installs `mock` as the global `fetch` and returns it. setup.ts restores the global after each test. */
export function stubFetch(mock: FetchMock): FetchMock {
  vi.stubGlobal("fetch", mock);
  return mock;
}

/**
 * A fetch that resolves with the responses given, one per call, and repeats the last one for
 * any further call. Each argument is a response or a function that makes one, so a real
 * `Response` (whose body can be read once) can be made anew per call.
 */
export function fetchResolving(...responses: Array<Response | (() => Response)>): FetchMock {
  if (responses.length === 0) throw new Error("fetchResolving needs at least one response");
  let call = 0;
  return vi.fn<typeof fetch>(() => {
    const next = responses[Math.min(call, responses.length - 1)];
    call += 1;
    return Promise.resolve(typeof next === "function" ? next() : next);
  });
}

/** A fetch that rejects on every call, by default with what browsers throw when nothing answers. */
export function fetchRejecting(error: unknown = new TypeError("Failed to fetch")): FetchMock {
  return vi.fn<typeof fetch>(() => Promise.reject(error));
}

/**
 * A fetch that never settles until its `init.signal` aborts, then rejects with the signal's
 * reason, as a real fetch does. With no signal (a write) it never settles at all.
 */
export function fetchHanging(): FetchMock {
  return vi.fn<typeof fetch>((_input, init) => untilAborted(init?.signal));
}

/**
 * A fetch that answers at once with `status`, but whose body never arrives: `json()` settles
 * only when `init.signal` aborts, and then rejects with the signal's reason.
 */
export function fetchStallingBody(status = 200): FetchMock {
  return vi.fn<typeof fetch>((_input, init) =>
    Promise.resolve(fakeResponse(() => untilAborted(init?.signal), status)),
  );
}

/** The URL and init of the nth call (0-based) to a fetch mock. */
export function fetchCall(mock: FetchMock, n = 0): { url: string; init: RequestInit | undefined } {
  const call = mock.mock.calls[n];
  if (!call) throw new Error(`fetch was called ${mock.mock.calls.length} time(s), no call ${n}`);
  return { url: String(call[0]), init: call[1] };
}

// ---------------------------------------------------------------------------
// Device sessions (DEVICE_SESSION_TDD 10): Web Locks, routed fetch, installed-app module graph
// ---------------------------------------------------------------------------

/** A response with the `X-Trips-Device` marker of the wrapper or the gate (`session`, `off`, `not-allowed`). */
export function markedResponse(status: number, marker: string, body: unknown = { error: "fake" }): Response {
  return new Response(status === 204 ? null : JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json", "X-Trips-Device": marker },
  });
}

/** A gate `401`: the one that leads to an exchange. */
export function gate401(): Response {
  return markedResponse(401, "session", { error: "Unauthorized" });
}

export type RouteAnswer = Response | Error | ((init: RequestInit | undefined) => Response | Error | Promise<Response | Error>);

/**
 * A fetch that answers by "METHOD /url". Each key takes an answer or a list consumed one per call,
 * the last one repeating (a `Response` is cloned, so a repeat can be read again). A call no key
 * matches rejects with a clear error and is recorded in `unrouted`. Use `sentTo(mock)` for the log.
 */
export function routedFetch(routes: Record<string, RouteAnswer | RouteAnswer[]>): FetchMock & { unrouted: string[] } {
  const counts = new Map<string, number>();
  const unrouted: string[] = [];
  const mock = vi.fn<typeof fetch>(async (input, init) => {
    const key = `${(init?.method ?? "GET").toUpperCase()} ${String(input)}`;
    const entry = routes[key];
    if (entry === undefined) {
      unrouted.push(key);
      throw new Error(`routedFetch: no route for ${key}`);
    }
    const list = Array.isArray(entry) ? entry : [entry];
    const n = counts.get(key) ?? 0;
    counts.set(key, n + 1);
    let answer = list[Math.min(n, list.length - 1)];
    if (typeof answer === "function") answer = await answer(init);
    if (answer instanceof Error) throw answer;
    return answer instanceof Response ? answer.clone() : answer;
  }) as FetchMock & { unrouted: string[] };
  mock.unrouted = unrouted;
  return mock;
}

/** The "METHOD /url" of every call so far. */
export function sentTo(mock: FetchMock): string[] {
  return mock.mock.calls.map(([input, init]) => `${(init?.method ?? "GET").toUpperCase()} ${String(input)}`);
}

/** The headers of the nth call as a plain object. */
export function sentHeaders(mock: FetchMock, n = 0): Record<string, string> {
  return { ...((fetchCall(mock, n).init?.headers ?? {}) as Record<string, string>) };
}

/** A promise settled from outside. */
export function deferred<T = void>(): { promise: Promise<T>; resolve: (v: T) => void; reject: (e: unknown) => void } {
  let resolve!: (v: T) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

/** Lets pending promise callbacks run (several rounds). */
export async function flush(rounds = 20): Promise<void> {
  for (let i = 0; i < rounds; i++) await Promise.resolve();
}

/**
 * A working stand-in for `navigator.locks`: exclusive, first come first served, and a pending
 * request rejects with the signal's reason when the signal aborts, as the real one does.
 */
export interface FakeLocks {
  request: (name: string, opts: { signal?: AbortSignal }, cb: () => Promise<unknown>) => Promise<unknown>;
  /** Names requested, in order. */
  requested: string[];
  /** How many callbacks have been granted. */
  granted: number;
  /** Holds the lock until `release()`; resolves once it is granted. */
  hold: () => Promise<{ release: () => void }>;
}

export function fakeLocks(): FakeLocks {
  let tail: Promise<unknown> = Promise.resolve();
  const self: FakeLocks = {
    requested: [],
    granted: 0,
    request(name, opts, cb) {
      self.requested.push(name);
      const prev = tail;
      let release!: () => void;
      const mine = new Promise<void>((r) => (release = r));
      tail = Promise.all([prev, mine]);
      return new Promise((resolve, reject) => {
        let done = false;
        const signal = opts?.signal;
        const onAbort = () => {
          if (done) return;
          done = true;
          release();
          reject(signal?.reason);
        };
        if (signal?.aborted) return onAbort();
        signal?.addEventListener("abort", onAbort, { once: true });
        void prev.then(() => {
          if (done) return;
          done = true;
          signal?.removeEventListener("abort", onAbort);
          self.granted += 1;
          Promise.resolve()
            .then(cb)
            .then(resolve, reject)
            .finally(release);
        });
      });
    },
    async hold() {
      const gate = deferred();
      const got = deferred();
      void self.request("trips-device", {}, () => {
        got.resolve();
        return gate.promise;
      });
      await got.promise;
      return { release: () => gate.resolve() };
    },
  };
  return self;
}

export interface FreshDevice {
  api: typeof import("../src/lib/api");
  connection: typeof import("../src/lib/offline/connection");
  device: typeof import("../src/lib/deviceSession");
  flags: typeof import("../src/lib/offline/flags");
  /** The lock stand-in installed as `navigator.locks`, or null when there is none. */
  locks: FakeLocks | null;
}

export interface FreshDeviceOptions {
  /** The installed app (default true). A tab is `false`. */
  installed?: boolean;
  /** Stub `navigator.locks` in (default true) or out. */
  locks?: boolean;
  /** `import.meta.env.DEV` (default true, as under vitest). Installed with DEV off goes through `matchMedia`. */
  dev?: boolean;
}

/**
 * One fresh module graph (api, connection, deviceSession, flags) in which `INSTALLED` and
 * `navigator.locks` are what the options say. `INSTALLED` is fixed at module load, so this resets
 * the registry. Install the fetch stub after it (or before; both are read at call time).
 * As with `freshApi`, `ApiError` of the returned `api` is a different class from the static import.
 */
export async function freshDevice(opts: FreshDeviceOptions = {}): Promise<FreshDevice> {
  const { installed = true, locks = true, dev = true } = opts;
  vi.resetModules();
  vi.stubEnv("DEV", dev);
  const lock = locks ? fakeLocks() : null;
  vi.stubGlobal("navigator", lock ? { onLine: true, locks: lock } : { onLine: true });
  if (installed) {
    if (dev) localStorage.setItem("dev_force_installed", "1");
    else vi.stubGlobal("window", { matchMedia: () => ({ matches: true }) });
  }
  const api = await import("../src/lib/api");
  const connection = await import("../src/lib/offline/connection");
  const device = await import("../src/lib/deviceSession");
  const flags = await import("../src/lib/offline/flags");
  return { api, connection, device, flags, locks: lock };
}
