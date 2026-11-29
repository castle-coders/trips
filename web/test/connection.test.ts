// connection.ts (TDD 9, FDD 5.4): the app-wide connection state.
//
// The module keeps its state and listeners at module level with no reset, so every test
// loads a fresh copy. The initial state is read from `navigator.onLine` when the module is
// evaluated, so `navigator` is stubbed before the import where a test needs a starting state.
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it, vi } from "vitest";

type Connection = typeof import("../src/lib/offline/connection");
type ConnectionState = import("../src/lib/offline/connection").ConnectionState;
type Outcome = import("../src/lib/offline/connection").Outcome;

/** A fresh copy of the module. Candidate for helpers.ts (see the QA report). */
async function freshConnection(): Promise<Connection> {
  vi.resetModules();
  return import("../src/lib/offline/connection");
}

const STATE_FOR: Array<[Outcome, ConnectionState]> = [
  ["answer", "live"],
  ["unreachable", "offline"],
  ["signin", "signin_needed"],
];

const OUTCOME_FOR: Record<ConnectionState, Outcome> = {
  live: "answer",
  offline: "unreachable",
  signin_needed: "signin",
};

/** A fresh module brought to `start` by the outcome that gives it. */
async function startingIn(start: ConnectionState): Promise<Connection> {
  const connection = await freshConnection();
  connection.reportOutcome(OUTCOME_FOR[start]);
  expect(connection.getConnectionState()).toBe(start);
  return connection;
}

describe("connection: initial state", () => {
  it("is offline when navigator.onLine is false", async () => {
    vi.stubGlobal("navigator", { onLine: false });
    const connection = await freshConnection();
    expect(connection.getConnectionState()).toBe("offline");
  });

  it("is live when navigator.onLine is true", async () => {
    vi.stubGlobal("navigator", { onLine: true });
    const connection = await freshConnection();
    expect(connection.getConnectionState()).toBe("live");
  });

  it("is live when navigator has no onLine", async () => {
    vi.stubGlobal("navigator", {});
    const connection = await freshConnection();
    expect(connection.getConnectionState()).toBe("live");
  });

  it("is live when navigator.onLine is undefined", async () => {
    vi.stubGlobal("navigator", { onLine: undefined });
    const connection = await freshConnection();
    expect(connection.getConnectionState()).toBe("live");
  });

  it("is live when there is no navigator at all", async () => {
    vi.stubGlobal("navigator", undefined);
    expect(typeof navigator).toBe("undefined");
    const connection = await freshConnection();
    expect(connection.getConnectionState()).toBe("live");
  });

  it("is read once: a later change of navigator.onLine does not move the state", async () => {
    const fakeNavigator = { onLine: true };
    vi.stubGlobal("navigator", fakeNavigator);
    const connection = await freshConnection();
    fakeNavigator.onLine = false;
    expect(connection.getConnectionState()).toBe("live");
  });

  it("does not call listeners for the initial state", async () => {
    vi.stubGlobal("navigator", { onLine: false });
    const connection = await freshConnection();
    const listener = vi.fn();
    connection.subscribeConnection(listener);
    expect(listener).not.toHaveBeenCalled();
  });
});

describe("connection: the state is a function of the last outcome", () => {
  const starts: ConnectionState[] = ["live", "offline", "signin_needed"];

  for (const start of starts) {
    for (const [outcome, expected] of STATE_FOR) {
      it(`from ${start}, ${outcome} gives ${expected}`, async () => {
        const connection = await startingIn(start);
        const listener = vi.fn();
        connection.subscribeConnection(listener);

        connection.reportOutcome(outcome);

        expect(connection.getConnectionState()).toBe(expected);
        expect(listener).toHaveBeenCalledTimes(expected === start ? 0 : 1);
      });
    }
  }

  it("an initial offline guess is replaced by the first outcome", async () => {
    vi.stubGlobal("navigator", { onLine: false });
    const connection = await freshConnection();
    connection.reportOutcome("answer");
    expect(connection.getConnectionState()).toBe("live");
  });

  it("an outcome wins over what navigator.onLine says", async () => {
    // FDD 5.3: onLine is true on a connection that goes nowhere.
    vi.stubGlobal("navigator", { onLine: true });
    const connection = await freshConnection();
    connection.reportOutcome("unreachable");
    expect(connection.getConnectionState()).toBe("offline");
  });

  it("follows a sequence of outcomes, keeping only the last", async () => {
    const connection = await freshConnection();
    const seen: ConnectionState[] = [];
    const sequence: Outcome[] = ["unreachable", "signin", "answer", "signin", "unreachable", "answer"];
    for (const outcome of sequence) {
      connection.reportOutcome(outcome);
      seen.push(connection.getConnectionState());
    }
    expect(seen).toEqual(["offline", "signin_needed", "live", "signin_needed", "offline", "live"]);
  });
});

describe("connection: listeners", () => {
  it("fire once when the same outcome is reported twice", async () => {
    const connection = await freshConnection();
    const listener = vi.fn();
    connection.subscribeConnection(listener);

    connection.reportOutcome("unreachable");
    connection.reportOutcome("unreachable");

    expect(listener).toHaveBeenCalledTimes(1);
  });

  it("do not fire for an outcome that matches the initial state", async () => {
    const connection = await freshConnection();
    const listener = vi.fn();
    connection.subscribeConnection(listener);

    connection.reportOutcome("answer");

    expect(listener).not.toHaveBeenCalled();
  });

  it("fire once per change over a run with repeats", async () => {
    const connection = await freshConnection();
    const listener = vi.fn();
    connection.subscribeConnection(listener);

    const sequence: Outcome[] = ["answer", "unreachable", "unreachable", "signin", "signin", "answer", "answer"];
    for (const outcome of sequence) connection.reportOutcome(outcome);

    expect(listener).toHaveBeenCalledTimes(3);
  });

  it("are called with no arguments", async () => {
    const connection = await freshConnection();
    const listener = vi.fn();
    connection.subscribeConnection(listener);

    connection.reportOutcome("signin");

    expect(listener.mock.calls).toEqual([[]]);
  });

  it("read the new state when called", async () => {
    const connection = await freshConnection();
    const seen: ConnectionState[] = [];
    connection.subscribeConnection(() => seen.push(connection.getConnectionState()));

    connection.reportOutcome("unreachable");
    connection.reportOutcome("signin");
    connection.reportOutcome("answer");

    expect(seen).toEqual(["offline", "signin_needed", "live"]);
  });

  it("are all called on a change", async () => {
    const connection = await freshConnection();
    const first = vi.fn();
    const second = vi.fn();
    const third = vi.fn();
    connection.subscribeConnection(first);
    connection.subscribeConnection(second);
    connection.subscribeConnection(third);

    connection.reportOutcome("unreachable");

    expect(first).toHaveBeenCalledTimes(1);
    expect(second).toHaveBeenCalledTimes(1);
    expect(third).toHaveBeenCalledTimes(1);
  });

  it("stop being called after unsubscribe, and the others keep being called", async () => {
    const connection = await freshConnection();
    const removed = vi.fn();
    const kept = vi.fn();
    const unsubscribe = connection.subscribeConnection(removed);
    connection.subscribeConnection(kept);

    connection.reportOutcome("unreachable");
    unsubscribe();
    connection.reportOutcome("answer");

    expect(removed).toHaveBeenCalledTimes(1);
    expect(kept).toHaveBeenCalledTimes(2);
  });

  it("can be unsubscribed twice without harm", async () => {
    const connection = await freshConnection();
    const removed = vi.fn();
    const kept = vi.fn();
    const unsubscribe = connection.subscribeConnection(removed);
    connection.subscribeConnection(kept);

    unsubscribe();
    expect(() => unsubscribe()).not.toThrow();
    connection.reportOutcome("unreachable");

    expect(removed).not.toHaveBeenCalled();
    expect(kept).toHaveBeenCalledTimes(1);
  });

  it("can be subscribed again after unsubscribe", async () => {
    const connection = await freshConnection();
    const listener = vi.fn();
    connection.subscribeConnection(listener)();
    connection.subscribeConnection(listener);

    connection.reportOutcome("unreachable");

    expect(listener).toHaveBeenCalledTimes(1);
  });

  it("a listener that unsubscribes itself during the call does not stop the others", async () => {
    const connection = await freshConnection();
    const before = vi.fn();
    const after = vi.fn();
    connection.subscribeConnection(before);
    const unsubscribeSelf = connection.subscribeConnection(() => {
      selfCalls += 1;
      unsubscribeSelf();
    });
    let selfCalls = 0;
    connection.subscribeConnection(after);

    connection.reportOutcome("unreachable");

    expect(before).toHaveBeenCalledTimes(1);
    expect(selfCalls).toBe(1);
    expect(after).toHaveBeenCalledTimes(1);

    connection.reportOutcome("answer");

    expect(before).toHaveBeenCalledTimes(2);
    expect(selfCalls).toBe(1);
    expect(after).toHaveBeenCalledTimes(2);
  });

  it("a listener that unsubscribes another during the call does not break the loop", async () => {
    const connection = await freshConnection();
    const calls: string[] = [];
    const unsubscribes: Array<() => void> = [];

    connection.subscribeConnection(() => {
      calls.push("remover");
      // Removes one listener that has not run yet in this round.
      unsubscribes[0]?.();
    });
    unsubscribes.push(connection.subscribeConnection(() => calls.push("removed")));
    connection.subscribeConnection(() => calls.push("last"));

    expect(() => connection.reportOutcome("unreachable")).not.toThrow();

    // Whether "removed" still gets this round's call is not promised; the others must run.
    expect(calls).toContain("remover");
    expect(calls).toContain("last");
    expect(calls.filter((c) => c === "remover")).toHaveLength(1);
    expect(calls.filter((c) => c === "last")).toHaveLength(1);

    calls.length = 0;
    connection.reportOutcome("answer");

    expect(calls).toEqual(["remover", "last"]);
  });

  it("a listener added during the call is called on the next change", async () => {
    const connection = await freshConnection();
    const late = vi.fn();
    let added = false;
    connection.subscribeConnection(() => {
      if (added) return;
      added = true;
      connection.subscribeConnection(late);
    });

    connection.reportOutcome("unreachable");
    late.mockClear();
    connection.reportOutcome("answer");

    expect(late).toHaveBeenCalledTimes(1);
  });
});

describe("connection: tickets (TDD 9, corrected 2026-11-29 Gate 2)", () => {
  // Rule: answer and signin reported with a ticket raise the record to the largest such ticket;
  // without a ticket they leave it alone. An unreachable with a ticket is ignored only when the
  // ticket is smaller than the record; one with no ticket always applies.
  it("beginRequest returns increasing numbers", async () => {
    const c = await freshConnection();
    const t = [c.beginRequest(), c.beginRequest(), c.beginRequest()];
    expect(t[1]).toBeGreaterThan(t[0]);
    expect(t[2]).toBeGreaterThan(t[1]);
  });

  it("example 1: A, B, C start, C answers, A fails: ignored", async () => {
    const c = await freshConnection();
    const listener = vi.fn();
    const a = c.beginRequest();
    c.beginRequest();
    const cc = c.beginRequest();
    c.reportOutcome("answer", cc);
    c.subscribeConnection(listener);
    c.reportOutcome("unreachable", a);
    expect(c.getConnectionState()).toBe("live");
    expect(listener).not.toHaveBeenCalled();
  });

  it("example 2: A to E start, A answers, B to E fail: each applies, and the state is offline", async () => {
    const c = await freshConnection();
    const [a, ...rest] = [1, 2, 3, 4, 5].map(() => c.beginRequest());
    c.reportOutcome("answer", a);
    expect(rest).toHaveLength(4);
    for (const t of rest) {
      c.reportOutcome("unreachable", t);
      expect(c.getConnectionState()).toBe("offline");
    }
  });

  it("example 3: A stalls, B starts and answers, A fails: ignored", async () => {
    const c = await freshConnection();
    const a = c.beginRequest();
    const b = c.beginRequest();
    c.reportOutcome("answer", b);
    c.reportOutcome("unreachable", a);
    expect(c.getConnectionState()).toBe("live");
  });

  it("example 4: A and B start, A answers, B fails: applies", async () => {
    const c = await freshConnection();
    const a = c.beginRequest();
    const b = c.beginRequest();
    c.reportOutcome("answer", a);
    c.reportOutcome("unreachable", b);
    expect(c.getConnectionState()).toBe("offline");
  });

  it("an unreachable with the same ticket as the record applies", async () => {
    const c = await freshConnection();
    const t = c.beginRequest();
    c.reportOutcome("answer", t);
    c.reportOutcome("unreachable", t);
    expect(c.getConnectionState()).toBe("offline");
  });

  it("a lower-ticket answer does not lower the record", async () => {
    const c = await freshConnection();
    const a = c.beginRequest();
    const b = c.beginRequest();
    const cc = c.beginRequest();
    c.reportOutcome("answer", cc);
    c.reportOutcome("answer", a); // late, older answer
    c.reportOutcome("unreachable", b); // b < record (cc): still ignored
    expect(c.getConnectionState()).toBe("live");
  });

  it("a ticketless answer leaves the record alone", async () => {
    const c = await freshConnection();
    const t = c.beginRequest();
    c.reportOutcome("answer"); // no ticket: not a record
    c.reportOutcome("unreachable", t);
    expect(c.getConnectionState()).toBe("offline");
  });

  it("an unreachable with no ticket always applies, even right after a ticketed answer", async () => {
    const c = await freshConnection();
    c.reportOutcome("answer", c.beginRequest());
    c.reportOutcome("unreachable");
    expect(c.getConnectionState()).toBe("offline");
  });

  it("an unreachable with a ticket applies when no answer has been reported yet", async () => {
    const c = await freshConnection();
    c.reportOutcome("unreachable", c.beginRequest());
    expect(c.getConnectionState()).toBe("offline");
  });

  it("signin and answer always apply, whatever the ticket", async () => {
    const c = await freshConnection();
    const a = c.beginRequest();
    const b = c.beginRequest();
    c.reportOutcome("answer", b);
    c.reportOutcome("signin", a);
    expect(c.getConnectionState()).toBe("signin_needed");
    c.reportOutcome("answer", a);
    expect(c.getConnectionState()).toBe("live");
  });

  it("a signin with a ticket, then an older unreachable: stays signin_needed", async () => {
    const c = await freshConnection();
    const older = c.beginRequest();
    const s = c.beginRequest();
    c.reportOutcome("signin", s);
    c.reportOutcome("unreachable", older);
    expect(c.getConnectionState()).toBe("signin_needed");
  });

  it("a signin with a ticket, then a newer unreachable: offline", async () => {
    const c = await freshConnection();
    const s = c.beginRequest();
    const newer = c.beginRequest();
    c.reportOutcome("signin", s);
    c.reportOutcome("unreachable", newer);
    expect(c.getConnectionState()).toBe("offline");
  });

  it("a later answer moves the record forward, so a ticket issued before it is ignored", async () => {
    const c = await freshConnection();
    c.reportOutcome("answer", c.beginRequest());
    const old = c.beginRequest();
    const newer = c.beginRequest();
    c.reportOutcome("answer", newer);
    c.reportOutcome("unreachable", old);
    expect(c.getConnectionState()).toBe("live");
  });

  it("an ignored report calls no listener", async () => {
    const c = await freshConnection();
    const old = c.beginRequest();
    c.reportOutcome("answer", c.beginRequest());
    const listener = vi.fn();
    c.subscribeConnection(listener);
    c.reportOutcome("unreachable", old);
    expect(listener).not.toHaveBeenCalled();
    expect(c.getConnectionState()).toBe("live");
  });
});

describe("connection: module shape", () => {
  it("exports the five functions of TDD 9", async () => {
    const connection = await freshConnection();
    expect(typeof connection.getConnectionState).toBe("function");
    expect(typeof connection.reportOutcome).toBe("function");
    expect(typeof connection.beginRequest).toBe("function");
    expect(typeof connection.subscribeConnection).toBe("function");
    // Not rendered: the harness has no DOM and no React rendering.
    expect(typeof connection.useConnection).toBe("function");
  });

  it("imports nothing but react, and never names window or document", () => {
    const path = fileURLToPath(new URL("../src/lib/offline/connection.ts", import.meta.url));
    const source = readFileSync(path, "utf8");
    // Comments removed, so the file's own prose ("never touches `window`") does not count.
    const code = source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/.*$/gm, "");

    const specifiers = [
      ...[...code.matchAll(/\bfrom\s*["']([^"']+)["']/g)].map((m) => m[1]),
      ...[...code.matchAll(/\bimport\s*["']([^"']+)["']/g)].map((m) => m[1]),
      ...[...code.matchAll(/\bimport\s*\(\s*["']([^"']+)["']/g)].map((m) => m[1]),
      ...[...code.matchAll(/\brequire\s*\(\s*["']([^"']+)["']/g)].map((m) => m[1]),
    ];

    expect(specifiers).toEqual(["react"]);
    expect(code).not.toMatch(/\bwindow\b/);
    expect(code).not.toMatch(/\bdocument\b/);
  });
});
