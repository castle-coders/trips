// TDD 11.7: the page rules two Gate 3 reviewers found broken, tested as pure functions.
import { describe, expect, it } from "vitest";
import {
  LIVE_RELOAD_GAP_MS,
  autoLoadDecision,
  bannerText,
  isReadOnly,
  noUserScreen,
  notLiveView,
  shouldWriteThrough,
  type AutoLoadInput,
  type LiveLoadOutcome,
  type NotLiveViewInput,
  type WriteThroughInput,
} from "../src/lib/offline/pageRules";
import type { ConnectionState } from "../src/lib/offline/connection";
import type { AuthStatus } from "../src/lib/offline/authDecision";

const GAP = LIVE_RELOAD_GAP_MS;

describe("autoLoadDecision", () => {
  const base: AutoLoadInput = { now: 1_000_000, lastStartAt: 1_000_000 - 1000, last: "ok", liveOnScreen: true, explicit: false };
  const d = (o: Partial<AutoLoadInput>) => autoLoadDecision({ ...base, ...o });

  it("the gap is 15 seconds", () => expect(GAP).toBe(15_000));

  it.each(["connection", "failed"] as const)(
    "a page cannot reload at request rate when every load fails (%s)",
    (outcome) => {
      let lastStartAt: number | null = null;
      let last: LiveLoadOutcome | null = null;
      let loads = 0;
      const t0 = 5_000_000;
      for (let now = t0; now <= t0 + 30_000; now += 60) {
        const r = autoLoadDecision({ now, lastStartAt, last, liveOnScreen: false, explicit: false });
        if (r.kind === "load") {
          loads++;
          lastStartAt = now;
          last = outcome; // the load fails at once
        }
      }
      expect(loads).toBeGreaterThanOrEqual(1);
      expect(loads).toBeLessThanOrEqual(3);
    },
  );

  it("explicit always loads", () => {
    for (const last of ["ok", "connection", "failed", "running"] as const) {
      expect(d({ explicit: true, last, lastStartAt: base.now })).toEqual({ kind: "load" });
    }
  });
  it("no previous load loads", () => {
    expect(d({ lastStartAt: null, last: null })).toEqual({ kind: "load" });
  });
  it("a running load is skipped, even long after it started", () => {
    expect(d({ last: "running" })).toEqual({ kind: "skip" });
    expect(d({ last: "running", lastStartAt: base.now - 10 * GAP })).toEqual({ kind: "skip" });
  });
  it("inside the gap after ok: skip with live data, load without", () => {
    expect(d({ last: "ok", liveOnScreen: true })).toEqual({ kind: "skip" });
    expect(d({ last: "ok", liveOnScreen: false })).toEqual({ kind: "load" });
  });
  it.each(["connection", "failed"] as const)("inside the gap after %s: wait the remaining time", (last) => {
    expect(d({ last, lastStartAt: base.now - 4000 })).toEqual({ kind: "wait", ms: GAP - 4000 });
  });
  it.each(["ok", "connection", "failed"] as const)("exactly at the gap after %s: load", (last) => {
    expect(d({ last, lastStartAt: base.now - GAP })).toEqual({ kind: "load" });
    expect(d({ last, lastStartAt: base.now - GAP - 1 })).toEqual({ kind: "load" });
  });
  it("one millisecond before the gap waits 1 ms", () => {
    expect(d({ last: "failed", lastStartAt: base.now - GAP + 1 })).toEqual({ kind: "wait", ms: 1 });
  });
  it("a fractional remainder is rounded up, never zero", () => {
    const r = d({ last: "failed", lastStartAt: base.now - GAP + 0.2 });
    expect(r).toEqual({ kind: "wait", ms: 1 });
  });
  it("the wait is within 1..gap, also when the clock moved back", () => {
    for (const back of [0, 1, 500, GAP, 10 * GAP]) {
      const r = d({ last: "connection", lastStartAt: base.now + back });
      expect(r.kind).toBe("wait");
      if (r.kind === "wait") {
        expect(r.ms).toBeGreaterThanOrEqual(1);
        expect(r.ms).toBeLessThanOrEqual(GAP);
      }
    }
  });
});

describe("notLiveView", () => {
  const base: NotLiveViewInput = { installed: true, userId: "u-1", hasBundle: false, liveOnScreen: true, storeOwnedByUser: true };
  const v = (o: Partial<NotLiveViewInput>) => notLiveView({ ...base, ...o });

  it("installed, live data, store not owned by the user (signed out elsewhere): notice, never keep", () => {
    const r = v({ storeOwnedByUser: false });
    expect(r.kind).toBe("notice");
    expect(r).toMatchObject({ which: "installed" });
  });
  it("a bundle gives saved", () => {
    expect(v({ hasBundle: true })).toEqual({ kind: "saved" });
    expect(v({ hasBundle: true, storeOwnedByUser: false, liveOnScreen: false })).toEqual({ kind: "saved" });
  });
  it("a tab with a user keeps live data, whatever the store says", () => {
    expect(v({ installed: false, storeOwnedByUser: false })).toEqual({ kind: "keep" });
  });
  it("a tab without a user does not keep", () => {
    expect(v({ installed: false, userId: null }).kind).toBe("notice");
  });
  it("installed with the store owned keeps", () => {
    expect(v({})).toEqual({ kind: "keep" });
  });
  it("installed without a user does not keep", () => {
    expect(v({ userId: null }).kind).toBe("notice");
  });
  it("no live data on screen: notice", () => {
    expect(v({ liveOnScreen: false }).kind).toBe("notice");
    expect(v({ installed: false, liveOnScreen: false }).kind).toBe("notice");
  });
  it("the notice texts are the FDD's (5.5)", () => {
    expect(v({ liveOnScreen: false })).toEqual({
      kind: "notice",
      which: "installed",
      text: "This trip isn't saved on this device. Connect to open it.",
    });
    expect(v({ installed: false, liveOnScreen: false })).toEqual({
      kind: "notice",
      which: "tab",
      text: "A connection is needed to open this trip.",
    });
  });
});

describe("isReadOnly", () => {
  it.each([
    ["live", false, false],
    ["live", true, true],
    ["offline", false, true],
    ["offline", true, true],
    ["signin_needed", false, true],
    ["signin_needed", true, true],
  ] as Array<[ConnectionState, boolean, boolean]>)("%s, showingSaved=%s -> %s", (conn, saved, expected) => {
    expect(isReadOnly(conn, saved)).toBe(expected);
  });
});

describe("shouldWriteThrough", () => {
  const pass: WriteThroughInput = {
    installed: true,
    userId: "u-1",
    tripId: "t-1",
    conn: "live",
    signingOut: false,
    trip: { id: "t-1" },
    participants: [{ tripId: "t-1" }],
    items: [{ tripId: "t-1" }],
    source: { kind: "live", tripId: "t-1", userId: "u-1" },
    alreadyWritten: false,
  };
  it("all conditions true: writes", () => expect(shouldWriteThrough(pass)).toBe(true));

  const flips: Array<[string, Partial<WriteThroughInput>]> = [
    ["not installed", { installed: false }],
    ["no user", { userId: null }],
    ["no trip id", { tripId: null }],
    ["no trip", { trip: null }],
    ["state offline", { conn: "offline" }],
    ["state signin_needed", { conn: "signin_needed" }],
    ["signing out", { signingOut: true }],
    ["no source", { source: null }],
    ["source saved", { source: { kind: "saved", tripId: "t-1", userId: "u-1" } }],
    ["source for another trip", { source: { kind: "live", tripId: "t-2", userId: "u-1" } }],
    ["source for another user", { source: { kind: "live", tripId: "t-1", userId: "u-2" } }],
    ["trip row for another trip", { trip: { id: "t-2" } }],
    ["a participant for another trip", { participants: [{ tripId: "t-1" }, { tripId: "t-2" }] }],
    ["an item for another trip", { items: [{ tripId: "t-1" }, { tripId: "t-2" }] }],
    ["already written", { alreadyWritten: true }],
  ];
  it.each(flips)("%s: does not write", (_name, change) => {
    expect(shouldWriteThrough({ ...pass, ...change })).toBe(false);
  });
});

describe("bannerText", () => {
  const b = (conn: ConnectionState, installed: boolean, tripCount: number | null, syncedAt: string | null) =>
    bannerText({ conn, installed, tripCount, syncedAt });
  const T = "Nov 29, 2026, 9:00 AM";

  it("nothing when live", () => {
    expect(b("live", true, 3, T)).toBeNull();
    expect(b("live", false, null, null)).toBeNull();
  });
  it("FDD 5.6 rows", () => {
    expect(b("offline", true, 2, T)).toEqual({ text: `Offline. Showing trips saved ${T}.`, button: "retry" });
    expect(b("offline", true, 0, null)).toEqual({ text: "Offline. No trips are saved on this device.", button: "retry" });
    expect(b("signin_needed", true, 2, T)).toEqual({ text: `Signed out. Showing trips saved ${T}.`, button: "signin" });
    expect(b("offline", false, 5, T)).toEqual({
      text: "Offline. Trips are saved only in the installed app.",
      button: "retry",
    });
    expect(b("signin_needed", false, 5, T)).toEqual({ text: "Signed out.", button: "signin" });
  });
  it("tripCount 0 with a sync time still says nothing is saved", () => {
    const r = b("offline", true, 0, T);
    expect(r?.text).toBe("Offline. No trips are saved on this device.");
    expect(r?.text).not.toContain(T);
    expect(b("signin_needed", true, 0, T)?.text).not.toMatch(/Showing trips saved/);
  });
  it("tripCount null in the installed app does not claim nothing is saved", () => {
    for (const conn of ["offline", "signin_needed"] as const) {
      const r = b(conn, true, null, null);
      expect(r?.text).not.toMatch(/No trips are saved/);
      expect(r?.text).not.toMatch(/Showing trips saved/);
    }
  });
  it("saved trips without a sync time leave the time out", () => {
    expect(b("offline", true, 2, null)?.text).toBe("Offline. Showing trips saved on this device.");
  });
  it("reads no owner or identity from the input", () => {
    const input = { conn: "offline", installed: true, tripCount: 1, syncedAt: T, owner: "SECRET-OWNER" } as Parameters<typeof bannerText>[0];
    expect(JSON.stringify(bannerText(input))).not.toContain("SECRET-OWNER");
  });
});

describe("noUserScreen", () => {
  const expected: Record<AuthStatus, Record<ConnectionState, string>> = {
    loading: { offline: "loading", signin_needed: "loading", live: "loading" },
    ready: { offline: "offline", signin_needed: "signin", live: "failure" },
    error: { offline: "offline", signin_needed: "failure", live: "failure" },
    signed_out: { offline: "signed_out", signin_needed: "signed_out", live: "signed_out" },
    no_access: { offline: "no_access", signin_needed: "no_access", live: "no_access" },
  };
  const cases = (Object.keys(expected) as AuthStatus[]).flatMap((s) =>
    (["offline", "signin_needed", "live"] as ConnectionState[]).map((c) => [s, c, expected[s][c]] as const),
  );
  it("covers fifteen combinations", () => expect(cases).toHaveLength(15));
  it.each(cases)("%s / %s -> %s", (status, conn, screen) => {
    expect(noUserScreen(status, conn)).toBe(screen);
  });
  it("only loading returns loading; all others have a control", () => {
    const withControl = ["offline", "signin", "signed_out", "no_access", "failure"];
    for (const [s, c] of cases.map((x) => [x[0], x[1]] as const)) {
      const r = noUserScreen(s, c);
      if (s === "loading") expect(r).toBe("loading");
      else expect(withControl).toContain(r);
    }
  });
});
