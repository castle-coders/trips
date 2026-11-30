// Session decisions (TDD 10.1, 10.4). Plain functions: they touch the store and the
// flags, never navigate and never touch React.

import { ApiError, isAccessRedirect, isUnreachable, type MeResponse } from "../api";
import { getConnectionState } from "./connection";
import {
  clearAutoSignInAt,
  clearLoginAttemptMark,
  isLoginAttemptMarked,
  markLoginAttempt,
  clearSignoutPending,
  getAutoSignInAt,
  getOwnerMirror,
  isAutoSignInSignedOut,
  isSignoutPending,
  getSignoutAttemptAt,
  isWipePending,
  markSignoutAttempt,
  setAutoSignInAt,
  setAutoSignInSignedOut,
  setSignoutPending,
} from "./flags";
import { inOfflineSet } from "./offlineSet";
import { createOffline } from "./index";
import * as store from "./store";
import type { Identity } from "./store";

export const MAX_AGE_DAYS = 30;
export const AUTO_SIGNIN_GAP_MS = 5 * 60_000;
export const FOREGROUND_AWAY_MS = 15 * 60_000;
/** A trip to the logout is not repeated within this time (TDD 10.1). */
export const SIGNOUT_RETRY_MS = 60_000;

export type SessionStart =
  | { kind: "live"; user: MeResponse }
  | { kind: "offline"; user: Identity | null }
  | { kind: "signin_needed"; user: Identity | null }
  | { kind: "no_access" }
  | { kind: "signed_out" }
  | { kind: "logout_redirect" }
  | { kind: "error"; message: string };

export interface SessionDeps {
  installed: boolean;
  getMe: () => Promise<MeResponse>;
  now: () => Date;
}

const DAY_MS = 86_400_000;

/**
 * Raised by every endSession, before its first await. A startSession that began earlier
 * and sees a different value knows a sign-out happened while it was waiting.
 */
let epoch = 0;

/** The ended-trip trim runs once per page load. The maximum-age check runs at every call. */
let trimmed = false;

/** Wipe by the rule in 8.4. Never rejects. True when the store is known to be empty. */
function wipe(installed: boolean): Promise<boolean> {
  return createOffline(installed).wipe();
}

/**
 * The identity saved on this device, for the offline and signin_needed rows. A tab has
 * none and does not open the store. A store that cannot be read, or that waits for a wipe,
 * counts as empty: no saved identity is ever returned from it.
 */
async function savedIdentity(installed: boolean, unreadable: boolean): Promise<Identity | null> {
  if (!installed || unreadable || isWipePending()) return null;
  try {
    return (await store.getOwner())?.identity ?? null;
  } catch {
    return null;
  }
}

/**
 * Installed only. Step 2: wipe a store older than MAX_AGE_DAYS, then drop bundles whose trip
 * left the offline set. No request. Returns false when a wipe failed (store unreadable).
 */
async function ageAndTrim(deps: SessionDeps): Promise<boolean> {
  try {
    const status = await store.getStatus();
    const at = status.sync?.at ?? status.owner?.savedAt;
    if (at !== undefined) {
      const t = Date.parse(at);
      // An unreadable timestamp cannot be shown to be fresh, so it is wiped.
      if (Number.isNaN(t) || deps.now().getTime() - t > MAX_AGE_DAYS * DAY_MS) {
        return await wipe(true);
      }
    }
    if (status.owner && !trimmed) {
      trimmed = true;
      const ownerId = status.owner.identity.id;
      const bundles = await store.listBundles(ownerId);
      const keep = bundles.filter((b) => inOfflineSet(b.trip, deps.now())).map((b) => b.id);
      await store.retainBundles(ownerId, keep);
    }
  } catch {
    // A store that cannot be read is treated as holding nothing.
  }
  return true;
}

type OwnerCheck = "ok" | "stale" | "unwiped";

/**
 * Step 4, installed. Every wipe is awaited before this returns. Never throws.
 * `stale()` is true when a sign-out happened since this start began. It is checked right
 * before and right after the owner is written, so a sign-out cannot be undone.
 */
async function checkOwnerInstalled(me: MeResponse, now: Date, stale: () => boolean): Promise<OwnerCheck> {
  let clean = true;
  try {
    const owner = await store.getOwner();
    if (owner !== null) {
      if (owner.identity.id !== me.id) clean = await wipe(true);
    } else if ((await store.listAllBundleIdsUnchecked()).length > 0) {
      clean = await wipe(true);
    }
  } catch {
    // The store cannot be read, so its owner is unknown. Clear it as the safe choice.
    clean = await wipe(true);
  }
  if (stale()) return "stale";
  // A wipe that failed leaves another user's data in place: never adopt it.
  if (!clean) return "unwiped";
  try {
    await store.setOwner(store.identityOf(me), now);
  } catch {
    // Nothing could be saved. The signed-in answer from the server still stands.
  }
  return stale() ? "stale" : "ok";
}

async function checkOwnerTab(me: MeResponse, stale: () => boolean): Promise<OwnerCheck> {
  const mirror = getOwnerMirror();
  let clean = true;
  // With no mirror the owner is unknown. The facade's wipe then clears the store only when
  // the browser lists it (indexedDB.databases), and answers true at once otherwise.
  if (mirror === null || mirror !== me.id) clean = await wipe(false);
  if (stale()) return "stale";
  return clean ? "ok" : "unwiped";
}

function messageOf(e: unknown): string {
  return e instanceof Error && e.message ? e.message : "Something went wrong";
}

export async function startSession(deps: SessionDeps): Promise<SessionStart> {
  const { installed } = deps;
  const epochAtEntry = epoch;
  // True when a sign-out began after this start did: another call here, or another window.
  // Also true when another window signed out and has already come back from the logout (the
  // pending flag is gone then, but the auto sign-in value says signed_out).
  const signedOutAtEntry = isAutoSignInSignedOut();
  const stale = () =>
    epoch !== epochAtEntry || isSignoutPending() || (!signedOutAtEntry && isAutoSignInSignedOut());
  const signedOut = async (): Promise<SessionStart> => {
    await wipe(installed);
    return { kind: "signed_out" };
  };

  // 0. A wipe that had to happen and failed. Try again first. While it stays pending the
  // store is unreadable: no saved identity is returned and nothing is adopted.
  let unreadable = false;
  if (isWipePending()) unreadable = !(await wipe(installed));

  // 1. Pending sign-out. Wipe first. The flag is cleared only by an Access redirect.
  if (isSignoutPending()) {
    const wiped = await wipe(installed);
    if (!wiped) unreadable = true;
    let outcome: "alive" | "unreachable" | "redirect" = "alive";
    try {
      await deps.getMe();
    } catch (e) {
      outcome = isUnreachable(e) ? "unreachable" : isAccessRedirect(e) ? "redirect" : "alive";
    }
    // Another sign-out began while getMe was in flight: it owns the flag now.
    if (epoch !== epochAtEntry) return { kind: "signed_out" };
    if (outcome === "unreachable") return { kind: "signed_out" };
    if (outcome === "redirect") {
      // The session has ended. There is no second trip to the logout. The flag does not wait
      // for the wipe: offline_wipe_pending keeps the store unreadable and retried.
      // A recorded sign-out is not a plain expiry: the answer is signed_out, so decideAuth
      // clears the user and no page stays mounted (TDD 11.7, signed out elsewhere).
      clearSignoutPending();
      return { kind: "signed_out" };
    }
    // A 200, or an answer that does not say the session ended (401, 404, 5xx): the Access
    // session is alive. Go to the logout unless a trip was made a moment ago.
    const now = deps.now();
    const recorded = getSignoutAttemptAt();
    if (recorded !== null) {
      const age = now.getTime() - Date.parse(recorded);
      // NaN (unparseable), a negative age (the future) and an old attempt all fall through.
      if (age >= 0 && age < SIGNOUT_RETRY_MS) return { kind: "signed_out" };
    }
    markSignoutAttempt(now.toISOString());
    return { kind: "logout_redirect" };
  }

  // 2. Maximum age, and ended trips (installed only).
  if (installed && !unreadable && !(await ageAndTrim(deps))) unreadable = true;

  // 3. getMe. If a sign-out happened while it was in flight, none of its answers may be used.
  let me: MeResponse | undefined;
  let failure: unknown;
  try {
    me = await deps.getMe();
  } catch (e) {
    failure = e;
  }
  if (stale()) return signedOut();

  if (me === undefined) {
    const e = failure;
    // A sign-out is recorded (the auto sign-in value says signed_out) until a live start clears it.
    // The pending flag cannot be set here: step 1 handles it.
    const signOutRecorded = isAutoSignInSignedOut();
    if (isUnreachable(e)) {
      const user = await savedIdentity(installed, unreadable);
      // A recorded sign-out and no owner on this device: the keep-user rule must not keep a page.
      if (signOutRecorded && user === null) return signedOut();
      return { kind: "offline", user };
    }
    // An Access redirect after a recorded sign-out is the sign-out, not an expiry.
    if (isAccessRedirect(e)) {
      if (signOutRecorded) return signedOut();
      return { kind: "signin_needed", user: await savedIdentity(installed, unreadable) };
    }
    if (e instanceof ApiError && e.kind === "http" && (e.status === 401 || e.status === 404)) {
      await wipe(installed);
      return { kind: "no_access" };
    }
    return { kind: "error", message: messageOf(e) };
  }

  // 4. Owner check. Skipped while the store waits for a wipe: it may hold another user's data.
  if (!unreadable) {
    const result = installed ? await checkOwnerInstalled(me, deps.now(), stale) : await checkOwnerTab(me, stale);
    if (result === "stale") return signedOut();
  }
  return { kind: "live", user: me };
}

/**
 * Sign-out. The flag, the epoch and the "signed out" auto sign-in value are all set before the
 * first await, so a session check already in flight cannot undo this. If the flag cannot be
 * stored (blocked storage) the wipe and the answers are as before.
 */
export async function endSession(deps: SessionDeps): Promise<"logout_redirect" | "signed_out"> {
  // If the flag cannot be stored (blocked storage) there is nothing more to do: the epoch
  // still protects this window, and the wipe and the answers below are the same.
  void setSignoutPending();
  epoch++;
  setAutoSignInSignedOut();
  await wipe(deps.installed);
  if (getConnectionState() === "offline") return "signed_out";
  try {
    await deps.getMe();
  } catch (e) {
    if (isUnreachable(e)) return "signed_out";
  }
  return "logout_redirect";
}

/** True when an automatic sign-in may start now. Records the attempt. */
export function claimAutoSignIn(now: Date): boolean {
  // After an explicit sign-out the user decides when to sign in.
  if (isAutoSignInSignedOut()) return false;
  if (typeof navigator !== "undefined" && navigator.onLine === false) return false;
  const recorded = getAutoSignInAt();
  if (recorded !== null) {
    const t = Date.parse(recorded);
    const age = now.getTime() - t;
    // An unreadable value or a time in the future does not block.
    if (!Number.isNaN(t) && age >= 0 && age < AUTO_SIGNIN_GAP_MS) return false;
  }
  const iso = now.toISOString();
  setAutoSignInAt(iso);
  // flags.ts swallows a blocked storage. Without a recorded attempt there is no loop guard.
  return getAutoSignInAt() === iso;
}

/**
 * Clears the 5 minute record and the window's login mark. Called when a start comes back `live`:
 * a sign-in worked, so the next expiry gets its automatic attempt, in this window too.
 */
export function clearAutoSignIn(): void {
  clearAutoSignInAt();
  clearLoginAttemptMark();
}

/**
 * Marks this window as sent to the login. Call immediately before navigating there, for the
 * automatic attempt and for a tap on "Sign in": either may be backed out of.
 */
export function markLoginAttemptNow(): void {
  markLoginAttempt();
}

/** True while this window has been sent to the login and has not signed in since (F1). */
export function backedOutOfLogin(): boolean {
  return isLoginAttemptMarked();
}
