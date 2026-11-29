import { describe, expect, it } from "vitest";
import {
  FOREGROUND_AWAY_MS,
  MIN_SYNC_GAP_MS,
  MISMATCH_LIMIT,
  PROBE_INTERVAL_MS,
  STALE_SYNC_MS,
  afterSync,
  INCOMPLETE_LIMIT,
  RECOVERY_MIN_OFFLINE_MS,
  isBlocked,
  isRecovery,
  isSyncStale,
  onVisible,
  shouldStartSync,
  startPermission,
} from "../src/lib/offline/syncSchedule";

const NOW = Date.parse("2030-01-01T12:00:00Z");
const ago = (ms: number) => new Date(NOW - ms).toISOString();

describe("constants", () => {
  it("have the documented values", () => {
    expect(PROBE_INTERVAL_MS).toBe(30_000);
    expect(STALE_SYNC_MS).toBe(15 * 60_000);
    expect(MIN_SYNC_GAP_MS).toBe(25_000);
    expect(MISMATCH_LIMIT).toBe(2);
    expect(FOREGROUND_AWAY_MS).toBeGreaterThan(0);
  });
});

describe("shouldStartSync", () => {
  const base = { lastStartAt: NOW - 10_000, lastUserId: "u1", userId: "u1", now: NOW, force: false };

  it("skips without a user, even when forced", () => {
    expect(shouldStartSync({ ...base, userId: null })).toEqual({ kind: "skip" });
    expect(shouldStartSync({ ...base, userId: null, force: true })).toEqual({ kind: "skip" });
  });

  it("starts at once with no earlier start", () => {
    expect(shouldStartSync({ ...base, lastStartAt: null, lastUserId: null })).toEqual({ kind: "start" });
  });

  it("starts at once for a different user or when forced", () => {
    expect(shouldStartSync({ ...base, lastUserId: "u0" })).toEqual({ kind: "start" });
    expect(shouldStartSync({ ...base, force: true })).toEqual({ kind: "start" });
  });

  it.each([
    [0, 25_000],
    [1, 24_999],
    [10_000, 15_000],
    [24_999, 1],
  ])("waits for the remainder when %i ms have passed", (elapsed, ms) => {
    expect(shouldStartSync({ ...base, lastStartAt: NOW - elapsed })).toEqual({ kind: "wait", ms });
  });

  it("starts exactly at the gap and after it", () => {
    expect(shouldStartSync({ ...base, lastStartAt: NOW - MIN_SYNC_GAP_MS })).toEqual({ kind: "start" });
    expect(shouldStartSync({ ...base, lastStartAt: NOW - MIN_SYNC_GAP_MS - 1 })).toEqual({ kind: "start" });
  });

  it("never waits more than the gap or less than zero, even when the clock moved back", () => {
    for (const lastStartAt of [NOW + 1, NOW + 5_000, NOW + 3_600_000]) {
      const d = shouldStartSync({ ...base, lastStartAt });
      expect(d.kind).toBe("wait");
      if (d.kind === "wait") {
        expect(d.ms).toBeLessThanOrEqual(MIN_SYNC_GAP_MS);
        expect(d.ms).toBeGreaterThanOrEqual(0);
      }
    }
  });

  it("is never a wait with a non-positive time over a sweep", () => {
    for (let e = -100_000; e <= 100_000; e += 997) {
      const d = shouldStartSync({ ...base, lastStartAt: NOW - e });
      if (d.kind === "wait") {
        expect(d.ms).toBeGreaterThan(0);
        expect(d.ms).toBeLessThanOrEqual(MIN_SYNC_GAP_MS);
      }
    }
  });
});

describe("isSyncStale", () => {
  it.each([
    ["no record", null],
    ["undefined record", undefined],
    ["incomplete", { at: ago(1000), complete: false }],
    ["unparseable time", { at: "not a date", complete: true }],
    ["empty time", { at: "", complete: true }],
    ["16 minutes old", { at: ago(16 * 60_000), complete: true }],
  ])("%s is stale", (_n, rec) => {
    expect(isSyncStale(rec, NOW)).toBe(true);
  });

  it("14 minutes old and complete is fresh", () => {
    expect(isSyncStale({ at: ago(14 * 60_000), complete: true }, NOW)).toBe(false);
  });

  it("exactly 15 minutes is still fresh (stale only when older)", () => {
    expect(isSyncStale({ at: ago(STALE_SYNC_MS), complete: true }, NOW)).toBe(false);
    expect(isSyncStale({ at: ago(STALE_SYNC_MS + 1), complete: true }, NOW)).toBe(true);
  });
});

describe("onVisible", () => {
  const fresh = { at: ago(1000), complete: true };
  const stale = { at: ago(STALE_SYNC_MS * 2), complete: true };
  const states = ["live", "offline", "signin_needed"] as const;

  it.each(states.flatMap((conn) => [true, false].map((installed) => [conn, installed] as const)))(
    "away long: foreground first, no probe (%s, installed=%s)",
    (conn, installed) => {
      const a = onVisible({ awayMs: FOREGROUND_AWAY_MS, conn, installed, userId: "u1", sync: stale, now: NOW });
      expect(a[0]).toBe("foreground");
      expect(a).not.toContain("probe");
    },
  );

  it("away long, null user, still foreground", () => {
    for (const conn of states) {
      expect(onVisible({ awayMs: FOREGROUND_AWAY_MS * 3, conn, installed: false, userId: null, sync: null, now: NOW })[0]).toBe("foreground");
    }
  });

  it("away just under the limit and not live probes, never foreground", () => {
    for (const conn of ["offline", "signin_needed"] as const) {
      for (const installed of [true, false]) {
        expect(onVisible({ awayMs: FOREGROUND_AWAY_MS - 1, conn, installed, userId: "u1", sync: stale, now: NOW })).toEqual(["probe"]);
      }
    }
  });

  it("not live never syncs", () => {
    for (const conn of ["offline", "signin_needed"] as const) {
      for (const awayMs of [0, FOREGROUND_AWAY_MS]) {
        expect(onVisible({ awayMs, conn, installed: true, userId: "u1", sync: stale, now: NOW })).not.toContain("sync");
      }
    }
  });

  it("live, installed, user, stale: syncs; after foreground when away long", () => {
    expect(onVisible({ awayMs: 0, conn: "live", installed: true, userId: "u1", sync: stale, now: NOW })).toEqual(["sync"]);
    expect(onVisible({ awayMs: 0, conn: "live", installed: true, userId: "u1", sync: null, now: NOW })).toEqual(["sync"]);
    expect(onVisible({ awayMs: FOREGROUND_AWAY_MS, conn: "live", installed: true, userId: "u1", sync: stale, now: NOW })).toEqual(["foreground", "sync"]);
  });

  it("live and fresh, no user, or a tab: no sync", () => {
    expect(onVisible({ awayMs: 0, conn: "live", installed: true, userId: "u1", sync: fresh, now: NOW })).toEqual([]);
    expect(onVisible({ awayMs: 0, conn: "live", installed: true, userId: null, sync: stale, now: NOW })).toEqual([]);
    expect(onVisible({ awayMs: 0, conn: "live", installed: false, userId: "u1", sync: stale, now: NOW })).toEqual([]);
    expect(onVisible({ awayMs: FOREGROUND_AWAY_MS, conn: "live", installed: false, userId: "u1", sync: stale, now: NOW })).toEqual(["foreground"]);
  });

  it("live and away short with nothing to do returns nothing (no probe needed)", () => {
    expect(onVisible({ awayMs: 5, conn: "live", installed: true, userId: "u1", sync: fresh, now: NOW })).not.toContain("foreground");
  });

  it("never lists probe together with foreground", () => {
    for (const conn of states)
      for (const installed of [true, false])
        for (const awayMs of [0, FOREGROUND_AWAY_MS - 1, FOREGROUND_AWAY_MS, FOREGROUND_AWAY_MS * 10])
          for (const sync of [null, fresh, stale]) {
            const a = onVisible({ awayMs, conn, installed, userId: "u1", sync, now: NOW });
            expect(a.includes("probe") && a.includes("foreground")).toBe(false);
            if (!installed) expect(a).not.toContain("sync");
            if (awayMs < FOREGROUND_AWAY_MS) expect(a).not.toContain("foreground");
          }
  });
});

describe("afterSync", () => {
  it("ok resets the streak and asks to persist", () => {
    const r = afterSync({ result: { status: "ok" }, mismatchStreak: 1 });
    expect(r).toMatchObject({ mismatchStreak: 0, persist: true, refreshUser: false, runAgain: false, refreshStore: true });
  });

  it("first owner_mismatch asks for a session check and one more run", () => {
    expect(afterSync({ result: { status: "owner_mismatch" }, mismatchStreak: 0 })).toMatchObject({
      mismatchStreak: 1,
      refreshUser: true,
      runAgain: true,
      persist: false,
      refreshStore: true,
    });
  });

  it("second owner_mismatch in a row asks for nothing and blocks", () => {
    const r = afterSync({ result: { status: "owner_mismatch" }, mismatchStreak: 1 });
    expect(r).toMatchObject({ mismatchStreak: 2, refreshUser: false, runAgain: false, refreshStore: true });
    expect(isBlocked(r.mismatchStreak)).toBe(true);
  });

  it("ten mismatches in a row cause a small, finite number of requests", () => {
    let streak = 0;
    let refreshes = 0;
    let reruns = 0;
    for (let i = 0; i < 10; i++) {
      const r = afterSync({ result: { status: "owner_mismatch" }, mismatchStreak: streak });
      streak = r.mismatchStreak;
      if (r.refreshUser) refreshes++;
      if (r.runAgain) reruns++;
    }
    expect(refreshes).toBeLessThanOrEqual(2);
    expect(reruns).toBeLessThanOrEqual(2);
    expect(isBlocked(streak)).toBe(true);
  });

  it("error asks for a session check and no rerun, streak unchanged", () => {
    expect(afterSync({ result: { status: "error" }, mismatchStreak: 1 })).toMatchObject({
      mismatchStreak: 1,
      refreshUser: true,
      runAgain: false,
      persist: false,
      refreshStore: true,
    });
  });

  it.each(["busy", "unreachable", "signin", "skipped"])("%s asks for neither check nor rerun", (status) => {
    expect(afterSync({ result: { status }, mismatchStreak: 1 })).toMatchObject({
      refreshUser: false,
      runAgain: false,
      persist: false,
      refreshStore: true,
    });
  });

  it("every result asks for a store read", () => {
    for (const status of ["ok", "owner_mismatch", "error", "busy", "unreachable", "signin", "skipped"]) {
      expect(afterSync({ result: { status }, mismatchStreak: 0 }).refreshStore).toBe(true);
    }
  });
});

describe("isBlocked", () => {
  it("is true at and above the limit only", () => {
    expect(isBlocked(0)).toBe(false);
    expect(isBlocked(MISMATCH_LIMIT - 1)).toBe(false);
    expect(isBlocked(MISMATCH_LIMIT)).toBe(true);
    expect(isBlocked(MISMATCH_LIMIT + 5)).toBe(true);
  });
});

describe("incomplete-sync cap", () => {
  type R = { status: string; failed?: number };
  const incompleteResults: Array<[string, R]> = [
    ["ok with failed > 0", { status: "ok", failed: 1 }],
    ["unreachable", { status: "unreachable" }],
    ["signin", { status: "signin" }],
    ["error", { status: "error" }],
  ];

  it("has the documented limit", () => {
    expect(INCOMPLETE_LIMIT).toBe(2);
  });

  it("ok with failed 0 or no failed resets the count", () => {
    expect(afterSync({ result: { status: "ok", failed: 0 }, mismatchStreak: 0, incompleteStreak: 1 }).incompleteStreak).toBe(0);
    expect(afterSync({ result: { status: "ok" }, mismatchStreak: 0, incompleteStreak: 1 }).incompleteStreak).toBe(0);
  });

  it.each(incompleteResults)("%s raises the count", (_n, result) => {
    expect(afterSync({ result, mismatchStreak: 0, incompleteStreak: 0 }).incompleteStreak).toBe(1);
    expect(afterSync({ result, mismatchStreak: 0 }).incompleteStreak).toBe(1);
  });

  it.each([["owner_mismatch"], ["busy"]])("%s leaves the count alone", (status) => {
    expect(afterSync({ result: { status }, mismatchStreak: 0, incompleteStreak: 1 }).incompleteStreak).toBe(1);
  });

  it("isBlocked on the incomplete count alone", () => {
    expect(isBlocked(0, INCOMPLETE_LIMIT - 1)).toBe(false);
    expect(isBlocked(0, INCOMPLETE_LIMIT)).toBe(true);
    expect(isBlocked(0)).toBe(false);
  });

  function walk(results: R[]) {
    let mismatchStreak = 0;
    let incompleteStreak = 0;
    const allowed: boolean[] = [];
    for (const result of results) {
      const a = afterSync({ result, mismatchStreak, incompleteStreak });
      mismatchStreak = a.mismatchStreak;
      incompleteStreak = a.incompleteStreak;
      allowed.push(a.rerunAllowed && !isBlocked(mismatchStreak, incompleteStreak));
    }
    return allowed;
  }

  it.each(incompleteResults)("walk: repeated %s allows reruns only up to the limit, then stays stopped", (_n, result) => {
    const allowed = walk(Array.from({ length: INCOMPLETE_LIMIT + 100 }, () => result));
    expect(allowed.filter(Boolean).length).toBe(INCOMPLETE_LIMIT - 1);
    expect(allowed.slice(INCOMPLETE_LIMIT).some(Boolean)).toBe(false);
  });

  it("walk: a mix of incomplete results and mismatches stops and stays stopped", () => {
    const mix: R[] = [];
    for (let i = 0; i < 60; i++) mix.push({ status: i % 2 ? "owner_mismatch" : "unreachable" });
    const allowed = walk(mix);
    expect(allowed.filter(Boolean).length).toBeLessThanOrEqual(INCOMPLETE_LIMIT + MISMATCH_LIMIT);
    expect(allowed.slice(6).some(Boolean)).toBe(false);
  });

  it("a complete sync after being blocked lets automatic syncs run again", () => {
    let a = afterSync({ result: { status: "unreachable" }, mismatchStreak: 0, incompleteStreak: 0 });
    a = afterSync({ result: { status: "unreachable" }, mismatchStreak: a.mismatchStreak, incompleteStreak: a.incompleteStreak });
    expect(isBlocked(a.mismatchStreak, a.incompleteStreak)).toBe(true);
    a = afterSync({ result: { status: "ok", failed: 0 }, mismatchStreak: a.mismatchStreak, incompleteStreak: a.incompleteStreak });
    expect(isBlocked(a.mismatchStreak, a.incompleteStreak)).toBe(false);
    expect(a.rerunAllowed).toBe(true);
    // and the first failure after that is again retried once
    a = afterSync({ result: { status: "unreachable" }, mismatchStreak: a.mismatchStreak, incompleteStreak: a.incompleteStreak });
    expect(a.rerunAllowed).toBe(true);
  });

  it("after ONE incomplete sync a rerun is still allowed", () => {
    for (const [, result] of incompleteResults) {
      expect(afterSync({ result, mismatchStreak: 0, incompleteStreak: 0 }).rerunAllowed).toBe(true);
    }
  });

  it("shouldStartSync still waits, never skips, inside the gap", () => {
    const d = shouldStartSync({ lastStartAt: NOW - 1_000, lastUserId: "u1", userId: "u1", now: NOW, force: false });
    expect(d.kind).toBe("wait");
  });

  it("error asks for a session check every time, also when blocked", () => {
    expect(afterSync({ result: { status: "error" }, mismatchStreak: 0, incompleteStreak: 0 }).refreshUser).toBe(true);
    expect(afterSync({ result: { status: "error" }, mismatchStreak: 0, incompleteStreak: 5 }).refreshUser).toBe(true);
    expect(afterSync({ result: { status: "error" }, mismatchStreak: 5, incompleteStreak: 5 }).refreshUser).toBe(true);
  });

  it("error never sets runAgain, so its session checks follow only syncs that were allowed to start", () => {
    expect(afterSync({ result: { status: "error" }, mismatchStreak: 0, incompleteStreak: 0 }).runAgain).toBe(false);
  });

  it("persist is asked for on ok even when failed > 0; not on other results", () => {
    expect(afterSync({ result: { status: "ok", failed: 3 }, mismatchStreak: 0 }).persist).toBe(true);
    expect(afterSync({ result: { status: "unreachable" }, mismatchStreak: 0 }).persist).toBe(false);
    expect(afterSync({ result: { status: "error" }, mismatchStreak: 0 }).persist).toBe(false);
  });
});

describe("isRecovery", () => {
  it("is false when the state never left live", () => {
    expect(isRecovery(null, NOW)).toBe(false);
  });
  it("is false just under the threshold, true at and above it", () => {
    expect(isRecovery(NOW - (RECOVERY_MIN_OFFLINE_MS - 1), NOW)).toBe(false);
    expect(isRecovery(NOW - RECOVERY_MIN_OFFLINE_MS, NOW)).toBe(true);
    expect(isRecovery(NOW - RECOVERY_MIN_OFFLINE_MS - 1, NOW)).toBe(true);
  });
  it("is false, without throwing, when the clock moved back", () => {
    expect(() => isRecovery(NOW + 60_000, NOW)).not.toThrow();
    expect(isRecovery(NOW + 60_000, NOW)).toBe(false);
  });
});

describe("startPermission", () => {
  const at = (over: Partial<Parameters<typeof startPermission>[0]> = {}) =>
    startPermission({ mismatchStreak: 0, incompleteStreak: 0, recoveryUsed: false, force: false, recovery: false, ...over });

  it("below the cap any start is allowed and a recovery spends nothing", () => {
    expect(at()).toEqual({ allowed: true, spendRecovery: false });
    expect(at({ recovery: true, incompleteStreak: INCOMPLETE_LIMIT - 1 })).toEqual({ allowed: true, spendRecovery: false });
    expect(at({ recovery: true, mismatchStreak: MISMATCH_LIMIT - 1 })).toEqual({ allowed: true, spendRecovery: false });
  });

  it.each([
    ["incomplete", { incompleteStreak: INCOMPLETE_LIMIT }],
    ["mismatch", { mismatchStreak: MISMATCH_LIMIT }],
  ])("at the cap (%s): no plain start, one recovery, then none", (_n, cap) => {
    expect(at(cap)).toEqual({ allowed: false, spendRecovery: false });
    expect(at({ ...cap, recovery: true })).toEqual({ allowed: true, spendRecovery: true });
    expect(at({ ...cap, recovery: true, recoveryUsed: true })).toEqual({ allowed: false, spendRecovery: false });
  });

  it("force is always allowed and spends nothing", () => {
    for (const recoveryUsed of [false, true]) {
      for (const recovery of [false, true]) {
        expect(at({ force: true, incompleteStreak: 9, mismatchStreak: 9, recoveryUsed, recovery })).toEqual({
          allowed: true,
          spendRecovery: false,
        });
      }
    }
  });

  it("only a complete sync resets recoveryUsed", () => {
    const base = { mismatchStreak: 0, incompleteStreak: 2, recoveryUsed: true };
    expect(afterSync({ result: { status: "ok", failed: 0 }, ...base }).recoveryUsed).toBe(false);
    for (const result of [{ status: "ok", failed: 1 }, { status: "unreachable" }, { status: "error" }, { status: "signin" }]) {
      expect(afterSync({ result, ...base }).recoveryUsed).toBe(true);
    }
  });
});

describe("30 minutes of a sync that always ends ok with failed 1", () => {
  /** Carries the counters as OfflineProvider does: the gap, the recovery flag, the result. */
  function simulate(minutes: number) {
    let mismatchStreak = 0;
    let incompleteStreak = 0;
    let recoveryUsed = false;
    let lastStartAt: number | null = null;
    let starts = 0;
    let t = 0;
    const ask = (force: boolean, recovery: boolean) => {
      const p = startPermission({ mismatchStreak, incompleteStreak, recoveryUsed, force, recovery });
      if (!p.allowed) return;
      const d = shouldStartSync({ lastStartAt, lastUserId: "u1", userId: "u1", now: t, force });
      if (d.kind !== "start") return;
      if (p.spendRecovery) recoveryUsed = true;
      lastStartAt = t;
      starts++;
      if (force) {
        mismatchStreak = 0;
        incompleteStreak = 0;
        recoveryUsed = false;
      }
      const a = afterSync({ result: { status: "ok", failed: 1 }, mismatchStreak, incompleteStreak, recoveryUsed });
      mismatchStreak = a.mismatchStreak;
      incompleteStreak = a.incompleteStreak;
      recoveryUsed = a.recoveryUsed;
    };
    // The first start, then every 30 seconds the state is back to live as a recovery.
    ask(false, false);
    for (t = PROBE_INTERVAL_MS; t <= minutes * 60_000; t += PROBE_INTERVAL_MS) ask(false, true);
    return {
      starts: () => starts,
      state: () => ({ mismatchStreak, incompleteStreak, recoveryUsed }),
      later: (force: boolean, recovery: boolean) => {
        t += PROBE_INTERVAL_MS;
        ask(force, recovery);
      },
    };
  }

  it("starts at most 3 syncs", () => {
    expect(simulate(30).starts()).toBeLessThanOrEqual(3);
  });

  it("one complete sync (Sync now) resets everything and automatic syncs run again", () => {
    const sim = simulate(30);
    const before = sim.starts();
    sim.later(true, false);
    expect(sim.starts()).toBe(before + 1);
    // The forced sync ended ok with failed 1 in this walk; make the next one complete.
    const done = afterSync({ result: { status: "ok", failed: 0 }, ...sim.state() });
    expect(done).toMatchObject({ mismatchStreak: 0, incompleteStreak: 0, recoveryUsed: false });
    expect(startPermission({ ...done, force: false, recovery: false })).toEqual({ allowed: true, spendRecovery: false });
  });
});
