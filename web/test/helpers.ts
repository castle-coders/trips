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
