// authDecision.ts (TDD 10.2 and 10.4, Gate 2): the pure mapping from a session result to what
// AuthProvider shows. Every row of the TDD 10.2 table is one entry in a table below.
import { describe, expect, it, vi } from "vitest";
import { buildMe } from "./helpers";
import { allowsAutoSignIn, decideAuth, isStartReason, pageAllowsAutoSignIn, type FetchReason, type AuthDecision, type AuthDecisionInput } from "../src/lib/offline/authDecision";
import type { SessionStart } from "../src/lib/offline/session";
import { identityOf } from "../src/lib/offline/store";

const me = buildMe({ id: "user-1" });
const saved = identityOf(me);
const other = identityOf(buildMe({ id: "user-2" }));

interface Case {
  name: string;
  result: SessionStart;
  /** Overrides of the defaults: autoSignIn false, start false, no current user, not dev, not installed. */
  input?: Partial<Omit<AuthDecisionInput, "result" | "claim">>;
  /** What `claim()` answers when it is called. */
  claims?: boolean;
  /** How many times `claim` may be called (and must be). */
  claimCalls: 0 | 1;
  expected: AuthDecision;
}

const keepAll = { user: "keep", status: "keep" } as const;
const none = { effect: "none", clearAutoSignIn: false } as const;

const CASES: Case[] = [
  // live
  { name: "live: sets the user, ready, clears the flag", result: { kind: "live", user: me }, claimCalls: 0,
    expected: { user: me, status: "ready", effect: "none", clearAutoSignIn: true } },
  { name: "live with autoSignIn and start: still no claim", result: { kind: "live", user: me },
    input: { autoSignIn: true, start: true }, claimCalls: 0,
    expected: { user: me, status: "ready", effect: "none", clearAutoSignIn: true } },
  { name: "live in dev: same", result: { kind: "live", user: me }, input: { dev: true }, claimCalls: 0,
    expected: { user: me, status: "ready", effect: "none", clearAutoSignIn: true } },

  // signin_needed, the one row that may navigate
  { name: "signin_needed, autoSignIn, claim true: sign-in, user and status kept", result: { kind: "signin_needed", user: null },
    input: { autoSignIn: true, start: true }, claims: true, claimCalls: 1,
    expected: { ...keepAll, effect: "sign-in", clearAutoSignIn: false } },
  { name: "signin_needed with a saved identity, autoSignIn, claim true: sign-in", result: { kind: "signin_needed", user: saved },
    input: { autoSignIn: true }, claims: true, claimCalls: 1,
    expected: { ...keepAll, effect: "sign-in", clearAutoSignIn: false } },
  { name: "signin_needed, autoSignIn, claim false (recent attempt): saved identity, ready, no navigation",
    result: { kind: "signin_needed", user: saved }, input: { autoSignIn: true, start: true }, claims: false, claimCalls: 1,
    expected: { user: saved, status: "ready", ...none } },
  { name: "signin_needed, no autoSignIn (probe or manual): never claims, saved identity shown",
    result: { kind: "signin_needed", user: saved }, input: { autoSignIn: false, start: true }, claimCalls: 0,
    expected: { user: saved, status: "ready", ...none } },
  { name: "signin_needed in dev with autoSignIn: never claims, never navigates",
    result: { kind: "signin_needed", user: saved }, input: { autoSignIn: true, dev: true, start: true }, claimCalls: 0,
    expected: { user: saved, status: "ready", ...none } },
  { name: "signin_needed in dev, installed or not, no user: no dev-login-reset (only offline resets)",
    result: { kind: "signin_needed", user: null }, input: { autoSignIn: true, dev: true, start: true }, claimCalls: 0,
    expected: { user: null, status: "ready", ...none } },

  // offline
  { name: "offline with a saved identity: shown, ready", result: { kind: "offline", user: saved }, input: { start: true }, claimCalls: 0,
    expected: { user: saved, status: "ready", ...none } },
  { name: "offline with autoSignIn: never claims", result: { kind: "offline", user: saved }, input: { autoSignIn: true, start: true }, claimCalls: 0,
    expected: { user: saved, status: "ready", ...none } },

  // keep-user rule
  { name: "offline, user null, not start, user on screen: keep", result: { kind: "offline", user: null },
    input: { currentUser: { id: "user-1" } }, claimCalls: 0, expected: { user: "keep", status: "ready", ...none } },
  { name: "signin_needed, user null, not start, user on screen: keep", result: { kind: "signin_needed", user: null },
    input: { currentUser: { id: "user-1" } }, claimCalls: 0, expected: { user: "keep", status: "ready", ...none } },
  { name: "offline, user null, start, user on screen: null", result: { kind: "offline", user: null },
    input: { start: true, currentUser: { id: "user-1" } }, claimCalls: 0, expected: { user: null, status: "ready", ...none } },
  { name: "signin_needed, user null, start (no autoSignIn), user on screen: null", result: { kind: "signin_needed", user: null },
    input: { start: true, currentUser: { id: "user-1" } }, claimCalls: 0, expected: { user: null, status: "ready", ...none } },
  { name: "offline, user null, no user on screen, not start: stays null (keep with nothing)", result: { kind: "offline", user: null },
    claimCalls: 0, expected: { user: "keep", status: "ready", ...none } },
  { name: "saved identity with the same id as the user on screen: keep the richer object", result: { kind: "offline", user: saved },
    input: { currentUser: { id: "user-1" } }, claimCalls: 0, expected: { user: "keep", status: "ready", ...none } },
  { name: "saved identity with a different id: replaces the user on screen", result: { kind: "offline", user: other },
    input: { currentUser: { id: "user-1" } }, claimCalls: 0, expected: { user: other, status: "ready", ...none } },
  { name: "signin_needed, saved identity with the same id: keep (claim false)", result: { kind: "signin_needed", user: saved },
    input: { currentUser: { id: "user-1" }, autoSignIn: true }, claims: false, claimCalls: 1,
    expected: { user: "keep", status: "ready", ...none } },

  // other kinds
  { name: "no_access", result: { kind: "no_access" }, claimCalls: 0,
    expected: { user: null, status: "no_access", ...none } },
  { name: "no_access replaces a user on screen", result: { kind: "no_access" }, input: { currentUser: { id: "user-1" }, autoSignIn: true }, claimCalls: 0,
    expected: { user: null, status: "no_access", ...none } },
  { name: "signed_out", result: { kind: "signed_out" }, claimCalls: 0,
    expected: { user: null, status: "signed_out", ...none } },
  { name: "error", result: { kind: "error", message: "fake" }, claimCalls: 0,
    expected: { user: null, status: "error", ...none } },
  { name: "error replaces a user on screen", result: { kind: "error", message: "fake" }, input: { currentUser: { id: "user-1" } }, claimCalls: 0,
    expected: { user: null, status: "error", ...none } },
  { name: "logout_redirect: user null, status loading, logout-redirect", result: { kind: "logout_redirect" },
    input: { currentUser: { id: "user-1" }, autoSignIn: true }, claimCalls: 0,
    expected: { user: null, status: "loading", effect: "logout-redirect", clearAutoSignIn: false } },

  // dev rows
  { name: "dev, no_access: dev-login-reset", result: { kind: "no_access" }, input: { dev: true }, claimCalls: 0,
    expected: { user: null, status: "no_access", effect: "dev-login-reset", clearAutoSignIn: false } },
  { name: "dev, error: dev-login-reset", result: { kind: "error", message: "fake" }, input: { dev: true }, claimCalls: 0,
    expected: { user: null, status: "error", effect: "dev-login-reset", clearAutoSignIn: false } },
  { name: "dev, signed_out: no reset", result: { kind: "signed_out" }, input: { dev: true }, claimCalls: 0,
    expected: { user: null, status: "signed_out", ...none } },
  { name: "dev, offline, not installed, no user remains (start): dev-login-reset", result: { kind: "offline", user: null },
    input: { dev: true, start: true }, claimCalls: 0,
    expected: { user: null, status: "ready", effect: "dev-login-reset", clearAutoSignIn: false } },
  { name: "dev, offline, not installed, user null, not start, none on screen: dev-login-reset", result: { kind: "offline", user: null },
    input: { dev: true }, claimCalls: 0,
    expected: { user: "keep", status: "ready", effect: "dev-login-reset", clearAutoSignIn: false } },
  { name: "dev, offline, not installed, user null, not start, user on screen: kept, no reset", result: { kind: "offline", user: null },
    input: { dev: true, currentUser: { id: "user-1" } }, claimCalls: 0,
    expected: { user: "keep", status: "ready", ...none } },
  { name: "dev, offline, not installed, saved identity: no reset", result: { kind: "offline", user: saved },
    input: { dev: true, start: true }, claimCalls: 0, expected: { user: saved, status: "ready", ...none } },
  { name: "dev, offline, installed, no user: no reset", result: { kind: "offline", user: null },
    input: { dev: true, installed: true, start: true }, claimCalls: 0, expected: { user: null, status: "ready", ...none } },
  { name: "not dev, offline, not installed, no user: no reset", result: { kind: "offline", user: null },
    input: { start: true }, claimCalls: 0, expected: { user: null, status: "ready", ...none } },
  { name: "dev, installed, no_access: still reset", result: { kind: "no_access" }, input: { dev: true, installed: true }, claimCalls: 0,
    expected: { user: null, status: "no_access", effect: "dev-login-reset", clearAutoSignIn: false } },
];

function run(c: Case) {
  const claim = vi.fn(() => c.claims ?? false);
  const decision = decideAuth({
    result: c.result,
    autoSignIn: false,
    start: false,
    pathname: "/",
    backedOutOfLogin: false,
    currentUser: null,
    dev: false,
    installed: false,
    ...c.input,
    claim,
  });
  return { decision, claim };
}

describe("decideAuth: the rows of TDD 10.2", () => {
  it.each(CASES)("$name", (c) => {
    const { decision, claim } = run(c);
    expect(decision).toEqual(c.expected);
    // A call to claimAutoSignIn records an attempt, so an extra or missing call is a defect.
    expect(claim).toHaveBeenCalledTimes(c.claimCalls);
  });
});

describe("decideAuth: invariants over every result kind and flag", () => {
  const results: SessionStart[] = [
    { kind: "live", user: me },
    { kind: "offline", user: saved },
    { kind: "offline", user: null },
    { kind: "signin_needed", user: saved },
    { kind: "signin_needed", user: null },
    { kind: "no_access" },
    { kind: "signed_out" },
    { kind: "logout_redirect" },
    { kind: "error", message: "fake" },
  ];
  const bools = [false, true];
  const users = [null, { id: "user-1" }, { id: "user-2" }];
  const pathnames = ["/", "/trips/t-1", "/invite/x"];
  const onInvitePage = (pathname: string) => pathname.startsWith("/invite/");

  const all: Array<{ label: string; input: Omit<AuthDecisionInput, "claim"> }> = [];
  for (const result of results)
    for (const autoSignIn of bools)
      for (const start of bools)
        for (const dev of bools)
          for (const installed of bools)
            for (const currentUser of users)
              for (const pathname of pathnames)
                for (const backedOutOfLogin of bools)
                all.push({
                  label: `${result.kind}${"user" in result && result.user ? "+user" : ""} auto=${autoSignIn} start=${start} dev=${dev} installed=${installed} cur=${currentUser?.id ?? "none"} path=${pathname} backedOut=${backedOutOfLogin}`,
                  input: { result, autoSignIn, start, pathname, backedOutOfLogin, dev, installed, currentUser },
                });

  it("claim is called only for signin_needed with autoSignIn outside dev, off the invite page, and at most once", () => {
    for (const { label, input } of all) {
      const claim = vi.fn(() => false);
      decideAuth({ ...input, claim });
      const mayClaim = input.result.kind === "signin_needed" && input.autoSignIn && !input.dev && !input.backedOutOfLogin && !onInvitePage(input.pathname);
      expect(claim.mock.calls.length, label).toBe(mayClaim ? 1 : 0);
    }
  });

  it("the sign-in effect needs signin_needed, autoSignIn, not dev, not the invite page and claim true", () => {
    for (const { label, input } of all) {
      for (const answer of bools) {
        const d = decideAuth({ ...input, claim: () => answer });
        const expected =
          input.result.kind === "signin_needed" && input.autoSignIn && !input.dev && !input.backedOutOfLogin && !onInvitePage(input.pathname) && answer;
        expect(d.effect === "sign-in", `${label} claim=${answer}`).toBe(expected);
        if (d.effect === "sign-in") expect(d).toEqual({ user: "keep", status: "keep", effect: "sign-in", clearAutoSignIn: false });
      }
    }
  });

  it("clearAutoSignIn is true only for live", () => {
    for (const { label, input } of all) {
      const d = decideAuth({ ...input, claim: () => true });
      expect(d.clearAutoSignIn, label).toBe(input.result.kind === "live");
    }
  });

  it("a probe or manual flight (autoSignIn false) never reaches sign-in", () => {
    for (const { label, input } of all.filter((x) => !x.input.autoSignIn)) {
      expect(decideAuth({ ...input, claim: () => true }).effect, label).not.toBe("sign-in");
    }
  });
});

describe("which reasons may sign in (criterion 23)", () => {
  const reasons: FetchReason[] = ["start", "foreground", "probe", "manual"];

  it.each([
    ["start", true],
    ["foreground", true],
    ["probe", false],
    ["manual", false],
  ] as const)("allowsAutoSignIn(%s) is %s", (reason, expected) => {
    expect(allowsAutoSignIn(reason)).toBe(expected);
  });

  it("isStartReason is true for start only", () => {
    expect(reasons.filter(isStartReason)).toEqual(["start"]);
  });
});

describe("which pages may sign in by themselves (TDD 10.4, invite page)", () => {
  // The main sign-in admits only existing users, so an invitee must never be sent there by the
  // automatic sign-in. Every other page keeps it.
  it.each([
    ["/invite/3f2b8c1e-0000-4000-8000-000000000000", false],
    ["/invite/x", false],
    ["/invite/", false],
    // The router matches `/invite/:token` case-insensitively.
    ["/Invite/x", false],
    ["/INVITE/x", false],
    ["/", true],
    ["/trips/3f2b8c1e-0000-4000-8000-000000000000", true],
    ["/account", true],
    ["/admin", true],
    ["/invites", true],
    ["/invite", true],
    ["/trips/invite/x", true],
  ] as const)("pageAllowsAutoSignIn(%s) is %s", (pathname, expected) => {
    expect(pageAllowsAutoSignIn(pathname)).toBe(expected);
  });

  // auth.tsx passes the flight's flag as `autoSignIn` and `location.pathname` as `pathname`;
  // decideAuth applies the page rule itself.
  function decideOn(pathname: string, reason: FetchReason) {
    const claim = vi.fn(() => true);
    const decision = decideAuth({
      result: { kind: "signin_needed", user: null },
      autoSignIn: allowsAutoSignIn(reason),
      start: isStartReason(reason),
      pathname,
      backedOutOfLogin: false,
      currentUser: null,
      dev: false,
      installed: false,
      claim,
    });
    return { decision, claim };
  }

  it.each(["start", "foreground"] as const)(
    "%s on the invite page: no sign-in, and no attempt is recorded",
    (reason) => {
      const { decision, claim } = decideOn("/invite/abc", reason);
      expect(decision.effect).toBe("none");
      expect(decision.status).toBe("ready");
      // claimAutoSignIn records an attempt: the invite page must not use up the 5 minute window.
      expect(claim).not.toHaveBeenCalled();
    },
  );

  it.each(["start", "foreground"] as const)("%s on any other page still signs in", (reason) => {
    const { decision, claim } = decideOn("/trips/abc", reason);
    expect(decision.effect).toBe("sign-in");
    expect(claim).toHaveBeenCalledTimes(1);
  });
});

describe("backing out of the login (F1)", () => {
  const base = {
    result: { kind: "signin_needed", user: null } as SessionStart,
    pathname: "/trips/abc",
    dev: false,
    installed: false,
  };
  const flights = [
    ["start", true],
    ["foreground", false],
  ] as const;

  it.each(flights)("%s flight, backed out: no sign-in, claim never called, ready", (_n, start) => {
    const claim = vi.fn(() => true);
    const d = decideAuth({ ...base, autoSignIn: true, start, backedOutOfLogin: true, currentUser: null, claim });
    expect(d.effect).toBe("none");
    expect(d.status).toBe("ready");
    expect(d.user).toBe(start ? null : "keep");
    expect(claim).toHaveBeenCalledTimes(0);
  });

  it.each(flights)("%s flight, not backed out: claim once and sign in", (_n, start) => {
    const claim = vi.fn(() => true);
    const d = decideAuth({ ...base, autoSignIn: true, start, backedOutOfLogin: false, currentUser: null, claim });
    expect(d.effect).toBe("sign-in");
    expect(claim).toHaveBeenCalledTimes(1);
  });

  it("backed out with a user on screen at foreground keeps the user", () => {
    const claim = vi.fn(() => true);
    const d = decideAuth({ ...base, autoSignIn: true, start: false, backedOutOfLogin: true, currentUser: { id: "user-1" }, claim });
    expect(d).toEqual({ user: "keep", status: "ready", effect: "none", clearAutoSignIn: false });
    expect(claim).not.toHaveBeenCalled();
  });
});
