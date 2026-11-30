import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { ReactNode } from "react";
import { useAuth } from "../auth";
import { offline } from "./index";
import type { StoreStatus, SyncResult } from "./index";
import { getConnectionState, reportOutcome, useConnection } from "./connection";
import { INSTALLED } from "./env";
import {
  PROBE_INTERVAL_MS,
  afterSync,
  isRecovery,
  onVisible,
  shouldStartSync,
  startPermission,
} from "./syncSchedule";
import { OfflineContext } from "./offlineContext";
import type { OfflineContextValue } from "./offlineContext";

const EMPTY_IDS: ReadonlySet<string> = new Set<string>();

function sameStatus(a: StoreStatus | null, b: StoreStatus | null): boolean {
  return a === b || JSON.stringify(a) === JSON.stringify(b);
}

function sameIds(a: ReadonlySet<string>, b: readonly string[]): boolean {
  if (a.size !== b.length) return false;
  for (const id of b) if (!a.has(id)) return false;
  return true;
}

/** The localStorage key the store's owner is mirrored under (flags.ts). Another window's change fires `storage`. */
const OWNER_MIRROR_KEY = "offline_owner_id";
/** The pending sign-out flag (flags.ts). Set by a sign-out in another window, with or without an installed app. */
const SIGNOUT_PENDING_KEY = "offline_signout_pending";

export function OfflineProvider({ children }: { children: ReactNode }) {
  const { user, refreshUser, signingOut, status: authStatus } = useAuth();
  const conn = useConnection();
  const userId = user?.id ?? null;
  const ending = signingOut === true;

  const [status, setStatus] = useState<StoreStatus | null>(null);
  const [savedTripIds, setSavedTripIds] = useState<ReadonlySet<string>>(EMPTY_IDS);
  const [persisted, setPersisted] = useState<boolean | null>(null);
  const [syncing, setSyncing] = useState(false);

  const userIdRef = useRef<string | null>(userId);
  const endingRef = useRef(ending);
  const aliveRef = useRef(true);
  const statusRef = useRef<StoreStatus | null>(null);
  /** The running sync. It is the one guard against two syncs from this window. */
  const flightRef = useRef<Promise<void> | null>(null);
  const lastStartRef = useRef<{ userId: string; at: number } | null>(null);
  /** The one timer for a start that arrived inside the gap. */
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  /** A trigger arrived while a sync ran, or the last result asks for another. */
  const runAgainRef = useRef(false);
  const mismatchStreakRef = useRef(0);
  /** Syncs in a row that were not complete. At the limit nothing reruns by itself (syncSchedule.ts). */
  const incompleteStreakRef = useRef(0);
  /** The one recovery start at the cap is spent. Reset with the counters. */
  const recoveryUsedRef = useRef(false);
  /** When the state left `live`, or null while it is live. Tells a recovery from the sync's own flip. */
  const offlineSinceRef = useRef<number | null>(null);
  const refreshSeqRef = useRef(0);
  const persistTriedRef = useRef(false);
  const hiddenAtRef = useRef<number | null>(null);

  // Declared before every effect that reads them, so they are current when those run.
  useEffect(() => {
    userIdRef.current = userId;
    endingRef.current = ending;
  }, [userId, ending]);

  const clearTimer = useCallback(() => {
    if (timerRef.current !== null) {
      clearTimeout(timerRef.current);
      timerRef.current = null;
    }
  }, []);

  const refresh = useCallback(async (): Promise<void> => {
    if (!INSTALLED) return;
    // Only the latest read publishes, so a slow older read cannot overwrite a newer one.
    const seq = ++refreshSeqRef.current;
    const id = userIdRef.current;
    let next: StoreStatus | null = null;
    let ids: string[] = [];
    // No user: nothing to read, and the facade is not called.
    if (id && !endingRef.current) {
      [next, ids] = await Promise.all([offline.status(id), offline.listBundleIds(id)]);
      // Dropped when a newer read began, the user changed, or the sign-out started meanwhile.
      if (userIdRef.current !== id || endingRef.current) return;
    }
    if (seq !== refreshSeqRef.current) return;
    statusRef.current = next;
    // Same values keep the same identity, so consumers do not render on every refresh.
    setStatus((prev) => (sameStatus(prev, next) ? prev : next));
    setSavedTripIds((prev) => (sameIds(prev, ids) ? prev : new Set(ids)));
  }, []);

  const askPersist = useCallback(async (): Promise<void> => {
    if (persistTriedRef.current) return;
    persistTriedRef.current = true;
    try {
      const storage = typeof navigator !== "undefined" ? navigator.storage : undefined;
      if (!storage || typeof storage.persisted !== "function" || typeof storage.persist !== "function") return;
      let granted = await storage.persisted();
      if (!granted) granted = await storage.persist();
      setPersisted(granted);
    } catch {
      // Asking for persistence is best effort.
    }
  }, []);

  // `request` and `start` refer to each other (a sync ends by requesting the next one).
  const requestRef = useRef<(force?: boolean, recovery?: boolean) => Promise<void>>(() => Promise.resolve());

  /** Runs one sync for `id` now. Single flight: a call while one runs gets the running promise. */
  const start = useCallback(
    (id: string): Promise<void> => {
      if (flightRef.current) return flightRef.current;
      lastStartRef.current = { userId: id, at: Date.now() };
      const flight = (async () => {
        try {
          setSyncing(true);
          let result: SyncResult | { status: "skipped" };
          try {
            result = await offline.fullSync(id);
          } catch {
            // The facade does not reject. Treat a surprise as a failed sync.
            result = { status: "error", message: "sync failed" };
          }
          // A result for a user who is no longer on screen, or during a sign-out, is not published.
          // The next user's sync is requested by the user change, which set the run-again flag.
          if (userIdRef.current !== id || endingRef.current) return;
          const after = afterSync({
            result,
            mismatchStreak: mismatchStreakRef.current,
            incompleteStreak: incompleteStreakRef.current,
            recoveryUsed: recoveryUsedRef.current,
          });
          mismatchStreakRef.current = after.mismatchStreak;
          incompleteStreakRef.current = after.incompleteStreak;
          recoveryUsedRef.current = after.recoveryUsed;
          if (after.refreshUser) {
            // The session check may wipe (a user who lost access) or change the user.
            await refreshUser();
            if (userIdRef.current !== id || endingRef.current) return;
          }
          if (after.refreshStore) await refresh();
          if (userIdRef.current !== id || endingRef.current) return;
          if (after.runAgain) runAgainRef.current = true;
          // A trigger that came during the sync (often its own connection flip) is dropped at the cap.
          if (!after.rerunAllowed) runAgainRef.current = false;
          if (after.persist) await askPersist();
        } finally {
          flightRef.current = null;
          if (aliveRef.current) setSyncing(false);
          if (runAgainRef.current && aliveRef.current && !endingRef.current) {
            runAgainRef.current = false;
            void requestRef.current();
          }
        }
      })();
      flightRef.current = flight;
      return flight;
    },
    [refresh, refreshUser, askPersist],
  );

  /**
   * The one way an automatic sync is asked for. Never loses a trigger: during a sync it sets the
   * run-again flag; inside the gap it arms one timer for the time that remains. When the timer
   * fires the user and the state are read again, and the sync starts only if a user is set and the
   * state is `live`. `force` ("Sync now") skips the gap and the stops. `recovery` (the state came
   * back to `live` after a real outage) skips the stops for ONE start at the cap; the result is counted.
   */
  const request = useCallback(
    (force = false, recovery = false): Promise<void> => {
      if (!INSTALLED || endingRef.current || !aliveRef.current) return Promise.resolve();
      const permission = startPermission({
        mismatchStreak: mismatchStreakRef.current,
        incompleteStreak: incompleteStreakRef.current,
        recoveryUsed: recoveryUsedRef.current,
        force,
        recovery,
      });
      if (!permission.allowed) return Promise.resolve();
      if (flightRef.current) {
        if (force) return flightRef.current;
        runAgainRef.current = true;
        return Promise.resolve();
      }
      const id = userIdRef.current;
      if (!id || getConnectionState() !== "live") return Promise.resolve();
      const last = lastStartRef.current;
      const decision = shouldStartSync({
        lastStartAt: last ? last.at : null,
        lastUserId: last ? last.userId : null,
        userId: id,
        now: Date.now(),
        force,
      });
      if (decision.kind === "skip") return Promise.resolve();
      if (decision.kind === "wait") {
        if (timerRef.current === null) {
          timerRef.current = setTimeout(() => {
            timerRef.current = null;
            // Read again: the user, the state or a sign-out may have changed while it waited.
            void requestRef.current(false, recovery);
          }, decision.ms);
        }
        return Promise.resolve();
      }
      clearTimer();
      // The one recovery start at the cap is spent when the sync starts, not when it ends.
      if (permission.spendRecovery) recoveryUsedRef.current = true;
      return start(id);
    },
    [start, clearTimer],
  );

  useEffect(() => {
    requestRef.current = request;
  }, [request]);

  useEffect(() => {
    aliveRef.current = true;
    return () => {
      aliveRef.current = false;
      clearTimer();
    };
  }, [clearTimer]);

  const syncNow = useCallback(async (): Promise<void> => {
    const id = userIdRef.current;
    if (!INSTALLED || !id || endingRef.current || getConnectionState() !== "live") return;
    mismatchStreakRef.current = 0;
    incompleteStreakRef.current = 0;
    recoveryUsedRef.current = false;
    await request(true);
  }, [request]);

  // Row: INSTALLED, a user, state live: on mount, on a new user id, when the state becomes live, when
  // a sign-out starts or ends. A new user starts from a clean slate: no timer, no run-again,
  // no mismatch count (the effect below then asks for the first sync). The gap, the timer and the single flight stop a state that flips from looping.
  useEffect(() => {
    clearTimer();
    runAgainRef.current = false;
    mismatchStreakRef.current = 0;
    incompleteStreakRef.current = 0;
    recoveryUsedRef.current = false;
  }, [userId, ending, clearTimer]);

  // The state becoming live starts a sync without resetting the counts or the timer. A return to
  // `live` after the state had been away for a while is a recovery: it may start one sync at the
  // cap, and that sync is counted. The sync's own flip (one request long) is not a recovery.
  useEffect(() => {
    let recovery = false;
    if (conn !== "live") {
      if (offlineSinceRef.current === null) offlineSinceRef.current = Date.now();
    } else {
      recovery = isRecovery(offlineSinceRef.current, Date.now());
      offlineSinceRef.current = null;
    }
    if (!INSTALLED || ending || !userId || conn !== "live") return;
    // Through the ref: a new `request` identity must not count as a trigger.
    void requestRef.current(false, recovery);
  }, [conn, userId, ending]);

  // The store is read when the user changes (a wipe, a sign-out), when the auth status changes
  // (a start that ended, a sign-out) and at mount, in any state, so the banner and the saved marks
  // are right on an offline start.
  useEffect(() => {
    if (ending) return;
    void refresh();
  }, [userId, authStatus, ending, refresh]);

  // Row: a page restored from the back/forward cache. No code ran while it was away, and the store
  // may have changed (the account-link flow wipes it before the login): read it again so the banner
  // does not claim saved trips that are gone. Never during a sign-out, as every refresh.
  useEffect(() => {
    const onPageShow = (event: PageTransitionEvent) => {
      if (!event.persisted || endingRef.current) return;
      void refresh();
    };
    window.addEventListener("pageshow", onPageShow);
    return () => window.removeEventListener("pageshow", onPageShow);
  }, [refresh]);

  // The first value of `persisted`.
  useEffect(() => {
    if (!INSTALLED) return;
    let cancelled = false;
    const storage = typeof navigator !== "undefined" ? navigator.storage : undefined;
    if (!storage || typeof storage.persisted !== "function") return;
    storage.persisted().then(
      (value) => {
        if (!cancelled) setPersisted(value);
      },
      () => {},
    );
    return () => {
      cancelled = true;
    };
  }, []);

  // Row: the page becomes visible (any state), and the time it was hidden.
  useEffect(() => {
    if (document.visibilityState === "hidden") hiddenAtRef.current = Date.now();

    const onVisibility = () => {
      if (document.visibilityState === "hidden") {
        hiddenAtRef.current = Date.now();
        return;
      }
      if (endingRef.current) return;
      const hiddenAt = hiddenAtRef.current;
      hiddenAtRef.current = null;
      const awayMs = hiddenAt === null ? 0 : Date.now() - hiddenAt;
      // A foreground lifts the stops after repeated owner mismatches or incomplete syncs.
      mismatchStreakRef.current = 0;
      incompleteStreakRef.current = 0;
    recoveryUsedRef.current = false;

      const actions = onVisible({
        awayMs,
        conn: getConnectionState(),
        installed: INSTALLED,
        userId: userIdRef.current,
        sync: statusRef.current?.sync ?? null,
        now: Date.now(),
      });
      void (async () => {
        for (const action of actions) {
          if (endingRef.current) return;
          if (action === "foreground") await refreshUser("foreground");
          else if (action === "probe") void refreshUser("probe");
          else void request(); // reads the user and the state again
        }
      })();
    };

    document.addEventListener("visibilitychange", onVisibility);
    return () => document.removeEventListener("visibilitychange", onVisibility);
  }, [refreshUser, request]);

  // Row: not live. The `online` event and a 30 second timer that runs only while the page is visible.
  useEffect(() => {
    if (conn === "live") return;
    const probe = () => {
      if (endingRef.current) return;
      void refreshUser("probe");
    };
    let timer: ReturnType<typeof setInterval> | undefined;
    const startTimer = () => {
      if (timer === undefined) timer = setInterval(probe, PROBE_INTERVAL_MS);
    };
    const stop = () => {
      if (timer !== undefined) {
        clearInterval(timer);
        timer = undefined;
      }
    };
    const onVisibility = () => {
      if (document.visibilityState === "visible") startTimer();
      else stop();
    };
    if (document.visibilityState === "visible") startTimer();
    document.addEventListener("visibilitychange", onVisibility);
    window.addEventListener("online", probe);
    return () => {
      stop();
      document.removeEventListener("visibilitychange", onVisibility);
      window.removeEventListener("online", probe);
    };
  }, [conn, refreshUser]);

  // Row: another window changed the store's owner (a user switch, a sign-out). Installed app and tab.
  useEffect(() => {
    const onStorage = (event: StorageEvent) => {
      if (event.key !== OWNER_MIRROR_KEY && event.key !== SIGNOUT_PENDING_KEY && event.key !== null) return;
      if (endingRef.current) return;
      void refreshUser("probe");
    };
    window.addEventListener("storage", onStorage);
    return () => window.removeEventListener("storage", onStorage);
  }, [refreshUser]);

  // Row: the browser says the connection is gone.
  useEffect(() => {
    const onOffline = () => reportOutcome("unreachable");
    window.addEventListener("offline", onOffline);
    return () => window.removeEventListener("offline", onOffline);
  }, []);

  const value = useMemo<OfflineContextValue>(
    () => ({
      installed: INSTALLED,
      status: INSTALLED ? status : null,
      savedTripIds: INSTALLED ? savedTripIds : EMPTY_IDS,
      persisted: INSTALLED ? persisted : null,
      syncing,
      syncNow,
      refresh,
    }),
    [status, savedTripIds, persisted, syncing, syncNow, refresh],
  );

  return <OfflineContext.Provider value={value}>{children}</OfflineContext.Provider>;
}
