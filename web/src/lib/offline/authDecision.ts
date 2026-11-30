// The mapping from a session result to what AuthProvider shows (TDD 10.2). Pure: no React, no
// globals, no storage. Types only are imported, so it runs in Node.

import type { MeResponse } from "../api";
import type { SessionStart } from "./session";
import type { Identity } from "./store";

export type AuthStatus = "loading" | "ready" | "no_access" | "signed_out" | "error";

/** Why `fetchMe` runs (TDD 10.4). Only `start` and `foreground` may go to the sign-in address. */
export type FetchReason = "start" | "foreground" | "probe" | "manual";

/** True for the reasons that may sign in by themselves: `start` and `foreground`. */
export function allowsAutoSignIn(reason: FetchReason): boolean {
  return reason === "start" || reason === "foreground";
}

/** True for `start`: a user already on screen is not kept by a flight that includes one. */
export function isStartReason(reason: FetchReason): boolean {
  return reason === "start";
}

/**
 * False on the invite page (`/invite/<token>`), whatever the reason. The sign-in address
 * (`/api/auth/login`) belongs to the main "Trips" Access application, whose External Evaluation
 * admits only people who are already users. An invitee is often not one yet, so Access would
 * never send them a code there and they could not reach the invite. The invite page signs in
 * through the "Invites & Linking" application instead (`inviteSignInPath`, TDD 10.4).
 */
export function pageAllowsAutoSignIn(pathname: string): boolean {
  // The router matches `/invite/:token` case-insensitively, so this does too.
  return !pathname.toLowerCase().startsWith("/invite/");
}

/** What the caller must do besides setting the user and the status. */
export type AuthEffect = "none" | "sign-in" | "logout-redirect" | "dev-login-reset";

export interface AuthDecisionInput {
  result: SessionStart;
  /**
   * The flight's flag: a call with reason `start` or `foreground` took part in it. A `probe` or a
   * `manual` call alone never raises it, so it can never reach the sign-in effect.
   */
  autoSignIn: boolean;
  /** The flight's flag: a `start` call took part in it. A user already on screen is not kept. */
  start: boolean;
  /**
   * The path of the page that would be left (`location.pathname` when deciding). The invite page
   * never signs in by itself (`pageAllowsAutoSignIn`).
   */
  pathname: string;
  /**
   * This window was sent to the login (the mark of `markLoginAttemptNow`) and has not signed in
   * since: the user may have backed out of it. While true the sign-in effect is never returned and
   * `claim` is not called, for every reason (`start`, `foreground`) and however long ago the attempt
   * was. A new window has no mark and keeps the 5 minute rule of `claimAutoSignIn` (FDD 5.7, 10 22
   * and 24).
   */
  backedOutOfLogin: boolean;
  /** The user on screen now, or null. */
  currentUser: { id: string } | null;
  dev: boolean;
  installed: boolean;
  /** Stands for `claimAutoSignIn`. Called only on the row that may navigate, and then once. */
  claim: () => boolean;
}

export interface AuthDecision {
  /** `"keep"` leaves the user on screen as it is. */
  user: MeResponse | Identity | null | "keep";
  /** `"keep"` leaves the status as it is. */
  status: AuthStatus | "keep";
  effect: AuthEffect;
  /** Call `clearAutoSignIn()`. */
  clearAutoSignIn: boolean;
}

export function decideAuth(input: AuthDecisionInput): AuthDecision {
  const { result, currentUser, dev, installed } = input;

  switch (result.kind) {
    case "live":
      return { user: result.user, status: "ready", effect: "none", clearAutoSignIn: true };

    case "signin_needed":
    case "offline": {
      // The only row that calls claim: a signin_needed answer, for a flight that includes a
      // start or foreground call, outside dev, on a page that may sign in by itself, in a window
      // that has not already been sent to the login.
      if (
        result.kind === "signin_needed" &&
        input.autoSignIn &&
        !input.backedOutOfLogin &&
        pageAllowsAutoSignIn(input.pathname) &&
        !dev &&
        input.claim()
      ) {
        // The page is about to go to the login: user and status stay as they are.
        return { user: "keep", status: "keep", effect: "sign-in", clearAutoSignIn: false };
      }
      let user: AuthDecision["user"];
      if (result.user) {
        // The same user as the one on screen keeps the richer live object.
        user = currentUser && currentUser.id === result.user.id ? "keep" : result.user;
      } else {
        // A user already on screen is kept, except at a start.
        user = input.start ? null : "keep";
      }
      const nextIsNull = user === null || (user === "keep" && currentUser === null);
      const effect: AuthEffect =
        result.kind === "offline" && dev && !installed && nextIsNull ? "dev-login-reset" : "none";
      return { user, status: "ready", effect, clearAutoSignIn: false };
    }

    case "no_access":
      return { user: null, status: "no_access", effect: dev ? "dev-login-reset" : "none", clearAutoSignIn: false };

    case "signed_out":
      return { user: null, status: "signed_out", effect: "none", clearAutoSignIn: false };

    case "error":
      return { user: null, status: "error", effect: dev ? "dev-login-reset" : "none", clearAutoSignIn: false };

    case "logout_redirect":
      // Nothing of the signed-out user stays on a page that the cache may restore.
      return { user: null, status: "loading", effect: "logout-redirect", clearAutoSignIn: false };
  }
}
