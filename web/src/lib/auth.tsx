import { createContext, useContext, useState, useEffect, useCallback, useRef } from "react";
import type { ReactNode } from "react";
import { DEV_EMAIL_KEY, LINK_TOKEN_KEY, LINK_TOKEN_EXPIRES_KEY, account, type LinkPreview } from "./api";
import { deviceIdle, endDevice } from "./deviceSession";
import { offline } from "./offline";
import { allowsAutoSignIn, decideAuth, isStartReason, type AuthStatus, type FetchReason } from "./offline/authDecision";
import { getConnectionState } from "./offline/connection";
import { INSTALLED } from "./offline/env";
import { backedOutOfLogin, claimAutoSignIn, clearAutoSignIn, endSession, markLoginAttemptNow, startSession, type SessionStart } from "./offline/session";
import { sessionDeps } from "./offline/sessionDeps";
import { signIn as goToSignIn } from "./signIn";

const CF_LOGOUT_URL = "/cdn-cgi/access/logout";

/**
 * The Access logout, with `returnTo` so the browser comes back to the app. Without it Access shows
 * its own login page, and a login there has no page to return to, so it ends on the Access
 * application's domain as written ("/api/*"). Back in the app, the start finds no session and goes
 * to the login through signIn(), which does carry a return address.
 */
function logoutUrl(): string {
  return `${CF_LOGOUT_URL}?returnTo=${encodeURIComponent(`${window.location.origin}/`)}`;
}

/**
 * Development only, for the sign-out and a failed dev login: lets a running enrollment or exchange
 * finish, then ends the device and ignores the answer and a rejection (TDD 10.4, L12).
 */
async function endDeviceIgnoringResult(): Promise<void> {
  try {
    await deviceIdle();
    await endDevice();
  } catch {
    // Nothing answered: device_end_pending records it, and the next start retries.
  }
}

function clearLinkToken(): void {
  localStorage.removeItem(LINK_TOKEN_KEY);
  localStorage.removeItem(LINK_TOKEN_EXPIRES_KEY);
}

export interface AuthUser {
  id: string;
  name: string;
  email: string;
  role: string;
  avatarUrl?: string | null;
}

export type { AuthStatus };

export type { FetchReason };

interface AuthContextValue {
  user: AuthUser | null;
  /** `status === "loading"`. Kept for the pages that read it. */
  loading: boolean;
  status: AuthStatus;
  /** Pending link token detected — Account page should show confirmation UI */
  pendingLink: { token: string; preview: LinkPreview } | null;
  confirmLink: () => Promise<void>;
  cancelLink: () => void;
  linkResult: "merged" | "same" | null;
  clearLinkResult: () => void;
  devLoginPending: boolean;
  devLoginError: string;
  devLogin: (email: string) => void;
  logout: () => Promise<void>;
  /**
   * The account-link flow ends this session: sets the sign-out gate, wipes the saved trips and ends
   * the device session (a rejection, when nothing answered, is thrown like a failed wipe). It
   * does not set the pending sign-out flag and does not call `endSession`: the user signs straight
   * back in through the link page. The gate stays set, the page is about to navigate.
   */
  endForLink: () => Promise<void>;
  /** True from the tap on Sign out until the navigation or the `signed_out` state. */
  signingOut: boolean;
  /** Single-flight `GET /auth/me` through `startSession`. No argument means `"manual"`. */
  refreshUser: (reason?: FetchReason) => Promise<void>;
  /** Checks the session once more and goes to the sign-in address only if it is still needed. */
  signIn: () => Promise<void>;
  /**
   * For a step-up call refused because it needs the Access entrance (`isStepUpNeeded`): marks the
   * window's login attempt, then goes to the sign-in address with `next` set to the current page.
   * It asks nothing first: the device session is fine, only this action needs a fresh sign-in.
   */
  stepUpSignIn: () => void;
}

const AuthContext = createContext<AuthContextValue>(null!);

/** One running `fetchMe`. The flags can be raised by a call that joins it before it decides. */
interface Flight {
  promise: Promise<void>;
  /** A joined call had a reason that allows the automatic sign-in. */
  autoSignIn: boolean;
  /** A joined call was a `start`: a user already on screen is not kept. */
  start: boolean;
  /** One follow-up for the `manual` calls that joined: they wait, then ask again. */
  followUp?: Promise<void>;
}

/** Time to wait for a logout navigation before the page takes itself back. */
const LOGOUT_NAV_TIMEOUT_MS = 10_000;

export function AuthProvider({ children }: { children: ReactNode }) {
  const [user, setUser] = useState<AuthUser | null>(null);
  const [status, setStatus] = useState<AuthStatus>("loading");
  const [pendingLink, setPendingLink] = useState<{ token: string; preview: LinkPreview } | null>(null);
  const [linkResult, setLinkResult] = useState<"merged" | "same" | null>(null);
  const userRef = useRef<AuthUser | null>(null);
  const flightRef = useRef<Flight | null>(null);
  /** The latest `fetchMe`, for the logout timer, which is defined before it. */
  const fetchMeRef = useRef<(reason?: FetchReason) => Promise<void>>(() => Promise.resolve());
  const statusRef = useRef<AuthStatus>("loading");
  const [signingOut, setSigningOut] = useState(false);
  /** Set by `logout` before anything else. While set, `fetchMe` starts nothing. */
  const endingRef = useRef(false);
  /** Set when the page is sent to the logout. A restore from the cache finds it. */
  const redirectingRef = useRef(false);
  /** Armed after a logout navigation is assigned. Fires only if the page is still here. */
  const logoutTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  // In dev, show the login form if no email is stored yet
  const [devLoginPending, setDevLoginPending] = useState(
    () => import.meta.env.DEV && !localStorage.getItem(DEV_EMAIL_KEY)
  );
  const [devLoginError, setDevLoginError] = useState("");

  const clearLinkResult = useCallback(() => setLinkResult(null), []);

  const commitStatus = useCallback((next: AuthStatus) => {
    statusRef.current = next;
    setStatus(next);
  }, []);

  const commitUser = useCallback((next: AuthUser | null) => {
    userRef.current = next;
    setUser(next);
  }, []);

  /** Dev only: a failed start clears the dev email and shows the dev login again. */
  const devLoginFailed = useCallback(() => {
    if (!import.meta.env.DEV) return;
    localStorage.removeItem(DEV_EMAIL_KEY);
    setDevLoginError("Sign-in failed — is the API running with DEV_MODE=true?");
    setDevLoginPending(true);
    // The old email's device must not answer for the next one (L12).
    void endDeviceIgnoringResult();
  }, []);

  /** The existing link-token handling, unchanged. Runs after a `live` result. */
  const checkLinkToken = useCallback(async () => {
    const linkToken = localStorage.getItem(LINK_TOKEN_KEY);
    const linkExpires = localStorage.getItem(LINK_TOKEN_EXPIRES_KEY);
    if (!linkToken) return;
    // Check if expired
    if (linkExpires && new Date(linkExpires) < new Date()) {
      clearLinkToken();
      return;
    }

    // Fetch preview instead of auto-merging
    try {
      const preview = await account.previewLinkToken(linkToken);
      if (preview.isSelf) {
        // Same user logged back in — clear token, no merge needed
        clearLinkToken();
        setLinkResult("same");
      } else {
        // Different user — show confirmation UI
        setPendingLink({ token: linkToken, preview });
        // Redirect to /account if not already there so the user sees the confirmation banner
        if (window.location.pathname !== "/account") {
          window.location.href = "/account";
        }
      }
    } catch {
      // Token invalid/expired — clean up silently
      clearLinkToken();
    }
  }, []);

  /**
   * Gives up on a logout navigation that never happened: what `pageshow` does after a backed-out
   * logout. Cleared on `pagehide` and unmount, so it cannot fire on a page that did leave.
   */
  const armLogoutTimer = useCallback(() => {
    if (logoutTimerRef.current) clearTimeout(logoutTimerRef.current);
    logoutTimerRef.current = setTimeout(() => {
      logoutTimerRef.current = null;
      redirectingRef.current = false;
      endingRef.current = false;
      setSigningOut(false);
      void fetchMeRef.current(statusRef.current === "loading" ? "start" : "probe");
    }, LOGOUT_NAV_TIMEOUT_MS);
  }, []);

  /** Runs one session check and maps the result (TDD 10.2). Never rejects. */
  const run = useCallback(async (flight: Flight): Promise<void> => {
    try {
      if (import.meta.env.DEV && !localStorage.getItem(DEV_EMAIL_KEY)) {
        commitStatus("ready");
        return;
      }

      let result: SessionStart;
      try {
        result = await startSession(sessionDeps());
      } catch {
        // startSession does not throw by design. If it does, do not leave the app on "loading".
        result = { kind: "error", message: "Something went wrong" };
      }

      // Read here, after the await and with no await before the decision: a call that joined this
      // flight while it was running has already raised the flags.
      const decision = decideAuth({
        result,
        autoSignIn: flight.autoSignIn,
        start: flight.start,
        // Read at decision time, so it is the page that would be left.
        pathname: window.location.pathname,
        // This window went to the login before and has not signed in since: honour the back-out.
        backedOutOfLogin: backedOutOfLogin(),
        currentUser: userRef.current,
        dev: import.meta.env.DEV,
        installed: INSTALLED,
        claim: () => claimAutoSignIn(new Date()),
      });

      if (decision.clearAutoSignIn) clearAutoSignIn();
      if (decision.user !== "keep") commitUser(decision.user);

      switch (decision.effect) {
        case "sign-in":
          // Immediately before the navigation. Whatever brings this window back (the cache, a
          // reload, a new navigation) finds the mark and makes no second attempt.
          markLoginAttemptNow();
          goToSignIn();
          return;
        case "logout-redirect":
          commitStatus("loading");
          endingRef.current = true;
          redirectingRef.current = true;
          window.location.href = logoutUrl();
          armLogoutTimer();
          return;
        case "dev-login-reset":
          devLoginFailed();
          break;
        case "none":
          break;
      }

      if (result.kind === "live") {
        try {
          await checkLinkToken();
        } finally {
          commitStatus("ready");
        }
        return;
      }
      if (decision.status !== "keep") commitStatus(decision.status);
    } finally {
      // Synchronous with the decision above, so a call that arrives later starts its own run.
      if (flightRef.current === flight) flightRef.current = null;
    }
  }, [commitUser, commitStatus, checkLinkToken, devLoginFailed, armLogoutTimer]);

  const startFlight = useCallback((reason: FetchReason): Promise<void> => {
    const flight: Flight = {
      promise: Promise.resolve(),
      autoSignIn: allowsAutoSignIn(reason),
      start: isStartReason(reason),
    };
    flightRef.current = flight;
    flight.promise = run(flight);
    return flight.promise;
  }, [run]);

  const fetchMe = useCallback((reason: FetchReason = "manual"): Promise<void> => {
    // Signing out: nothing may ask the server and write the user or the owner back.
    if (endingRef.current) return Promise.resolve();
    const running = flightRef.current;
    if (running) {
      // Single-flight. A call that may sign in must not lose that to a probe that got there first.
      if (allowsAutoSignIn(reason)) running.autoSignIn = true;
      if (isStartReason(reason)) running.start = true;
      if (reason !== "manual") return running.promise;
      // A manual call is made because something changed (a saved name, a merge). The running
      // answer may predate it: wait, then ask again. Callers that joined share the one follow-up.
      running.followUp ??= running.promise.then(() => {
        if (endingRef.current) return;
        // A flight that began while this one ended is newer than the change: join it.
        return flightRef.current ? flightRef.current.promise : startFlight("manual");
      });
      return running.followUp;
    }
    return startFlight(reason);
  }, [startFlight]);

  useEffect(() => {
    fetchMeRef.current = fetchMe;
  }, [fetchMe]);

  const signIn = useCallback(async () => {
    if (endingRef.current) return;
    await fetchMe("manual");
    if (endingRef.current) return;
    if (getConnectionState() === "signin_needed") {
      // The user chose to go. It clears nothing, but a back-out of this login is honoured too.
      markLoginAttemptNow();
      goToSignIn();
    }
  }, [fetchMe]);

  const stepUpSignIn = useCallback(() => {
    // H4: the sign-in address is not served offline. Do not mark an attempt or navigate.
    if (typeof navigator !== "undefined" && navigator.onLine === false) return;
    // Every navigation to a login sets the window's mark, or a back-out of this one would be
    // followed by an automatic trip (specs/PWA_TDD.md 10.4).
    markLoginAttemptNow();
    goToSignIn();
  }, []);

  const confirmLink = useCallback(async () => {
    if (!pendingLink) return;
    try {
      const merged = await account.consumeLinkToken(pendingLink.token);
      // The token is spent. Remove it before the check below, which would otherwise preview it again.
      clearLinkToken();
      setPendingLink(null);
      commitUser(merged);
      setLinkResult("merged");
      // A check that began before the merge answers for the old id. Let it finish, then ask again.
      await flightRef.current?.promise;
      // The owner check runs for the new id.
      await fetchMe();
    } catch {
      // Token may have expired between preview and confirm
    } finally {
      clearLinkToken();
      setPendingLink(null);
    }
  }, [pendingLink, fetchMe, commitUser]);

  const cancelLink = useCallback(() => {
    clearLinkToken();
    setPendingLink(null);
  }, []);

  useEffect(() => {
    void fetchMe("start");
  }, [fetchMe]);

  // Back from the login, or back from the logout: the page may be restored from the back/forward
  // cache in the state it was left in.
  useEffect(() => {
    const clearLogoutTimer = () => {
      if (logoutTimerRef.current) clearTimeout(logoutTimerRef.current);
      logoutTimerRef.current = null;
    };
    const onPageShow = (event: PageTransitionEvent) => {
      if (!event.persisted) return;
      if (redirectingRef.current) {
        // The page was sent to the logout and the user came back to it. No code runs while a page
        // is in the cache, so nothing is running now: the sign-out is over as far as this page is
        // concerned. Without this reset endingRef would keep fetchMe silent for good. `logout`
        // had set the user to null and the status to loading, so this is a start.
        redirectingRef.current = false;
        endingRef.current = false;
        setSigningOut(false);
      }
      void fetchMe(statusRef.current === "loading" ? "start" : "probe");
    };
    // The page is leaving: the timer must not fire on it if it is restored (pageshow handles that).
    const onPageHide = () => clearLogoutTimer();
    window.addEventListener("pageshow", onPageShow);
    window.addEventListener("pagehide", onPageHide);
    return () => {
      window.removeEventListener("pageshow", onPageShow);
      window.removeEventListener("pagehide", onPageHide);
      clearLogoutTimer();
    };
  }, [fetchMe]);

  const devLogin = useCallback((email: string) => {
    if (!import.meta.env.DEV) return;
    localStorage.setItem(DEV_EMAIL_KEY, email);
    setDevLoginError("");
    setDevLoginPending(false);
    void fetchMe();
  }, [fetchMe]);

  const logout = useCallback(async () => {
    // A second tap while one is running does nothing.
    if (endingRef.current) return;
    endingRef.current = true;
    setSigningOut(true);

    // The sign-out starts now, before any wait: the flag, the epoch and the wipe must not depend on
    // a running check, which on a stalled network can take seconds. The session layer already turns
    // a check in flight into signed_out, so the wait below is only for the order on screen.
    if (import.meta.env.DEV) {
      const wiped = offline.wipe().catch(() => undefined);
      await flightRef.current?.promise.catch(() => undefined);
      await wiped;
      await endDeviceIgnoringResult();
      localStorage.removeItem(DEV_EMAIL_KEY);
      commitUser(null);
      setDevLoginPending(true);
      endingRef.current = false;
      setSigningOut(false);
      return;
    }

    // An async wrapper runs endSession up to its first await now and turns a throw into a rejection.
    const ending = (async () => endSession(sessionDeps()))();
    ending.catch(() => undefined);
    await flightRef.current?.promise.catch(() => undefined);

    let result: Awaited<ReturnType<typeof endSession>>;
    try {
      result = await ending;
    } catch {
      // endSession does not throw by design. If it does, let the user try again.
      endingRef.current = false;
      setSigningOut(false);
      return;
    }
    if (result === "logout_redirect") {
      // Before the navigation, so a page restored from the cache does not show this user's page.
      // endingRef and signingOut stay set: the page is leaving.
      commitUser(null);
      commitStatus("loading");
      redirectingRef.current = true;
      window.location.href = logoutUrl();
      armLogoutTimer();
      return;
    }
    commitUser(null);
    commitStatus("signed_out");
    endingRef.current = false;
    setSigningOut(false);
  }, [commitUser, commitStatus, armLogoutTimer]);

  const endForLink = useCallback(async () => {
    // The gate stays set on success: the page navigates next, and a full navigation resets it.
    endingRef.current = true;
    setSigningOut(true);
    try {
      // A check already in flight must not write the owner back after the wipe.
      await flightRef.current?.promise.catch(() => undefined);
      await offline.wipe();
      // The device cookie still belongs to this user: end it before the link login. Nothing
      // answered: throw like a failed wipe. An answer that ended nothing goes on, with
      // device_end_pending set (N1).
      await deviceIdle();
      await endDevice();
    } catch (err) {
      endingRef.current = false;
      setSigningOut(false);
      throw err;
    }
    // As for a logout: a page restored from the back/forward cache, or a navigation that never
    // happens, releases the gate through the pageshow branch or the timer.
    redirectingRef.current = true;
    // Marked as for any other trip to a login: a back-out then reloads without an automatic trip.
    markLoginAttemptNow();
    armLogoutTimer();
  }, [armLogoutTimer]);

  return (
    <AuthContext.Provider value={{
      user, loading: status === "loading", status, pendingLink, confirmLink, cancelLink,
      linkResult, clearLinkResult,
      devLoginPending, devLoginError, devLogin, logout, endForLink, signingOut, refreshUser: fetchMe, signIn, stepUpSignIn,
    }}>
      {children}
    </AuthContext.Provider>
  );
}

export function useAuth() {
  return useContext(AuthContext);
}
