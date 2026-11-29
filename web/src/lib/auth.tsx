import { createContext, useContext, useState, useEffect, useCallback } from "react";
import type { ReactNode } from "react";
import { ApiError, DEV_EMAIL_KEY, LINK_TOKEN_KEY, LINK_TOKEN_EXPIRES_KEY, account, type LinkPreview } from "./api";
import { signIn } from "./signIn";

const CF_LOGOUT_URL = "/cdn-cgi/access/logout";

/** localStorage key (not sessionStorage: iOS may not keep one browsing context across the login): time in ms of the last automatic sign-in attempt. */
const AUTO_SIGNIN_AT_KEY = "auto_signin_at";
const AUTO_SIGNIN_GAP_MS = 5 * 60_000;

/**
 * True when an automatic sign-in may start now, and records the attempt.
 * One attempt in 5 minutes, so a login that is closed or fails does not loop.
 * If the attempt cannot be read or recorded there is no guard against a loop, so the answer is false.
 */
function claimAutoSignIn(now: number): boolean {
  try {
    const last = Number(localStorage.getItem(AUTO_SIGNIN_AT_KEY));
    // `last <= now`: a stamp from the future (the clock moved back) does not block.
    if (Number.isFinite(last) && last > 0 && last <= now && now - last < AUTO_SIGNIN_GAP_MS) return false;
    localStorage.setItem(AUTO_SIGNIN_AT_KEY, String(now));
    return true;
  } catch {
    return false;
  }
}

/** A successful sign-in ends the wait, so the next lost session gets its automatic attempt. */
function clearAutoSignIn(): void {
  try {
    localStorage.removeItem(AUTO_SIGNIN_AT_KEY);
  } catch {
    // nothing to clear
  }
}

export interface AuthUser {
  id: string;
  name: string;
  email: string;
  role: string;
  avatarUrl?: string | null;
}

interface AuthContextValue {
  user: AuthUser | null;
  loading: boolean;
  /** Pending link token detected — Account page should show confirmation UI */
  pendingLink: { token: string; preview: LinkPreview } | null;
  confirmLink: () => Promise<void>;
  cancelLink: () => void;
  linkResult: "merged" | "same" | null;
  clearLinkResult: () => void;
  devLoginPending: boolean;
  devLoginError: string;
  devLogin: (email: string) => void;
  logout: () => void;
  refreshUser: () => Promise<void>;
}

const AuthContext = createContext<AuthContextValue>(null!);

export function AuthProvider({ children }: { children: ReactNode }) {
  const [user, setUser] = useState<AuthUser | null>(null);
  const [loading, setLoading] = useState(true);
  const [pendingLink, setPendingLink] = useState<{ token: string; preview: LinkPreview } | null>(null);
  const [linkResult, setLinkResult] = useState<"merged" | "same" | null>(null);

  // In dev, show the login form if no email is stored yet
  const [devLoginPending, setDevLoginPending] = useState(
    () => import.meta.env.DEV && !localStorage.getItem(DEV_EMAIL_KEY)
  );
  const [devLoginError, setDevLoginError] = useState("");

  const clearLinkResult = useCallback(() => setLinkResult(null), []);

  // `atStart` is true only for the mount effect: the one call that may go to the Access login.
  const loadMe = useCallback(async (atStart: boolean) => {
    if (import.meta.env.DEV && !localStorage.getItem(DEV_EMAIL_KEY)) {
      setLoading(false);
      return;
    }
    try {
      const me = await account.getMe();
      clearAutoSignIn();
      setUser(me);

      // Check for pending account link token
      const linkToken = localStorage.getItem(LINK_TOKEN_KEY);
      const linkExpires = localStorage.getItem(LINK_TOKEN_EXPIRES_KEY);
      if (linkToken) {
        // Check if expired
        if (linkExpires && new Date(linkExpires) < new Date()) {
          localStorage.removeItem(LINK_TOKEN_KEY);
          localStorage.removeItem(LINK_TOKEN_EXPIRES_KEY);
          return;
        }

        // Fetch preview instead of auto-merging
        try {
          const preview = await account.previewLinkToken(linkToken);
          if (preview.isSelf) {
            // Same user logged back in — clear token, no merge needed
            localStorage.removeItem(LINK_TOKEN_KEY);
            localStorage.removeItem(LINK_TOKEN_EXPIRES_KEY);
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
          localStorage.removeItem(LINK_TOKEN_KEY);
          localStorage.removeItem(LINK_TOKEN_EXPIRES_KEY);
        }
      }
    } catch (err) {
      setUser(null);
      if (import.meta.env.DEV) {
        localStorage.removeItem(DEV_EMAIL_KEY);
        setDevLoginError("Sign-in failed — is the API running with DEV_MODE=true?");
        setDevLoginPending(true);
      } else if (
        atStart &&
        err instanceof ApiError &&
        err.kind === "access_redirect" &&
        claimAutoSignIn(Date.now())
      ) {
        // No Access session: the app's files loaded without one. A 401 is kind "http" and never comes here.
        signIn();
      }
    } finally {
      setLoading(false);
    }
  }, []);

  const fetchMe = useCallback(() => loadMe(false), [loadMe]);

  const confirmLink = useCallback(async () => {
    if (!pendingLink) return;
    try {
      const merged = await account.consumeLinkToken(pendingLink.token);
      setUser(merged);
      setLinkResult("merged");
    } catch {
      // Token may have expired between preview and confirm
    } finally {
      localStorage.removeItem(LINK_TOKEN_KEY);
      localStorage.removeItem(LINK_TOKEN_EXPIRES_KEY);
      setPendingLink(null);
    }
  }, [pendingLink]);

  const cancelLink = useCallback(() => {
    localStorage.removeItem(LINK_TOKEN_KEY);
    localStorage.removeItem(LINK_TOKEN_EXPIRES_KEY);
    setPendingLink(null);
  }, []);

  useEffect(() => {
    loadMe(true);
  }, [loadMe]);

  const devLogin = useCallback((email: string) => {
    if (!import.meta.env.DEV) return;
    localStorage.setItem(DEV_EMAIL_KEY, email);
    setDevLoginError("");
    setDevLoginPending(false);
    fetchMe();
  }, [fetchMe]);

  const logout = () => {
    if (import.meta.env.DEV) {
      localStorage.removeItem(DEV_EMAIL_KEY);
      setUser(null);
      setDevLoginPending(true);
      return;
    }
    // `returnTo` brings the browser back to the app. Without it Access shows its own login page,
    // and a login there has no page to return to, so it ends on the Access application's domain
    // as written ("/api/*"). Back in the app, the start finds no session and goes to the login
    // through signIn(), which does carry a return address.
    const returnTo = encodeURIComponent(`${window.location.origin}/`);
    window.location.href = `${CF_LOGOUT_URL}?returnTo=${returnTo}`;
  };

  return (
    <AuthContext.Provider value={{
      user, loading, pendingLink, confirmLink, cancelLink,
      linkResult, clearLinkResult,
      devLoginPending, devLoginError, devLogin, logout, refreshUser: fetchMe,
    }}>
      {children}
    </AuthContext.Provider>
  );
}

export function useAuth() {
  return useContext(AuthContext);
}
