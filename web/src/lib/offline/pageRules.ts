/**
 * The decisions the pages and the banner make about the connection (TDD 11.7), as pure functions:
 * no React, no timers, no globals. The page reads the clock, its refs and the stores, asks here, and
 * acts on the answer. Imports are types only.
 */
import type { ConnectionState } from "./connection";
import type { AuthStatus } from "./authDecision";

// ---------------------------------------------------------------------------------------------
// Spacing of automatic live loads
// ---------------------------------------------------------------------------------------------

/** A page starts an automatic live load for one key (page, trip, user) at most once in this time. */
export const LIVE_RELOAD_GAP_MS = 15_000;

/**
 * How the last live load for the key ended.
 * - `ok`: it finished and its data was put on screen.
 * - `connection`: it failed on the connection (`isConnectionChange`).
 * - `failed`: it failed in another way (an answer such as 403, 404, a bad body).
 * - `running`: it has started and not finished.
 */
export type LiveLoadOutcome = "ok" | "connection" | "failed" | "running";

export interface AutoLoadInput {
  /** `Date.now()` at the time of the question. */
  now: number;
  /** When the last live load for this key started, automatic or explicit; null if none has. */
  lastStartAt: number | null;
  /** How that load ended; null if none has started. */
  last: LiveLoadOutcome | null;
  /** Live data from a load for this key (page, trip, user) is on screen now. */
  liveOnScreen: boolean;
  /** The user pressed Retry (or otherwise asked): always loads. */
  explicit: boolean;
}

export type AutoLoadDecision =
  | { kind: "load" }
  | { kind: "skip" }
  /** Arm one timer for `ms` (always `1..LIVE_RELOAD_GAP_MS`), show the error with Retry, then ask again. */
  | { kind: "wait"; ms: number };

/**
 * May a live load for this key start now?
 *
 * - `explicit`: `load`.
 * - No earlier load (`lastStartAt` or `last` is null): `load`.
 * - The last one is `running`: `skip`, whatever the time (one load per key at a time).
 * - The gap is over (`now - lastStartAt >= LIVE_RELOAD_GAP_MS`): `load`.
 * - Inside the gap and the last one was `ok`: `skip` when live data is on screen, else `load` (the
 *   data was dropped, so there is nothing to protect).
 * - Inside the gap and the last one failed (`connection` or `failed`): `wait` for what remains.
 *
 * `ms` is the remaining gap rounded up to a whole millisecond, so at least 1, and at most the gap:
 * a clock that moved backwards (`now < lastStartAt`) would leave more than the gap, and is capped.
 */
export function autoLoadDecision(input: AutoLoadInput): AutoLoadDecision {
  const { now, lastStartAt, last, liveOnScreen, explicit } = input;
  if (explicit) return { kind: "load" };
  if (lastStartAt === null || last === null) return { kind: "load" };
  if (last === "running") return { kind: "skip" };
  const remaining = Math.ceil(LIVE_RELOAD_GAP_MS - (now - lastStartAt));
  if (remaining <= 0) return { kind: "load" };
  if (last === "ok") return liveOnScreen ? { kind: "skip" } : { kind: "load" };
  return { kind: "wait", ms: Math.min(remaining, LIVE_RELOAD_GAP_MS) };
}

// ---------------------------------------------------------------------------------------------
// What a trip page shows when the state is not `live`
// ---------------------------------------------------------------------------------------------

/** FDD wording, installed app: no saved copy of this trip. */
export const TRIP_NOT_SAVED_NOTICE = "This trip isn't saved on this device. Connect to open it.";
/** FDD wording, browser tab: nothing is kept. */
export const TRIP_NEEDS_CONNECTION_NOTICE = "A connection is needed to open this trip.";

export interface NotLiveViewInput {
  installed: boolean;
  /** The signed-in user's id; null when no user is set. */
  userId: string | null;
  /** The store holds a bundle for this trip and this user. */
  hasBundle: boolean;
  /** The trip, participants and items on screen came from a completed live load for this trip id and this user id. */
  liveOnScreen: boolean;
  /** Installed app: `offline.status(userId)` is not null, that is, the store still belongs to this user. Ignored in a tab. */
  storeOwnedByUser: boolean;
}

export type NotLiveView =
  /** Show the saved bundle (read-only). */
  | { kind: "saved" }
  /** Keep the live data on screen (read-only). */
  | { kind: "keep" }
  /** Show nothing of the trip; show `text` with the link back. */
  | { kind: "notice"; which: "installed" | "tab"; text: string };

/**
 * What a trip page shows when the connection state is not `live`.
 *
 * 1. A bundle exists: `saved`.
 * 2. Live data for this trip and user is on screen, and either this is a tab with a user set, or this
 *    is the installed app with a user whose store is still theirs: `keep`.
 * 3. Otherwise `notice`, the installed wording in the installed app and the tab wording in a tab.
 *
 * A store emptied by a sign-out in another window gives `storeOwnedByUser === false`, so the
 * installed app answers `notice` and the trip is dropped, never `keep`.
 */
export function notLiveView(input: NotLiveViewInput): NotLiveView {
  const { installed, userId, hasBundle, liveOnScreen, storeOwnedByUser } = input;
  if (hasBundle) return { kind: "saved" };
  if (liveOnScreen && (installed ? userId !== null && storeOwnedByUser : userId !== null)) {
    return { kind: "keep" };
  }
  return installed
    ? { kind: "notice", which: "installed", text: TRIP_NOT_SAVED_NOTICE }
    : { kind: "notice", which: "tab", text: TRIP_NEEDS_CONNECTION_NOTICE };
}

// ---------------------------------------------------------------------------------------------
// Read-only
// ---------------------------------------------------------------------------------------------

/**
 * True unless the state is `live` and the data on screen is not a saved copy. Write controls come
 * back when fresh data has loaded, not when the state flips.
 */
export function isReadOnly(conn: ConnectionState, showingSaved: boolean): boolean {
  return conn !== "live" || showingSaved;
}

// ---------------------------------------------------------------------------------------------
// Write-through
// ---------------------------------------------------------------------------------------------

export interface WriteThroughInput {
  installed: boolean;
  userId: string | null | undefined;
  /** The trip id of the route. */
  tripId: string | null | undefined;
  /** `getConnectionState()` read now, not the rendered value. */
  conn: ConnectionState;
  /** A sign-out has started: nothing may be written. */
  signingOut: boolean;
  /** The trip on screen. */
  trip: { id: string } | null;
  participants: ReadonlyArray<{ tripId: string }>;
  items: ReadonlyArray<{ tripId: string }>;
  /**
   * Where the data on screen came from, set in the same block as the state of one completed load
   * (`kind: "live"` only after the load finished). Null when unknown.
   */
  source: { kind: "live" | "saved"; tripId: string; userId: string | null | undefined } | null;
  /** This exact trip, participants and items were already handed to `saveLoadedTrip`. */
  alreadyWritten: boolean;
}

/**
 * The guard of TDD 11.4. True only when all hold: installed; a user id; a trip id; a trip on screen;
 * the state is `live` now; not signing out; the data came from one completed live load whose trip id
 * and user id equal the current ones; `trip.id` is the route's trip id; every participant and every
 * itinerary carries that trip id; and this exact data has not been written already.
 */
export function shouldWriteThrough(input: WriteThroughInput): boolean {
  const { installed, userId, tripId, conn, signingOut, trip, participants, items, source, alreadyWritten } = input;
  if (!installed || !userId || !tripId || !trip) return false;
  if (conn !== "live" || signingOut) return false;
  if (!source || source.kind !== "live" || source.tripId !== tripId || source.userId !== userId) return false;
  if (trip.id !== tripId) return false;
  if (!participants.every((p) => p.tripId === tripId)) return false;
  if (!items.every((i) => i.tripId === tripId)) return false;
  return !alreadyWritten;
}

// ---------------------------------------------------------------------------------------------
// Banner
// ---------------------------------------------------------------------------------------------

export interface BannerInput {
  conn: ConnectionState;
  installed: boolean;
  /** `status.tripCount`; null while the store status is not known yet. */
  tripCount: number | null;
  /** The last sync time already formatted (`formatDateTime`); null when there is no sync record. */
  syncedAt: string | null;
}

export interface BannerView {
  text: string;
  /** `retry` calls `refreshUser()`, `signin` calls `signIn()`. */
  button: "retry" | "signin";
}

/**
 * The banner of FDD 5.6, or null when `conn` is `live`. "Saved" means `tripCount > 0`. The input has
 * no owner or identity field.
 *
 * | conn | installed | tripCount | text | button |
 * |---|---|---|---|---|
 * | offline | no | any | Offline. Trips are saved only in the installed app. | retry |
 * | offline | yes | > 0 | Offline. Showing trips saved {syncedAt}. | retry |
 * | offline | yes | 0 | Offline. No trips are saved on this device. | retry |
 * | offline | yes | null | Offline. | retry |
 * | signin_needed | yes | > 0 | Signed out. Showing trips saved {syncedAt}. | signin |
 * | signin_needed | yes | 0 | Signed out. | signin |
 * | signin_needed | yes | null | Signed out. | signin |
 * | signin_needed | no | any | Signed out. | signin |
 *
 * With `tripCount > 0` and no `syncedAt` the time is left out: "... trips saved on this device."
 * With the status unknown the installed app claims nothing about what is saved.
 */
export function bannerText(input: BannerInput): BannerView | null {
  const { conn, installed, tripCount, syncedAt } = input;
  if (conn === "live") return null;
  const saved = installed && tripCount !== null && tripCount > 0;
  const when = syncedAt ? syncedAt : "on this device";
  if (conn === "offline") {
    if (!installed) return { text: "Offline. Trips are saved only in the installed app.", button: "retry" };
    if (saved) return { text: `Offline. Showing trips saved ${when}.`, button: "retry" };
    if (tripCount === null) return { text: "Offline.", button: "retry" };
    return { text: "Offline. No trips are saved on this device.", button: "retry" };
  }
  if (saved) return { text: `Signed out. Showing trips saved ${when}.`, button: "signin" };
  return { text: "Signed out.", button: "signin" };
}

// ---------------------------------------------------------------------------------------------
// The screen when there is no user
// ---------------------------------------------------------------------------------------------

export type NoUserScreen = "loading" | "offline" | "signin" | "signed_out" | "no_access" | "failure";

/**
 * The screen `NoUser` renders for each of the fifteen combinations. Every result except `loading`
 * has a control (Retry, Sign in or Sign out).
 *
 * | status | offline | signin_needed | live |
 * |---|---|---|---|
 * | loading | loading | loading | loading |
 * | ready | offline | signin | failure |
 * | error | offline | failure | failure |
 * | signed_out | signed_out | signed_out | signed_out |
 * | no_access | no_access | no_access | no_access |
 *
 * `failure` for `ready` while `live` also occurs for a moment on the success path, so the page shows
 * it only after one second of "Loading..." (TDD 11.7).
 */
export function noUserScreen(status: AuthStatus, conn: ConnectionState): NoUserScreen {
  switch (status) {
    case "loading":
      return "loading";
    case "no_access":
      return "no_access";
    case "signed_out":
      return "signed_out";
    case "ready":
    case "error":
      if (conn === "offline") return "offline";
      if (conn === "signin_needed" && status === "ready") return "signin";
      return "failure";
  }
}
