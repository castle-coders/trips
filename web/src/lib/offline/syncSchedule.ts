/**
 * The scheduling decisions of `OfflineProvider` (TDD 11.1) as pure functions: no React, no timers,
 * no globals. The provider reads the clock and the connection, asks here, and acts on the answer.
 */
import { FOREGROUND_AWAY_MS } from "./session";
import type { ConnectionState } from "./connection";

/** How often the app asks `GET /auth/me` while it is not live and visible. */
export const PROBE_INTERVAL_MS = 30_000;
/** A visible app syncs again when the last full sync is older than this. */
export const STALE_SYNC_MS = 15 * 60_000;
/**
 * The least time between two automatic sync starts for one user. A little under the probe
 * interval: the probe is the slowest way back to `live`, so a sync that fails cannot be followed
 * by another one sooner than the probe could have allowed, whatever flips the state in between.
 */
export const MIN_SYNC_GAP_MS = 25_000;
/**
 * `owner_mismatch` results in a row (no `ok` in between, no foreground, no user change) after which
 * automatic starts stop. The first one runs `refreshUser()` and one more sync; the second ends it.
 */
export const MISMATCH_LIMIT = 2;
/** The page must have been hidden this long for the foreground session check. */
export { FOREGROUND_AWAY_MS };

/** The part of the stored sync record the schedule needs. */
export interface SyncRecordLike {
  at: string;
  complete: boolean;
}

export type StartDecision =
  /** No user: nothing to sync. */
  | { kind: "skip" }
  | { kind: "start" }
  /** Inside the gap: arm one timer for `ms`, then ask again. */
  | { kind: "wait"; ms: number };

/**
 * May an automatic sync start now? The gap applies only to the user the last start was for.
 * `force` ("Sync now") skips it.
 */
export function shouldStartSync(input: {
  lastStartAt: number | null;
  lastUserId: string | null;
  userId: string | null;
  now: number;
  force: boolean;
}): StartDecision {
  const { lastStartAt, lastUserId, userId, now, force } = input;
  if (!userId) return { kind: "skip" };
  if (force || lastStartAt === null || lastUserId !== userId) return { kind: "start" };
  const remaining = MIN_SYNC_GAP_MS - (now - lastStartAt);
  // A clock that moved backwards would make `remaining` larger than the gap: cap it.
  if (remaining <= 0) return { kind: "start" };
  return { kind: "wait", ms: Math.min(remaining, MIN_SYNC_GAP_MS) };
}

/** Missing, incomplete, unreadable or older than 15 minutes. */
export function isSyncStale(sync: SyncRecordLike | null | undefined, now: number): boolean {
  if (!sync || sync.complete === false) return true;
  const at = new Date(sync.at).getTime();
  if (Number.isNaN(at)) return true;
  return now - at > STALE_SYNC_MS;
}

export type VisibleAction = "foreground" | "probe" | "sync";

/**
 * What to do when the page becomes visible, in order. `foreground` (the session check that may go to
 * the sign-in address) comes first and, being a probe too, replaces `probe`. `sync` is listed only
 * for the installed app with a user while live and stale; the provider asks again for the state and
 * the user just before it acts on it, because `foreground` can change both.
 */
export function onVisible(input: {
  awayMs: number;
  conn: ConnectionState;
  installed: boolean;
  userId: string | null;
  sync: SyncRecordLike | null | undefined;
  now: number;
}): VisibleAction[] {
  const { awayMs, conn, installed, userId, sync, now } = input;
  const actions: VisibleAction[] = [];
  const checked = awayMs >= FOREGROUND_AWAY_MS;
  if (checked) actions.push("foreground");
  if (conn !== "live") {
    if (!checked) actions.push("probe");
    return actions;
  }
  if (installed && userId && isSyncStale(sync, now)) actions.push("sync");
  return actions;
}

/**
 * Results of syncs that were not complete in a row (`ok` with `failed > 0`, `unreachable`, `signin`,
 * `error`) after which automatic reruns and starts stop. The first one may be followed by one more
 * sync; the second ends it, until a foreground, a user change, a complete sync or "Sync now".
 * Without this, one trip whose endpoint always failed made every open app repeat the full sync
 * every `MIN_SYNC_GAP_MS`: the sync's own failed requests flip the connection state, and that flip
 * is a trigger.
 */
export const INCOMPLETE_LIMIT = 2;
/**
 * How long the state must have been not `live` for a return to `live` to count as a real recovery
 * rather than the sync's own flip (which lasts one request). At the cap a recovery may start ONE
 * sync (`startPermission`); that sync is counted and the flag stays set until the counters reset.
 */
export const RECOVERY_MIN_OFFLINE_MS = MIN_SYNC_GAP_MS;

export interface AfterSync {
  /** The new count of `owner_mismatch` results in a row. */
  mismatchStreak: number;
  /** The new count of syncs in a row that were not complete. */
  incompleteStreak: number;
  /** The new "the one recovery start at the cap is spent" flag. Only a complete sync clears it here. */
  recoveryUsed: boolean;
  /** Run `refreshUser()` (a user who lost access is wiped by that session check). */
  refreshUser: boolean;
  /** Read the store again (after `refreshUser` when that is set). */
  refreshStore: boolean;
  /** Set the "run again" flag: honoured through the timer, so the gap applies. */
  runAgain: boolean;
  /** May a "run again" flag set by a trigger during the sync be honoured? False once capped. */
  rerunAllowed: boolean;
  /** First `ok`: ask for persistent storage. */
  persist: boolean;
}

/**
 * What follows a sync that ended with `result` for the user still on screen.
 *
 * Bound: `owner_mismatch` then `refreshUser()` then one more sync; a second `owner_mismatch` runs
 * nothing and, with `mismatchStreak >= MISMATCH_LIMIT`, automatic starts stop until the next
 * foreground, user change or `ok`. `error` runs `refreshUser()` once and does not run again by
 * itself. A result that is not complete counts in `incompleteStreak`; at `INCOMPLETE_LIMIT`
 * `rerunAllowed` is false and a pending trigger is dropped. A complete `ok` resets both counts.
 * `busy` and `owner_mismatch` leave `incompleteStreak` alone. Every run-again goes through
 * `shouldStartSync`, so none is sooner than the gap.
 */
export function afterSync(input: {
  result: { status: string; failed?: number };
  mismatchStreak: number;
  incompleteStreak?: number;
  recoveryUsed?: boolean;
}): AfterSync {
  const { result, mismatchStreak } = input;
  const before = input.incompleteStreak ?? 0;
  const none: AfterSync = {
    mismatchStreak,
    incompleteStreak: before,
    recoveryUsed: input.recoveryUsed ?? false,
    refreshUser: false,
    refreshStore: true,
    runAgain: false,
    rerunAllowed: !isBlocked(mismatchStreak, before),
    persist: false,
  };
  const incomplete = (): AfterSync => {
    const n = before + 1;
    return { ...none, incompleteStreak: n, rerunAllowed: !isBlocked(mismatchStreak, n) };
  };
  switch (result.status) {
    case "ok":
      if ((result.failed ?? 0) > 0) return { ...incomplete(), persist: true };
      return {
        ...none,
        mismatchStreak: 0,
        incompleteStreak: 0,
        recoveryUsed: false,
        rerunAllowed: true,
        persist: true,
      };
    case "owner_mismatch": {
      const streak = mismatchStreak + 1;
      const allowed = !isBlocked(streak, before);
      if (streak >= MISMATCH_LIMIT) return { ...none, mismatchStreak: streak, rerunAllowed: allowed };
      return { ...none, mismatchStreak: streak, refreshUser: true, runAgain: true, rerunAllowed: allowed };
    }
    case "error":
      return { ...incomplete(), refreshUser: true };
    case "unreachable":
    case "signin":
      return incomplete();
    default:
      return none;
  }
}

/**
 * Automatic starts stop after repeated `owner_mismatch` or repeated incomplete syncs, until the
 * counts are reset.
 */
export function isBlocked(mismatchStreak: number, incompleteStreak = 0): boolean {
  return mismatchStreak >= MISMATCH_LIMIT || incompleteStreak >= INCOMPLETE_LIMIT;
}

export interface StartPermission {
  allowed: boolean;
  /** The start spends the one recovery start at the cap: the caller sets `recoveryUsed`. */
  spendRecovery: boolean;
}

/**
 * May an automatic start go ahead, given the counters? Below the cap every start is allowed and a
 * recovery is an ordinary start. At the cap only `force` ("Sync now") and ONE recovery start are
 * allowed; the recovery start sets `recoveryUsed`, and nothing more is allowed until the counters
 * are reset (a complete sync, a foreground, a user change, "Sync now"). Without the flag every
 * 30 second probe that returned to `live` was a recovery and the cap never held.
 */
export function startPermission(input: {
  mismatchStreak: number;
  incompleteStreak: number;
  recoveryUsed: boolean;
  force: boolean;
  recovery: boolean;
}): StartPermission {
  if (input.force || !isBlocked(input.mismatchStreak, input.incompleteStreak)) {
    return { allowed: true, spendRecovery: false };
  }
  if (input.recovery && !input.recoveryUsed) return { allowed: true, spendRecovery: true };
  return { allowed: false, spendRecovery: false };
}

/**
 * May a return to `live` start a sync although the cap is reached? Only when the state had been not
 * `live` for `RECOVERY_MIN_OFFLINE_MS`; the sync's own flip lasts one request. `offlineSince` is
 * null when the state did not leave `live` (no recovery).
 */
export function isRecovery(offlineSince: number | null, now: number): boolean {
  return offlineSince !== null && now - offlineSince >= RECOVERY_MIN_OFFLINE_MS;
}
