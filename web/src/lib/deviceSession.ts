// The device session in the app (DEVICE_SESSION_TDD 10.3). A browser that is the installed app
// enrolls a device after a sign-in, and from then on talks to the device entrance (`/api/device/*`),
// which accepts a session cookie instead of an Access session. The cookies are HttpOnly: the app
// cannot read them and does not try. `device_enrolled` (flags.ts) is its only knowledge of them.
//
// This module imports nothing from `api.ts`, so `api.ts` can import it without a cycle. It sends its
// own requests with `fetch` and reports no outcome to the connection store: `request()` does that
// for its callers. Every URL is relative.

import { INSTALLED } from "./offline/env";
import {
  bumpDeviceExchangedAt,
  clearDeviceEndPending,
  clearDeviceEnrollAfter,
  clearDeviceEnrolled,
  getDeviceExchangedAt,
  isDeviceEndPending,
  isDeviceEnrolled,
  isDeviceEnrollBlocked,
  setDeviceEndPending,
  setDeviceEnrollAfter,
  setDeviceEnrolled,
  setDeviceUser,
} from "./offline/flags";

/** Which entrance a request goes to. Defined here so `api.ts` imports it and not the other way round. */
export type Mount = "access" | "device";
export type ExchangeResult = "renewed" | "refused" | "off" | { failed: number };

/** How long a request of this module may stall before its headers (and the confirmation, before its body). */
export const DEVICE_STALL_MS = 5_000;
/** How long to wait for the cross-window lock, and the longest `deviceIdle()` waits. */
export const LOCK_WAIT_MS = 10_000;

const LOCK_NAME = "trips-device";
const HOUR_MS = 60 * 60 * 1000;
/** After a failed confirmation, enrolling is paused (H3). */
const AFTER_FAILED_ENROLLMENT_MS = 24 * HOUR_MS;
/** After a refused exchange that had no device cookie at all (lost cookies), enrolling is paused (G1). */
const AFTER_LOST_COOKIES_MS = 24 * HOUR_MS;
const AFTER_SWITCHED_OFF_MS = HOUR_MS;

/** The header the wrapper and the middleware mark their own answers with (TDD 7.1, 7.3). */
const MARKER_HEADER = "X-Trips-Device";
/** The client header every request of the device flow carries (TDD 7.4). */
const CLIENT_HEADER = { "X-Trips-Client": "pwa" } as const;

// ---------------------------------------------------------------------------
// Which entrance
// ---------------------------------------------------------------------------

/** "device" when INSTALLED and device_enrolled is set. A tab is always "access". */
export function currentMount(): Mount {
  return INSTALLED && isDeviceEnrolled() ? "device" : "access";
}

/** The value of `X-Trips-Device` on a response, or null. Tolerates a response-shaped object with no headers. */
export function deviceMarker(res: Response): string | null {
  return res.headers?.get(MARKER_HEADER) ?? null;
}

/** An Access redirect seen with `redirect: "manual"`. */
function isOpaqueRedirect(res: Response): boolean {
  return res.type === "opaqueredirect" || res.status === 0;
}

/** True for the error `fetch`, the stall limit or the lock gives when nothing answered in time. */
export function isTimeoutError(e: unknown): boolean {
  return typeof e === "object" && e !== null && (e as { name?: unknown }).name === "TimeoutError";
}

function timeoutError(what: string): DOMException {
  return new DOMException(what, "TimeoutError");
}

// ---------------------------------------------------------------------------
// Page-level state
// ---------------------------------------------------------------------------

let generation = 0;
let exchangePromise: Promise<ExchangeResult> | null = null;
/** Number of `endDevice()` calls that have not settled: the "ending" mark (M2). */
let endingCount = 0;
/** H7: set when `device_enrolled` did not read back after it was set. `enroll` then does nothing for the rest of the page. */
let enrollDisabled = false;
/** Every enroll(), exchange() and endDevice() of this page that has not settled (for deviceIdle). */
const running = new Set<Promise<unknown>>();

function track<T>(p: Promise<T>): Promise<T> {
  running.add(p);
  const done = () => {
    running.delete(p);
  };
  p.then(done, done);
  return p;
}

/** True while an `endDevice()` of this page has not settled: the "ending" mark (M2, G6). */
export function isDeviceEnding(): boolean {
  return endingCount > 0;
}

/** Counts exchanges this page completed with "renewed". */
export function exchangeGeneration(): number {
  return generation;
}

/** Resolves when no exchange of this page is running. Never rejects. */
export function exchangeSettled(): Promise<void> {
  const p = exchangePromise;
  if (p === null) return Promise.resolve();
  return p.then(
    () => undefined,
    () => undefined,
  );
}

/**
 * Resolves when no enroll(), exchange() or endDevice() of this page is running, or after
 * LOCK_WAIT_MS, whichever comes first. Never rejects.
 */
export function deviceIdle(): Promise<void> {
  if (running.size === 0) return Promise.resolve();
  return new Promise<void>((resolve) => {
    let finished = false;
    const finish = () => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(finish, LOCK_WAIT_MS);
    const check = () => {
      if (finished) return;
      if (running.size === 0) return finish();
      void Promise.allSettled([...running]).then(check);
    };
    check();
  });
}

// ---------------------------------------------------------------------------
// Locks
// ---------------------------------------------------------------------------

/**
 * Runs `fn` inside the "trips-device" lock where `navigator.locks` exists, so one exchange,
 * enrollment or sign-out runs at a time across windows (F3). Not being granted the lock within
 * LOCK_WAIT_MS rejects with a `TimeoutError`; `fn` does not run. Without Web Locks `fn` runs
 * unlocked, and the server rule of 6.4 covers the exchange race.
 */
async function withLock<T>(fn: () => Promise<T>): Promise<T> {
  const locks = typeof navigator === "undefined" ? undefined : navigator.locks;
  if (!locks || typeof locks.request !== "function") return fn();
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(timeoutError("The device lock was not granted")), LOCK_WAIT_MS);
  try {
    return await locks.request(LOCK_NAME, { signal: controller.signal }, async () => {
      clearTimeout(timer);
      return fn();
    });
  } finally {
    clearTimeout(timer);
  }
}

// ---------------------------------------------------------------------------
// Raw requests
// ---------------------------------------------------------------------------

/** Headers of a request of this module. In development only, the Access entrance also gets the dev email. */
function headersFor(mount: Mount): Record<string, string> {
  const headers: Record<string, string> = { ...CLIENT_HEADER };
  if (import.meta.env.DEV && mount === "access") {
    try {
      const devEmail = localStorage.getItem("dev_user_email");
      if (devEmail) headers["X-Dev-User-Email"] = devEmail;
    } catch {
      // storage blocked: no dev header
    }
  }
  return headers;
}

/**
 * One request with a stall limit before the headers; with `json`, the limit runs again for the
 * body. Rejects (a `TimeoutError` on a stall) when nothing answered. Never follows a redirect.
 */
async function send(
  url: string,
  method: "GET" | "POST",
  mount: Mount,
  json: boolean,
): Promise<{ res: Response; body?: unknown }> {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const arm = () => {
    if (timer !== undefined) clearTimeout(timer);
    timer = setTimeout(() => controller.abort(timeoutError("No answer")), DEVICE_STALL_MS);
  };
  arm();
  try {
    const res = await fetch(url, {
      method,
      credentials: "include",
      redirect: "manual",
      signal: controller.signal,
      headers: headersFor(mount),
    });
    // An opaque redirect has no readable body: it is an answer, never "no answer".
    if (!json || isOpaqueRedirect(res)) return { res };
    arm();
    let body: unknown;
    try {
      body = await res.json();
    } catch (cause) {
      // The server answered, but not with JSON: the caller sees an answer with no usable body.
      if (cause instanceof SyntaxError) return { res };
      throw cause;
    }
    return { res, body };
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

// ---------------------------------------------------------------------------
// Refusals
// ---------------------------------------------------------------------------

/**
 * Removes `device_enrolled` (and `device_user`) after a refusal. With `lostCookies`, which only an
 * exchange answered `401` with `X-Trips-Device: no-token` sets (the request had no device cookie at
 * all: the browser did not keep them, FDD 12.3), enrolling is also paused for 24 hours (G1). Every
 * other refusal (a revoke, an expiry, an operator or admin ending the device) leaves it free: the
 * next Access sign-in enrolls again. Used by a refused exchange and by a refused repeat in `request()`.
 */
export function forgetRefusedDevice(lostCookies = false): void {
  clearDeviceEnrolled();
  if (lostCookies) {
    setDeviceEnrollAfter(new Date(Date.now() + AFTER_LOST_COOKIES_MS).toISOString());
  }
}

// ---------------------------------------------------------------------------
// Exchange
// ---------------------------------------------------------------------------

async function runExchange(sentCounter: number): Promise<ExchangeResult> {
  // The ending mark (M2): a sign-out has begun. No request, and the caller treats it as a refusal.
  if (endingCount > 0) return "refused";
  return withLock(async (): Promise<ExchangeResult> => {
    if (endingCount > 0) return "refused";
    // Another window renewed after the refused request was sent (N6): nothing to do.
    if (getDeviceExchangedAt() > sentCounter) return "renewed";
    const { res } = await send("/api/device/session/exchange", "POST", "device", false);
    if (isOpaqueRedirect(res)) {
      clearDeviceEnrolled();
      return "off";
    }
    if (res.status === 200 || res.status === 409) {
      generation += 1;
      bumpDeviceExchangedAt();
      return "renewed";
    }
    if (res.status === 401) {
      forgetRefusedDevice(deviceMarker(res) === "no-token");
      return "refused";
    }
    if (res.status === 404 && deviceMarker(res) === "off") {
      clearDeviceEnrolled();
      return "off";
    }
    return { failed: res.status };
  });
}

/**
 * Renews the session. One at a time per page (a call while one runs gets the same promise) and
 * across windows. `sentCounter` is `device_exchanged_at` when the refused request was sent.
 * Rejects when nothing answered (no answer, the stall limit, the lock timeout): a lost
 * connection must not look like a refused device.
 */
export function exchange(sentCounter: number): Promise<ExchangeResult> {
  if (exchangePromise !== null) return exchangePromise;
  const p = runExchange(sentCounter);
  exchangePromise = p;
  const clear = () => {
    if (exchangePromise === p) exchangePromise = null;
  };
  p.then(clear, clear);
  return track(p);
}

// ---------------------------------------------------------------------------
// End
// ---------------------------------------------------------------------------

/**
 * The body of `endDevice()`, for callers that already hold the lock. Removes `device_enrolled`
 * first. Rejects only when nothing answered; both outcomes keep `device_end_pending` in step.
 */
async function endDeviceUnlocked(): Promise<{ ended: boolean }> {
  clearDeviceEnrolled();
  let res: Response;
  try {
    ({ res } = await send("/api/device/session/logout", "POST", "device", false));
  } catch (e) {
    setDeviceEndPending();
    throw e;
  }
  // 204: ended. A marked 404: the entrance is off and cleared the cookies. An opaque redirect:
  // there is no device entrance, so nothing to end.
  if (res.status === 204 || isOpaqueRedirect(res) || (res.status === 404 && deviceMarker(res) === "off")) {
    clearDeviceEndPending();
    return { ended: true };
  }
  setDeviceEndPending();
  return { ended: false };
}

/**
 * Ends this browser's device on the server and removes device_enrolled. Sent whether or not the
 * flag is set (a tab ends the installed app's device this way where they share cookies). Rejects
 * only when nothing answered (N1). Sets the ending mark before it waits for the lock.
 */
export async function endDevice(): Promise<{ ended: boolean }> {
  endingCount += 1;
  clearDeviceEnrolled();
  try {
    return await track(withLock(endDeviceUnlocked));
  } catch (e) {
    // endDeviceUnlocked records its own failures; a lock that was never granted ended nothing.
    setDeviceEndPending();
    throw e;
  } finally {
    endingCount -= 1;
  }
}

// ---------------------------------------------------------------------------
// Enrollment
// ---------------------------------------------------------------------------

/** Ends the device of a refused or surplus enrollment. A failure is recorded by `device_end_pending`. */
async function endQuietly(): Promise<void> {
  try {
    await endDeviceUnlocked();
  } catch {
    // nothing answered: device_end_pending is set and the next start retries
  }
}

async function runEnroll(stale: () => boolean, userId: string): Promise<void> {
  await withLock(async () => {
    // Checked again inside the lock, before anything is sent (G5): a sign-out began, another window
    // enrolled, a sign-out or a back-off is pending.
    if (
      enrollDisabled ||
      stale() ||
      isDeviceEnrolled() ||
      isDeviceEndPending() ||
      endingCount > 0 ||
      isDeviceEnrollBlocked(new Date())
    ) {
      return;
    }
    // Cookies left by a flag that was lost end their orphan row first (L6, R2).
    const orphan = await endDeviceUnlocked();
    if (!orphan.ended || isDeviceEndPending()) return;

    const { res: created } = await send("/api/auth/device", "POST", "access", false);
    if (created.status === 404) {
      setDeviceEnrollAfter(new Date(Date.now() + AFTER_SWITCHED_OFF_MS).toISOString());
      return;
    }
    // 403, 429, 5xx, an opaque redirect: no row was created.
    if (created.status !== 201) return;

    // A row exists and the cookies may be set.
    if (stale()) {
      await endQuietly();
      return;
    }
    let confirmed: { res: Response; body?: unknown };
    try {
      confirmed = await send("/api/device/auth/me", "GET", "device", true);
    } catch {
      // No answer: no flag. The next start ends this row as an orphan and tries again.
      return;
    }
    const { res, body } = confirmed;
    if (res.status === 200) {
      const id = typeof body === "object" && body !== null ? (body as { id?: unknown }).id : undefined;
      if (!stale() && typeof id === "string" && id === userId) {
        setDeviceUser(userId);
        setDeviceEnrolled(new Date().toISOString());
        if (!isDeviceEnrolled()) {
          // H7: the flag did not read back (blocked storage). The app would send every request to
          // the Access entrance and enroll again at every start, one orphan device each time. End
          // this one and stop enrolling in this page.
          enrollDisabled = true;
          await endQuietly();
          return;
        }
        clearDeviceEnrollAfter();
      } else {
        // The Access session changed between the start's identity and the enrollment (F9), or a sign-out began.
        await endQuietly();
      }
      return;
    }
    // 401 (the cookies did not stick), 403 (Origin or Host), 5xx, an opaque redirect (no Bypass).
    await endQuietly();
    setDeviceEnrollAfter(new Date(Date.now() + AFTER_FAILED_ENROLLMENT_MS).toISOString());
  });
}

/**
 * Called by `startSession` step 5 only, with the id of the user the start is about to show.
 * Installed only. Never rejects. Whenever it stops after a `201` (a sign-out began, or the
 * device is not this user's) it ends the new device itself before it returns.
 */
export function enroll(stale: () => boolean, userId: string): Promise<void> {
  if (!INSTALLED || enrollDisabled) return Promise.resolve();
  if (isDeviceEnrolled() || isDeviceEndPending() || isDeviceEnrollBlocked(new Date())) return Promise.resolve();
  const p = runEnroll(stale, userId).catch(() => undefined);
  return track(p);
}
