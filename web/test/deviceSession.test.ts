// DEVICE_SESSION_TDD 10.3 (with its dated amendments and "As built (Phase 2 line 1)"), 12 (web rows):
// `deviceSession.ts`. One case per row of the `exchange`, `enroll` and `endDevice` tables, the
// `deviceIdle` rule, `currentMount`, and the lock rules. Every case of the three tables runs twice,
// with `navigator.locks` stubbed in (a working FIFO stand-in, see `fakeLocks` in helpers.ts) and
// stubbed out. The cases that are only about the lock itself say so (`runIf`).
//
// `INSTALLED` is fixed when `env.ts` loads, so each test builds its own module graph with
// `freshDevice` (resetModules, then an import of all the modules from one graph).
// `import.meta.env.DEV` can be toggled with `vi.stubEnv`, and is, for the dev-header cases.
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  deferred,
  emptyResponse,
  fakeResponse,
  fetchCall,
  fetchHanging,
  flush,
  freshDevice,
  gate401,
  jsonResponse,
  markedResponse,
  opaqueRedirect,
  routedFetch,
  sentHeaders,
  sentTo,
  stubFetch,
  type FreshDevice,
  type FreshDeviceOptions,
  MemoryStorage,
  type RouteAnswer,
} from "./helpers";

afterEach(() => {
  vi.unstubAllEnvs();
});

const EXCHANGE = "POST /api/device/session/exchange";
const LOGOUT = "POST /api/device/session/logout";
const ENROLL = "POST /api/auth/device";
const CONFIRM = "GET /api/device/auth/me";
const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;
const USER = "user-1";

type Routes = Record<string, RouteAnswer | RouteAnswer[]>;
type Fx = FreshDevice & { fetchMock: ReturnType<typeof routedFetch> };

/** A fresh graph with `fetch` routed. No routes: any request fails the test with a clear error. */
async function fx(opts: FreshDeviceOptions = {}, routes: Routes = {}): Promise<Fx> {
  const f = await freshDevice(opts);
  const fetchMock = stubFetch(routedFetch(routes)) as ReturnType<typeof routedFetch>;
  return { ...f, fetchMock };
}

type Settled<T> = { ok: true; value: T } | { ok: false; error: unknown };
/** Observes a promise at once, so a rejection is never unhandled. */
function observe<T>(p: Promise<T>): { settled: () => Settled<T> | null; done: Promise<Settled<T>> } {
  let result: Settled<T> | null = null;
  const done = p.then(
    (value): Settled<T> => (result = { ok: true, value }),
    (error): Settled<T> => (result = { ok: false, error }),
  );
  return { settled: () => result, done };
}

/** Answers like a fetch that never gets an answer: rejects when the signal aborts. */
const hangUntilAbort: RouteAnswer = (init) =>
  new Promise<Response>((_resolve, reject) => {
    init?.signal?.addEventListener("abort", () => reject(init.signal?.reason), { once: true });
  });

/**
 * An opaque redirect as a browser gives it: a null body, so `json()` rejects with a SyntaxError (the
 * `opaqueRedirect()` helper's `json()` rejects with a TypeError, which `deviceSession.ts` reads as a
 * dropped body; see the report).
 */
function realOpaqueRedirect(): Response {
  return { ...opaqueRedirect(), json: () => Promise.reject(new SyntaxError("Unexpected end of JSON input")) } as unknown as Response;
}

const networkError = () => new TypeError("Failed to fetch");

function expectAfter(f: Fx, offsetMs: number, before: number, after: number): void {
  const raw = f.flags.getDeviceEnrollAfter();
  expect(raw).not.toBeNull();
  const at = Date.parse(raw as string);
  expect(at).toBeGreaterThanOrEqual(before + offsetMs);
  expect(at).toBeLessThanOrEqual(after + offsetMs);
}

const MODES: Array<[string, boolean]> = [
  ["with navigator.locks", true],
  ["without navigator.locks", false],
];

// ---------------------------------------------------------------------------
// currentMount
// ---------------------------------------------------------------------------

describe("currentMount", () => {
  it("a tab is access without the flag", async () => {
    const f = await fx({ installed: false });
    expect(f.device.currentMount()).toBe("access");
  });
  it("a tab is access even with device_enrolled set", async () => {
    const f = await fx({ installed: false });
    f.flags.setDeviceEnrolled(new Date().toISOString());
    expect(f.device.currentMount()).toBe("access");
  });
  it("the installed app is access without the flag", async () => {
    const f = await fx({ installed: true });
    expect(f.device.currentMount()).toBe("access");
  });
  it("the installed app is device with the flag, and follows it when it goes", async () => {
    const f = await fx({ installed: true });
    f.flags.setDeviceEnrolled(new Date().toISOString());
    expect(f.device.currentMount()).toBe("device");
    f.flags.clearDeviceEnrolled();
    expect(f.device.currentMount()).toBe("access");
  });
});

// ---------------------------------------------------------------------------
// exchange
// ---------------------------------------------------------------------------

describe.each(MODES)("exchange, %s", (_name, locks) => {
  const enrolledAt = (f: Fx, ms: number) => f.flags.setDeviceEnrolled(new Date(Date.now() - ms).toISOString());

  it("200: renewed, generation raised, device_exchanged_at bumped, flag kept", async () => {
    const f = await fx({ locks }, { [EXCHANGE]: emptyResponse(200) });
    enrolledAt(f, HOUR);
    expect(f.device.exchangeGeneration()).toBe(0);
    expect(await f.device.exchange(0)).toBe("renewed");
    expect(f.device.exchangeGeneration()).toBe(1);
    expect(f.flags.getDeviceExchangedAt()).toBe(1);
    expect(f.flags.isDeviceEnrolled()).toBe(true);
    expect(sentTo(f.fetchMock)).toEqual([EXCHANGE]);
  });

  it("409 (another request rotated first): renewed, as 200", async () => {
    const f = await fx({ locks }, { [EXCHANGE]: markedResponse(409, "session") });
    enrolledAt(f, HOUR);
    expect(await f.device.exchange(0)).toBe("renewed");
    expect(f.device.exchangeGeneration()).toBe(1);
    expect(f.flags.getDeviceExchangedAt()).toBe(1);
    expect(f.flags.isDeviceEnrolled()).toBe(true);
  });

  // Amended (TDD 10.4a G1): the "refused within 7 days of enrolling" back-off is gone. Only an
  // exchange 401 marked `no-token` (the request had no device cookie at all) pauses enrolling.
  it("401 without no-token, enrolled less than 7 days ago: refused, flag removed, no enroll block (G1)", async () => {
    const f = await fx({ locks }, { [EXCHANGE]: gate401() });
    enrolledAt(f, 6 * DAY);
    expect(await f.device.exchange(0)).toBe("refused");
    expect(f.flags.isDeviceEnrolled()).toBe(false);
    expect(f.flags.getDeviceEnrollAfter()).toBeNull();
    expect(f.flags.isDeviceEnrollBlocked(new Date())).toBe(false);
    expect(f.device.exchangeGeneration()).toBe(0);
    expect(f.flags.getDeviceExchangedAt()).toBe(0);
  });

  it.each([
    ["1 minute", 60_000],
    ["10 days", 10 * DAY],
  ])("401 with X-Trips-Device: no-token, enrolled %s ago: refused, flag and device_user removed, device_enroll_after = now + 24 h (G1)", async (_n, ago) => {
    const f = await fx({ locks }, { [EXCHANGE]: markedResponse(401, "no-token") });
    enrolledAt(f, ago);
    f.flags.setDeviceUser(USER);
    const before = Date.now();
    expect(await f.device.exchange(0)).toBe("refused");
    const after = Date.now();
    expect(f.flags.isDeviceEnrolled()).toBe(false);
    expect(f.flags.getDeviceUser()).toBeNull();
    expectAfter(f, DAY, before, after);
    expect(f.flags.isDeviceEnrollBlocked(new Date())).toBe(true);
  });

  it("a plain 401 (no marker at all) from the exchange: refused, flag removed, no enroll block (G1)", async () => {
    const f = await fx({ locks }, { [EXCHANGE]: emptyResponse(401) });
    enrolledAt(f, 60_000);
    expect(await f.device.exchange(0)).toBe("refused");
    expect(f.flags.isDeviceEnrolled()).toBe(false);
    expect(f.flags.getDeviceEnrollAfter()).toBeNull();
  });

  it.runIf(locks)("the ending mark is checked again inside the lock: a sign-out that began while waiting sends no exchange", async () => {
    const f = await fx({ locks }, { [LOGOUT]: emptyResponse(204), [EXCHANGE]: emptyResponse(200) });
    enrolledAt(f, HOUR);
    const held = await (f.locks as NonNullable<typeof f.locks>).hold();
    const ex = f.device.exchange(0);
    await flush();
    // Queued behind the exchange: the ending mark is set now, and stays set while the exchange runs.
    const ending = f.device.endDevice();
    held.release();
    expect(await ex).toBe("refused");
    await ending;
    expect(sentTo(f.fetchMock)).toEqual([LOGOUT]);
  });

  it("401, enrolled 7 days ago or more: refused, flag removed, no enroll block", async () => {
    const f = await fx({ locks }, { [EXCHANGE]: gate401() });
    enrolledAt(f, 7 * DAY + 1000);
    expect(await f.device.exchange(0)).toBe("refused");
    expect(f.flags.isDeviceEnrolled()).toBe(false);
    expect(f.flags.getDeviceEnrollAfter()).toBeNull();
  });

  it("401 with an unparseable enrollment time: refused, flag removed, no enroll block", async () => {
    const f = await fx({ locks }, { [EXCHANGE]: gate401() });
    f.flags.setDeviceEnrolled("not a time");
    expect(await f.device.exchange(0)).toBe("refused");
    expect(f.flags.isDeviceEnrolled()).toBe(false);
    expect(f.flags.getDeviceEnrollAfter()).toBeNull();
  });

  it("401 with no flag set: refused, no enroll block", async () => {
    const f = await fx({ locks }, { [EXCHANGE]: gate401() });
    expect(await f.device.exchange(0)).toBe("refused");
    expect(f.flags.getDeviceEnrollAfter()).toBeNull();
  });

  it("404 with X-Trips-Device: off: off, flag removed", async () => {
    const f = await fx({ locks }, { [EXCHANGE]: markedResponse(404, "off") });
    enrolledAt(f, HOUR);
    expect(await f.device.exchange(0)).toBe("off");
    expect(f.flags.isDeviceEnrolled()).toBe(false);
    expect(f.flags.getDeviceEnrollAfter()).toBeNull();
    expect(f.device.exchangeGeneration()).toBe(0);
  });

  it("an opaque redirect: off, flag removed", async () => {
    const f = await fx({ locks }, { [EXCHANGE]: opaqueRedirect() });
    enrolledAt(f, HOUR);
    expect(await f.device.exchange(0)).toBe("off");
    expect(f.flags.isDeviceEnrolled()).toBe(false);
  });

  it.each([
    ["403", () => markedResponse(403, "client"), 403],
    ["429", () => markedResponse(429, "session"), 429],
    ["500", () => emptyResponse(500), 500],
    ["503", () => emptyResponse(503), 503],
    ["an unmarked 404", () => emptyResponse(404), 404],
  ] as Array<[string, () => Response, number]>)("%s: failed with the status, flag kept, nothing renewed", async (_n, make, status) => {
    const f = await fx({ locks }, { [EXCHANGE]: make });
    enrolledAt(f, HOUR);
    const flag = f.flags.getDeviceEnrolled();
    expect(await f.device.exchange(0)).toEqual({ failed: status });
    expect(f.flags.getDeviceEnrolled()).toBe(flag);
    expect(f.device.exchangeGeneration()).toBe(0);
    expect(f.flags.getDeviceExchangedAt()).toBe(0);
    expect(f.flags.getDeviceEnrollAfter()).toBeNull();
  });

  it("no answer (network): rejects, flag kept", async () => {
    const f = await fx({ locks }, { [EXCHANGE]: networkError() });
    enrolledAt(f, HOUR);
    const flag = f.flags.getDeviceEnrolled();
    await expect(f.device.exchange(0)).rejects.toThrow("Failed to fetch");
    expect(f.flags.getDeviceEnrolled()).toBe(flag);
  });

  it("a stall past DEVICE_STALL_MS: rejects with a TimeoutError, flag kept", async () => {
    vi.useFakeTimers();
    const f = await fx({ locks }, { [EXCHANGE]: hangUntilAbort });
    enrolledAt(f, HOUR);
    const flag = f.flags.getDeviceEnrolled();
    const o = observe(f.device.exchange(0));
    await vi.advanceTimersByTimeAsync(f.device.DEVICE_STALL_MS - 1);
    expect(o.settled()).toBeNull();
    await vi.advanceTimersByTimeAsync(1);
    const r = await o.done;
    expect(r.ok).toBe(false);
    expect(f.device.isTimeoutError(!r.ok && r.error)).toBe(true);
    expect(f.flags.getDeviceEnrolled()).toBe(flag);
  });

  it.runIf(locks)("a lock not granted within LOCK_WAIT_MS: rejects with a TimeoutError and sends nothing", async () => {
    vi.useFakeTimers();
    const f = await fx({ locks }, {});
    const held = await (f.locks as NonNullable<typeof f.locks>).hold();
    const o = observe(f.device.exchange(0));
    await vi.advanceTimersByTimeAsync(f.device.LOCK_WAIT_MS - 1);
    expect(o.settled()).toBeNull();
    await vi.advanceTimersByTimeAsync(1);
    const r = await o.done;
    expect(r.ok).toBe(false);
    expect(f.device.isTimeoutError(!r.ok && r.error)).toBe(true);
    expect(f.fetchMock).not.toHaveBeenCalled();
    held.release();
  });

  it.runIf(!locks)("with no Web Locks the exchange simply runs", async () => {
    const f = await fx({ locks }, { [EXCHANGE]: emptyResponse(200) });
    expect(await f.device.exchange(0)).toBe("renewed");
  });

  it("one promise per page: a call while one runs gets the same promise and one request", async () => {
    const gate = deferred<Response>();
    const f = await fx({ locks }, { [EXCHANGE]: () => gate.promise });
    const a = f.device.exchange(0);
    const b = f.device.exchange(0);
    expect(b).toBe(a);
    await flush();
    gate.resolve(emptyResponse(200));
    expect(await a).toBe("renewed");
    expect(sentTo(f.fetchMock)).toEqual([EXCHANGE]);
    expect(f.device.exchangeGeneration()).toBe(1);
  });

  it("the single flight ends with the exchange: the next call sends a new request", async () => {
    const f = await fx({ locks }, { [EXCHANGE]: emptyResponse(200) });
    await f.device.exchange(0);
    await f.device.exchange(1);
    expect(sentTo(f.fetchMock)).toEqual([EXCHANGE, EXCHANGE]);
  });

  it("cross-window skip: device_exchanged_at greater than sentCounter is renewed with no request", async () => {
    const f = await fx({ locks }, {});
    f.flags.bumpDeviceExchangedAt();
    f.flags.bumpDeviceExchangedAt();
    f.flags.bumpDeviceExchangedAt();
    expect(await f.device.exchange(2)).toBe("renewed");
    expect(f.fetchMock).not.toHaveBeenCalled();
  });

  it("device_exchanged_at equal to sentCounter does not skip", async () => {
    const f = await fx({ locks }, { [EXCHANGE]: emptyResponse(200) });
    f.flags.bumpDeviceExchangedAt();
    f.flags.bumpDeviceExchangedAt();
    expect(await f.device.exchange(2)).toBe("renewed");
    expect(sentTo(f.fetchMock)).toEqual([EXCHANGE]);
    expect(f.flags.getDeviceExchangedAt()).toBe(3);
  });

  it.runIf(locks)("a renewal by another window while this one waits for the lock: no request (checked inside the lock)", async () => {
    const f = await fx({ locks }, {});
    const held = await (f.locks as NonNullable<typeof f.locks>).hold();
    const p = f.device.exchange(0);
    await flush();
    f.flags.bumpDeviceExchangedAt();
    held.release();
    expect(await p).toBe("renewed");
    expect(f.fetchMock).not.toHaveBeenCalled();
  });

  it("refused with no request while endDevice runs (M2), and works again after it settles", async () => {
    const gate = deferred<Response>();
    const f = await fx({ locks }, { [LOGOUT]: () => gate.promise, [EXCHANGE]: emptyResponse(200) });
    f.flags.setDeviceEnrolled(new Date().toISOString());
    const ending = f.device.endDevice();
    expect(await f.device.exchange(0)).toBe("refused");
    expect(sentTo(f.fetchMock).filter((s) => s === EXCHANGE)).toEqual([]);
    gate.resolve(emptyResponse(204));
    await ending;
    expect(await f.device.exchange(0)).toBe("renewed");
  });

  it("the ending mark is removed when endDevice rejects too", async () => {
    const f = await fx({ locks }, { [LOGOUT]: networkError(), [EXCHANGE]: emptyResponse(200) });
    await expect(f.device.endDevice()).rejects.toThrow();
    expect(await f.device.exchange(0)).toBe("renewed");
  });

  it("exchangeSettled resolves at once with none running, waits for one, and never rejects", async () => {
    const gate = deferred<Response>();
    const f = await fx({ locks }, { [EXCHANGE]: () => gate.promise });
    await f.device.exchangeSettled();
    const p = observe(f.device.exchange(0));
    const s = observe(f.device.exchangeSettled());
    await flush();
    expect(s.settled()).toBeNull();
    gate.reject(networkError());
    expect((await p.done).ok).toBe(false);
    expect(await s.done).toEqual({ ok: true, value: undefined });
  });

  it("the request: POST to the exchange address, credentials include, never follows a redirect, client header, no dev header", async () => {
    const f = await fx({ locks }, { [EXCHANGE]: emptyResponse(200) });
    localStorage.setItem("dev_user_email", "dev@example.test");
    await f.device.exchange(0);
    const { init } = fetchCall(f.fetchMock);
    expect(init?.method).toBe("POST");
    expect(init?.credentials).toBe("include");
    expect(init?.redirect).toBe("manual");
    expect(init?.signal).toBeInstanceOf(AbortSignal);
    expect(sentHeaders(f.fetchMock)).toEqual({ "X-Trips-Client": "pwa" });
  });
});

// ---------------------------------------------------------------------------
// enroll
// ---------------------------------------------------------------------------

describe.each(MODES)("enroll, %s", (_name, locks) => {
  const stale = () => vi.fn<() => boolean>(() => false);
  const ok = (id: string = USER): Routes => ({
    [LOGOUT]: emptyResponse(204),
    [ENROLL]: jsonResponse({ id: "device-1" }, 201),
    [CONFIRM]: jsonResponse({ id }),
  });
  const withRoutes = (over: Routes): Routes => ({ ...ok(), ...over });

  it("does nothing in a tab", async () => {
    const f = await fx({ locks, installed: false }, ok());
    await f.device.enroll(stale(), USER);
    expect(f.fetchMock).not.toHaveBeenCalled();
  });

  it("does nothing when already enrolled", async () => {
    const f = await fx({ locks }, ok());
    f.flags.setDeviceEnrolled(new Date().toISOString());
    await f.device.enroll(stale(), USER);
    expect(f.fetchMock).not.toHaveBeenCalled();
  });

  it("does nothing while blocked by device_enroll_after", async () => {
    const f = await fx({ locks }, ok());
    f.flags.setDeviceEnrollAfter(new Date(Date.now() + HOUR).toISOString());
    await f.device.enroll(stale(), USER);
    expect(f.fetchMock).not.toHaveBeenCalled();
  });

  it("device_enroll_after far in the future does not block (L7)", async () => {
    const f = await fx({ locks }, ok());
    f.flags.setDeviceEnrollAfter(new Date(Date.now() + 3 * DAY).toISOString());
    await f.device.enroll(stale(), USER);
    expect(sentTo(f.fetchMock)).toEqual([LOGOUT, ENROLL, CONFIRM]);
  });

  it("does nothing when device_end_pending is set (checked before)", async () => {
    const f = await fx({ locks }, ok());
    f.flags.setDeviceEndPending();
    await f.device.enroll(stale(), USER);
    expect(f.fetchMock).not.toHaveBeenCalled();
  });

  it.runIf(locks)("checks again inside the lock: enrolled by another window while waiting", async () => {
    const f = await fx({ locks }, ok());
    const held = await (f.locks as NonNullable<typeof f.locks>).hold();
    const p = f.device.enroll(stale(), USER);
    await flush();
    f.flags.setDeviceEnrolled(new Date().toISOString());
    held.release();
    await p;
    expect(f.fetchMock).not.toHaveBeenCalled();
  });

  it.runIf(locks)("checks again inside the lock: device_end_pending set while waiting", async () => {
    const f = await fx({ locks }, ok());
    const held = await (f.locks as NonNullable<typeof f.locks>).hold();
    const p = f.device.enroll(stale(), USER);
    await flush();
    f.flags.setDeviceEndPending();
    held.release();
    await p;
    expect(f.fetchMock).not.toHaveBeenCalled();
  });

  it.runIf(locks)("checks again inside the lock: a sign-out (endDevice) began while waiting", async () => {
    const f = await fx({ locks }, ok());
    const held = await (f.locks as NonNullable<typeof f.locks>).hold();
    const p = f.device.enroll(stale(), USER);
    await flush();
    const ending = f.device.endDevice();
    held.release();
    await p;
    await ending;
    // The only request is the sign-out's own logout: no orphan end of its own, no POST.
    expect(sentTo(f.fetchMock)).toEqual([LOGOUT]);
  });

  it("begins by ending the orphan device, before the POST", async () => {
    const f = await fx({ locks }, ok());
    await f.device.enroll(stale(), USER);
    expect(sentTo(f.fetchMock).slice(0, 2)).toEqual([LOGOUT, ENROLL]);
  });

  it.each([
    ["500", () => emptyResponse(500)],
    ["429", () => emptyResponse(429)],
    ["403", () => markedResponse(403, "client")],
    ["an unmarked 404", () => emptyResponse(404)],
  ] as Array<[string, () => Response]>)("stops when the orphan end answers %s: no POST, device_end_pending set", async (_n, make) => {
    const f = await fx({ locks }, withRoutes({ [LOGOUT]: make }));
    await f.device.enroll(stale(), USER);
    expect(sentTo(f.fetchMock)).toEqual([LOGOUT]);
    expect(f.flags.isDeviceEndPending()).toBe(true);
    expect(f.flags.isDeviceEnrolled()).toBe(false);
  });

  it("stops (resolving) when the orphan end gets no answer: no POST, device_end_pending set", async () => {
    const f = await fx({ locks }, withRoutes({ [LOGOUT]: networkError() }));
    await expect(f.device.enroll(stale(), USER)).resolves.toBeUndefined();
    expect(sentTo(f.fetchMock)).toEqual([LOGOUT]);
    expect(f.flags.isDeviceEndPending()).toBe(true);
  });

  it("continues when the orphan end is answered by a switched-off wrapper or an opaque redirect", async () => {
    for (const orphan of [markedResponse(404, "off"), opaqueRedirect()]) {
      localStorage.clear();
      const f = await fx({ locks }, withRoutes({ [LOGOUT]: orphan }));
      await f.device.enroll(stale(), USER);
      expect(sentTo(f.fetchMock)).toEqual([LOGOUT, ENROLL, CONFIRM]);
      expect(f.flags.isDeviceEnrolled()).toBe(true);
    }
  });

  // Amended (TDD 10.4a G5): stale() is checked inside the lock before anything is sent, so it turns
  // true here when the POST is answered, after that check.
  it("201 and stale(): ends the new device, sets no flag, sends no confirmation", async () => {
    let isStale = false;
    const f = await fx(
      { locks },
      withRoutes({
        [ENROLL]: () => {
          isStale = true;
          return jsonResponse({ id: "device-1" }, 201);
        },
      }),
    );
    await f.device.enroll(() => isStale, USER);
    expect(sentTo(f.fetchMock)).toEqual([LOGOUT, ENROLL, LOGOUT]);
    expect(f.flags.isDeviceEnrolled()).toBe(false);
    expect(f.flags.getDeviceUser()).toBeNull();
  });

  it("stale() turning true while the POST is in flight ends the new device", async () => {
    const gate = deferred<Response>();
    const f = await fx({ locks }, withRoutes({ [ENROLL]: () => gate.promise }));
    let isStale = false;
    const p = f.device.enroll(() => isStale, USER);
    await flush();
    isStale = true;
    gate.resolve(jsonResponse({ id: "device-1" }, 201));
    await p;
    expect(sentTo(f.fetchMock)).toEqual([LOGOUT, ENROLL, LOGOUT]);
    expect(f.flags.isDeviceEnrolled()).toBe(false);
  });

  it("confirmation 200 with the matching id: flag set to the time, device_enroll_after cleared", async () => {
    const f = await fx({ locks }, ok());
    f.flags.setDeviceEnrollAfter(new Date(Date.now() - HOUR).toISOString());
    const before = Date.now();
    await f.device.enroll(stale(), USER);
    const at = Date.parse(f.flags.getDeviceEnrolled() as string);
    expect(at).toBeGreaterThanOrEqual(before);
    expect(at).toBeLessThanOrEqual(Date.now());
    expect(f.flags.getDeviceEnrollAfter()).toBeNull();
    expect(sentTo(f.fetchMock)).toEqual([LOGOUT, ENROLL, CONFIRM]);
    expect(f.flags.isDeviceEndPending()).toBe(false);
  });

  it("confirmation 200 with another id: ends the device, no flag, no block", async () => {
    const f = await fx({ locks }, ok("someone-else"));
    await f.device.enroll(stale(), USER);
    expect(sentTo(f.fetchMock)).toEqual([LOGOUT, ENROLL, CONFIRM, LOGOUT]);
    expect(f.flags.isDeviceEnrolled()).toBe(false);
    expect(f.flags.getDeviceEnrollAfter()).toBeNull();
  });

  it("confirmation 200 with a body that is not JSON: ends the device, no flag", async () => {
    const f = await fx({ locks }, withRoutes({ [CONFIRM]: new Response("<html>", { status: 200 }) }));
    await f.device.enroll(stale(), USER);
    expect(sentTo(f.fetchMock)).toEqual([LOGOUT, ENROLL, CONFIRM, LOGOUT]);
    expect(f.flags.isDeviceEnrolled()).toBe(false);
  });

  // Amended (G5): stale() turns true when the confirmation is answered, after the in-lock check and
  // the check after the 201.
  it("stale() turning true during the confirmation (a good answer): ends the device, no flag", async () => {
    let isStale = false;
    const f = await fx(
      { locks },
      withRoutes({
        [CONFIRM]: () => {
          isStale = true;
          return jsonResponse({ id: USER });
        },
      }),
    );
    await f.device.enroll(() => isStale, USER);
    expect(sentTo(f.fetchMock)).toEqual([LOGOUT, ENROLL, CONFIRM, LOGOUT]);
    expect(f.flags.isDeviceEnrolled()).toBe(false);
    expect(f.flags.getDeviceUser()).toBeNull();
  });

  it("stale() already true when enroll is called: nothing is sent (G5)", async () => {
    const f = await fx({ locks }, ok());
    await f.device.enroll(() => true, USER);
    expect(f.fetchMock).not.toHaveBeenCalled();
    expect(f.flags.isDeviceEnrolled()).toBe(false);
  });

  it.runIf(locks)("checks again inside the lock: stale() turned true while waiting, nothing is sent (G5)", async () => {
    const f = await fx({ locks }, ok());
    let isStale = false;
    const held = await (f.locks as NonNullable<typeof f.locks>).hold();
    const p = f.device.enroll(() => isStale, USER);
    await flush();
    isStale = true;
    held.release();
    await p;
    expect(f.fetchMock).not.toHaveBeenCalled();
    expect(f.flags.isDeviceEnrolled()).toBe(false);
  });

  it.runIf(locks)("checks again inside the lock: device_enroll_after began blocking while waiting, nothing is sent (G5)", async () => {
    const f = await fx({ locks }, ok());
    const held = await (f.locks as NonNullable<typeof f.locks>).hold();
    const p = f.device.enroll(stale(), USER);
    await flush();
    f.flags.setDeviceEnrollAfter(new Date(Date.now() + HOUR).toISOString());
    held.release();
    await p;
    expect(f.fetchMock).not.toHaveBeenCalled();
    expect(f.flags.isDeviceEnrolled()).toBe(false);
  });

  it("confirmation 200 with the matching id stores device_user with the flag (G2)", async () => {
    const f = await fx({ locks }, ok());
    await f.device.enroll(stale(), USER);
    expect(f.flags.getDeviceUser()).toBe(USER);
    expect(f.flags.isDeviceEnrolled()).toBe(true);
  });

  it.each([
    ["another id", () => jsonResponse({ id: "someone-else" })],
    ["a 401", () => markedResponse(401, "session")],
    ["no answer", () => networkError() as unknown as Response],
  ] as Array<[string, () => Response]>)("a confirmation with %s stores no device_user (G2)", async (_n, make) => {
    const f = await fx({ locks }, withRoutes({ [CONFIRM]: make }));
    await f.device.enroll(stale(), USER);
    expect(f.flags.getDeviceUser()).toBeNull();
    expect(f.flags.isDeviceEnrolled()).toBe(false);
  });

  it.each([
    ["401", () => markedResponse(401, "session")],
    ["403", () => markedResponse(403, "client")],
    ["500", () => emptyResponse(500)],
    ["an opaque redirect", () => realOpaqueRedirect()],
  ] as Array<[string, () => Response]>)("confirmation %s: ends the device, no flag, device_enroll_after = now + 24 h", async (_n, make) => {
    const f = await fx({ locks }, withRoutes({ [CONFIRM]: make }));
    const before = Date.now();
    await f.device.enroll(stale(), USER);
    const after = Date.now();
    expect(sentTo(f.fetchMock)).toEqual([LOGOUT, ENROLL, CONFIRM, LOGOUT]);
    expect(f.flags.isDeviceEnrolled()).toBe(false);
    expectAfter(f, DAY, before, after);
    expect(f.flags.isDeviceEnrollBlocked(new Date())).toBe(true);
  });

  it("confirmation with no answer: nothing (no flag, no block, no end); the next start ends the orphan", async () => {
    const f = await fx({ locks }, withRoutes({ [CONFIRM]: networkError() }));
    await expect(f.device.enroll(stale(), USER)).resolves.toBeUndefined();
    expect(sentTo(f.fetchMock)).toEqual([LOGOUT, ENROLL, CONFIRM]);
    expect(f.flags.isDeviceEnrolled()).toBe(false);
    expect(f.flags.getDeviceEnrollAfter()).toBeNull();
    expect(f.flags.isDeviceEndPending()).toBe(false);
  });

  it("confirmation that stalls before its headers: nothing, after DEVICE_STALL_MS", async () => {
    vi.useFakeTimers();
    const f = await fx({ locks }, withRoutes({ [CONFIRM]: hangUntilAbort }));
    const o = observe(f.device.enroll(stale(), USER));
    await vi.advanceTimersByTimeAsync(f.device.DEVICE_STALL_MS - 1);
    expect(o.settled()).toBeNull();
    await vi.advanceTimersByTimeAsync(1);
    expect((await o.done).ok).toBe(true);
    expect(sentTo(f.fetchMock)).toEqual([LOGOUT, ENROLL, CONFIRM]);
    expect(f.flags.isDeviceEnrolled()).toBe(false);
    expect(f.flags.getDeviceEnrollAfter()).toBeNull();
  });

  it("confirmation whose body stalls: nothing, after DEVICE_STALL_MS", async () => {
    vi.useFakeTimers();
    const stallBody: RouteAnswer = (init) =>
      fakeResponse(
        () =>
          new Promise((_r, reject) => {
            init?.signal?.addEventListener("abort", () => reject(init.signal?.reason), { once: true });
          }),
        200,
      );
    const f = await fx({ locks }, withRoutes({ [CONFIRM]: stallBody }));
    const o = observe(f.device.enroll(stale(), USER));
    await vi.advanceTimersByTimeAsync(f.device.DEVICE_STALL_MS);
    expect((await o.done).ok).toBe(true);
    expect(f.flags.isDeviceEnrolled()).toBe(false);
    expect(f.flags.getDeviceEnrollAfter()).toBeNull();
    expect(sentTo(f.fetchMock)).toEqual([LOGOUT, ENROLL, CONFIRM]);
  });

  it("enroll 404: device_enroll_after = now + 1 h, no flag, no confirmation", async () => {
    const f = await fx({ locks }, withRoutes({ [ENROLL]: markedResponse(404, "off") }));
    const before = Date.now();
    await f.device.enroll(stale(), USER);
    const after = Date.now();
    expect(sentTo(f.fetchMock)).toEqual([LOGOUT, ENROLL]);
    expectAfter(f, HOUR, before, after);
    expect(f.flags.isDeviceEnrolled()).toBe(false);
  });

  it.each([
    ["403", () => emptyResponse(403)],
    ["429", () => emptyResponse(429)],
    ["500", () => emptyResponse(500)],
    ["an opaque redirect", () => opaqueRedirect()],
    ["no answer", () => networkError() as unknown as Response],
  ] as Array<[string, () => Response]>)("enroll %s: nothing (no flag, no block, no end)", async (_n, make) => {
    const f = await fx({ locks }, withRoutes({ [ENROLL]: make }));
    await expect(f.device.enroll(stale(), USER)).resolves.toBeUndefined();
    expect(sentTo(f.fetchMock)).toEqual([LOGOUT, ENROLL]);
    expect(f.flags.isDeviceEnrolled()).toBe(false);
    expect(f.flags.getDeviceEnrollAfter()).toBeNull();
    expect(f.flags.isDeviceEndPending()).toBe(false);
  });

  // H2 (TDD 10.4b): a device ended from a list stays ended until a newer Access login. The 403 carries
  // X-Trips-Device: login-required and is treated as any 403: no flag, no back-off, no end.
  it("enroll 403 with login-required (H2): no flag, no back-off, no end; the next start sends the POST again", async () => {
    const f = await fx(
      { locks },
      withRoutes({ [ENROLL]: [markedResponse(403, "login-required", { error: "Sign in again" }), jsonResponse({ id: "device-1" }, 201)] }),
    );
    await expect(f.device.enroll(stale(), USER)).resolves.toBeUndefined();
    expect(sentTo(f.fetchMock)).toEqual([LOGOUT, ENROLL]);
    expect(f.flags.isDeviceEnrolled()).toBe(false);
    expect(f.flags.getDeviceEnrollAfter()).toBeNull();
    expect(f.flags.isDeviceEndPending()).toBe(false);
    // The next start (after a real login): nothing blocks it.
    await f.device.enroll(stale(), USER);
    expect(sentTo(f.fetchMock)).toEqual([LOGOUT, ENROLL, LOGOUT, ENROLL, CONFIRM]);
    expect(f.flags.isDeviceEnrolled()).toBe(true);
  });

  // H7 (TDD 10.4b): blocked storage must not enroll at every start.
  it("blocked storage (device_enrolled does not read back): one POST, the orphan end and one quiet end; a second enroll sends nothing", async () => {
    const f = await fx({ locks }, ok());
    class BlockedFlag extends MemoryStorage {
      setItem(key: string, value: string): void {
        if (key === "device_enrolled") return;
        super.setItem(key, value);
      }
    }
    vi.stubGlobal("localStorage", new BlockedFlag());
    await f.device.enroll(stale(), USER);
    expect(sentTo(f.fetchMock)).toEqual([LOGOUT, ENROLL, CONFIRM, LOGOUT]);
    expect(f.flags.isDeviceEnrolled()).toBe(false);
    f.fetchMock.mockClear();
    await f.device.enroll(stale(), USER);
    expect(f.fetchMock).not.toHaveBeenCalled();
  });

  it.runIf(locks)("a lock not granted within LOCK_WAIT_MS: does nothing this start, and still resolves", async () => {
    vi.useFakeTimers();
    const f = await fx({ locks }, ok());
    const held = await (f.locks as NonNullable<typeof f.locks>).hold();
    const o = observe(f.device.enroll(stale(), USER));
    await vi.advanceTimersByTimeAsync(f.device.LOCK_WAIT_MS);
    expect(await o.done).toEqual({ ok: true, value: undefined });
    expect(f.fetchMock).not.toHaveBeenCalled();
    expect(f.flags.isDeviceEnrolled()).toBe(false);
    held.release();
  });

  it("requests: POST /api/auth/device on the Access entrance, the client header, credentials include, never follows a redirect", async () => {
    const f = await fx({ locks }, ok());
    await f.device.enroll(stale(), USER);
    const i = sentTo(f.fetchMock).indexOf(ENROLL);
    const { init } = fetchCall(f.fetchMock, i);
    expect(init?.credentials).toBe("include");
    expect(init?.redirect).toBe("manual");
    expect(sentHeaders(f.fetchMock, i)["X-Trips-Client"]).toBe("pwa");
    const c = fetchCall(f.fetchMock, sentTo(f.fetchMock).indexOf(CONFIRM));
    expect(c.init?.credentials).toBe("include");
    expect(c.init?.redirect).toBe("manual");
  });

  it("dev header: only on the Access entrance (the enrollment), never on the device entrance", async () => {
    const f = await fx({ locks }, ok());
    localStorage.setItem("dev_user_email", "dev@example.test");
    await f.device.enroll(stale(), USER);
    const calls = sentTo(f.fetchMock);
    expect(sentHeaders(f.fetchMock, calls.indexOf(ENROLL))["X-Dev-User-Email"]).toBe("dev@example.test");
    expect(sentHeaders(f.fetchMock, calls.indexOf(LOGOUT))["X-Dev-User-Email"]).toBeUndefined();
    expect(sentHeaders(f.fetchMock, calls.indexOf(CONFIRM))["X-Dev-User-Email"]).toBeUndefined();
  });

  it("in a non-DEV build no request carries the dev header", async () => {
    const f = await fx({ locks, dev: false }, ok());
    localStorage.setItem("dev_user_email", "dev@example.test");
    await f.device.enroll(stale(), USER);
    expect(f.fetchMock).toHaveBeenCalledTimes(3);
    for (let i = 0; i < 3; i++) {
      expect(sentHeaders(f.fetchMock, i)["X-Dev-User-Email"]).toBeUndefined();
      expect(sentHeaders(f.fetchMock, i)["X-Trips-Client"]).toBe("pwa");
    }
  });
});

// ---------------------------------------------------------------------------
// endDevice
// ---------------------------------------------------------------------------

describe.each(MODES)("endDevice, %s", (_name, locks) => {
  const enrolled = (f: Fx) => f.flags.setDeviceEnrolled(new Date().toISOString());

  it.each([
    ["204", () => emptyResponse(204)],
    ["404 with X-Trips-Device: off", () => markedResponse(404, "off")],
    ["an opaque redirect", () => opaqueRedirect()],
  ] as Array<[string, () => Response]>)("%s: ended, device_end_pending cleared, flag removed", async (_n, make) => {
    const f = await fx({ locks }, { [LOGOUT]: make });
    enrolled(f);
    f.flags.setDeviceEndPending();
    expect(await f.device.endDevice()).toEqual({ ended: true });
    expect(f.flags.isDeviceEndPending()).toBe(false);
    expect(f.flags.isDeviceEnrolled()).toBe(false);
  });

  it.each([
    ["429", () => emptyResponse(429)],
    ["500", () => emptyResponse(500)],
    ["503", () => emptyResponse(503)],
    ["403", () => markedResponse(403, "client")],
    ["an unmarked 404", () => emptyResponse(404)],
  ] as Array<[string, () => Response]>)("%s: not ended, device_end_pending set, flag removed", async (_n, make) => {
    const f = await fx({ locks }, { [LOGOUT]: make });
    enrolled(f);
    expect(await f.device.endDevice()).toEqual({ ended: false });
    expect(f.flags.isDeviceEndPending()).toBe(true);
    expect(f.flags.isDeviceEnrolled()).toBe(false);
  });

  it("no answer: rejects, device_end_pending set, flag removed", async () => {
    const f = await fx({ locks }, { [LOGOUT]: networkError() });
    enrolled(f);
    await expect(f.device.endDevice()).rejects.toThrow("Failed to fetch");
    expect(f.flags.isDeviceEndPending()).toBe(true);
    expect(f.flags.isDeviceEnrolled()).toBe(false);
  });

  it("a stall past DEVICE_STALL_MS: rejects with a TimeoutError, device_end_pending set", async () => {
    vi.useFakeTimers();
    const f = await fx({ locks }, { [LOGOUT]: hangUntilAbort });
    enrolled(f);
    const o = observe(f.device.endDevice());
    await vi.advanceTimersByTimeAsync(f.device.DEVICE_STALL_MS);
    const r = await o.done;
    expect(r.ok).toBe(false);
    expect(f.device.isTimeoutError(!r.ok && r.error)).toBe(true);
    expect(f.flags.isDeviceEndPending()).toBe(true);
    expect(f.flags.isDeviceEnrolled()).toBe(false);
  });

  it.runIf(locks)("a lock not granted within LOCK_WAIT_MS: rejects with a TimeoutError, device_end_pending set, nothing sent", async () => {
    vi.useFakeTimers();
    const f = await fx({ locks }, {});
    enrolled(f);
    const held = await (f.locks as NonNullable<typeof f.locks>).hold();
    const o = observe(f.device.endDevice());
    await vi.advanceTimersByTimeAsync(f.device.LOCK_WAIT_MS);
    const r = await o.done;
    expect(r.ok).toBe(false);
    expect(f.device.isTimeoutError(!r.ok && r.error)).toBe(true);
    expect(f.flags.isDeviceEndPending()).toBe(true);
    expect(f.flags.isDeviceEnrolled()).toBe(false);
    expect(f.fetchMock).not.toHaveBeenCalled();
    held.release();
  });

  it("removes the flag first: gone at once, before the lock is had and before the request is sent", async () => {
    const seen: boolean[] = [];
    const f = await fx(
      { locks },
      {
        [LOGOUT]: () => {
          seen.push(f.flags.isDeviceEnrolled());
          return emptyResponse(204);
        },
      },
    );
    enrolled(f);
    const held = locks ? await (f.locks as NonNullable<typeof f.locks>).hold() : null;
    const p = f.device.endDevice();
    expect(f.flags.isDeviceEnrolled()).toBe(false);
    if (held) {
      await flush();
      expect(f.fetchMock).not.toHaveBeenCalled();
      held.release();
    }
    await p;
    expect(seen).toEqual([false]);
  });

  it("is sent whether or not the flag is set", async () => {
    const f = await fx({ locks }, { [LOGOUT]: emptyResponse(204) });
    expect(f.flags.isDeviceEnrolled()).toBe(false);
    expect(await f.device.endDevice()).toEqual({ ended: true });
    expect(sentTo(f.fetchMock)).toEqual([LOGOUT]);
  });

  it("the request: POST to the logout address, credentials include, client header, no dev header", async () => {
    const f = await fx({ locks }, { [LOGOUT]: emptyResponse(204) });
    localStorage.setItem("dev_user_email", "dev@example.test");
    await f.device.endDevice();
    const { init } = fetchCall(f.fetchMock);
    expect(init?.method).toBe("POST");
    expect(init?.credentials).toBe("include");
    expect(init?.redirect).toBe("manual");
    expect(sentHeaders(f.fetchMock)).toEqual({ "X-Trips-Client": "pwa" });
  });

  it("an endDevice started while an exchange runs: with locks it waits for the exchange; without, it does not", async () => {
    const gate = deferred<Response>();
    const f = await fx({ locks }, { [EXCHANGE]: () => gate.promise, [LOGOUT]: emptyResponse(204) });
    const ex = f.device.exchange(0);
    await flush();
    expect(sentTo(f.fetchMock)).toEqual([EXCHANGE]);
    const ending = f.device.endDevice();
    await flush();
    if (locks) expect(sentTo(f.fetchMock)).toEqual([EXCHANGE]);
    else expect(sentTo(f.fetchMock)).toEqual([EXCHANGE, LOGOUT]);
    gate.resolve(emptyResponse(200));
    await ex;
    expect(await ending).toEqual({ ended: true });
    expect(sentTo(f.fetchMock)).toEqual([EXCHANGE, LOGOUT]);
  });

  it.runIf(locks)("the logout is sent only after the lock holder is done, whichever window holds it", async () => {
    const f = await fx({ locks }, { [LOGOUT]: emptyResponse(204) });
    const held = await (f.locks as NonNullable<typeof f.locks>).hold();
    const p = f.device.endDevice();
    await flush();
    expect(f.fetchMock).not.toHaveBeenCalled();
    held.release();
    expect(await p).toEqual({ ended: true });
  });
});

// ---------------------------------------------------------------------------
// the locks
// ---------------------------------------------------------------------------

describe.each(MODES)("locks, %s", (_name, locks) => {
  it("exchange, enroll and endDevice use the lock named trips-device where navigator.locks exists, and none where it does not", async () => {
    const f = await fx(
      { locks },
      { [EXCHANGE]: emptyResponse(200), [LOGOUT]: emptyResponse(204), [ENROLL]: jsonResponse({ id: "d" }, 201), [CONFIRM]: jsonResponse({ id: USER }) },
    );
    await f.device.exchange(0);
    await f.device.endDevice();
    await f.device.enroll(() => false, USER);
    if (locks) {
      // exchange, endDevice, enroll (which ends its orphan inside its own lock, not through a second request)
      expect(f.locks?.requested).toEqual(["trips-device", "trips-device", "trips-device"]);
    } else {
      expect(f.locks).toBeNull();
    }
    expect(f.flags.isDeviceEnrolled()).toBe(true);
  });

  it("code inside the lock never asks for it again: enroll with an orphan end does not deadlock", async () => {
    const f = await fx(
      { locks },
      { [LOGOUT]: emptyResponse(204), [ENROLL]: jsonResponse({ id: "d" }, 201), [CONFIRM]: jsonResponse({ id: "other" }) },
    );
    await f.device.enroll(() => false, USER);
    expect(sentTo(f.fetchMock)).toEqual([LOGOUT, ENROLL, CONFIRM, LOGOUT]);
    if (locks) expect(f.locks?.requested).toHaveLength(1);
  });
});

// ---------------------------------------------------------------------------
// deviceIdle
// ---------------------------------------------------------------------------

describe("deviceIdle", () => {
  it("resolves at once when nothing runs", async () => {
    const f = await fx({}, {});
    await f.device.deviceIdle();
  });

  it.each([
    ["enroll", (f: Fx) => f.device.enroll(() => false, USER), LOGOUT],
    ["exchange", (f: Fx) => f.device.exchange(0), EXCHANGE],
    ["endDevice", (f: Fx) => f.device.endDevice(), LOGOUT],
  ] as Array<[string, (f: Fx) => Promise<unknown>, string]>)("waits for a running %s", async (_n, start, key) => {
    const gate = deferred<Response>();
    const f = await fx({}, { [key]: () => gate.promise, [ENROLL]: jsonResponse({ id: "d" }, 201), [CONFIRM]: jsonResponse({ id: USER }) });
    const run = observe(start(f));
    await flush();
    const idle = observe(f.device.deviceIdle());
    await flush();
    expect(idle.settled()).toBeNull();
    gate.resolve(emptyResponse(key === EXCHANGE ? 200 : 204));
    await run.done;
    await idle.done;
    expect(idle.settled()).toEqual({ ok: true, value: undefined });
  });

  it("waits for a run that fails, and does not reject", async () => {
    const gate = deferred<Response>();
    const f = await fx({}, { [EXCHANGE]: () => gate.promise });
    const run = observe(f.device.exchange(0));
    const idle = observe(f.device.deviceIdle());
    await flush();
    expect(idle.settled()).toBeNull();
    gate.reject(networkError());
    await run.done;
    expect(await idle.done).toEqual({ ok: true, value: undefined });
  });

  it("resolves after LOCK_WAIT_MS at the latest, though the run never settles", async () => {
    vi.useFakeTimers();
    // A fetch that ignores its signal: nothing ends this exchange.
    const f = await fx({ locks: false }, { [EXCHANGE]: () => new Promise<Response>(() => {}) });
    void f.device.exchange(0).catch(() => undefined);
    const idle = observe(f.device.deviceIdle());
    await vi.advanceTimersByTimeAsync(f.device.LOCK_WAIT_MS - 1);
    expect(idle.settled()).toBeNull();
    await vi.advanceTimersByTimeAsync(1);
    expect(await idle.done).toEqual({ ok: true, value: undefined });
  });
});

// ---------------------------------------------------------------------------
// the request headers, once more in a tab-less build
// ---------------------------------------------------------------------------

describe("requests of the module (TDD 10.3)", () => {
  it("in a non-DEV build the exchange and the logout carry the client header and no dev header", async () => {
    const f = await fx({ dev: false }, { [EXCHANGE]: emptyResponse(200), [LOGOUT]: emptyResponse(204) });
    localStorage.setItem("dev_user_email", "dev@example.test");
    await f.device.exchange(0);
    await f.device.endDevice();
    for (let i = 0; i < 2; i++) {
      expect(sentHeaders(f.fetchMock, i)).toEqual({ "X-Trips-Client": "pwa" });
      expect(fetchCall(f.fetchMock, i).init?.credentials).toBe("include");
    }
  });

  it("a hanging fetch is aborted by its own stall limit (the signal is passed)", async () => {
    vi.useFakeTimers();
    const hang = stubFetch(fetchHanging());
    vi.resetModules();
    const f = await freshDevice({ locks: false });
    stubFetch(hang);
    const o = observe(f.device.exchange(0));
    await vi.advanceTimersByTimeAsync(f.device.DEVICE_STALL_MS);
    expect((await o.done).ok).toBe(false);
    expect(hang).toHaveBeenCalledTimes(1);
  });
});
