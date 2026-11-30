import { useEffect, useRef, useState } from "react";
import { Link } from "react-router-dom";
import { useAuth } from "../lib/auth";
import { getConnectionState, useConnection } from "../lib/offline/connection";

/** Runs `fn` once at a time and reports whether it is running, so a button cannot be double-submitted. */
function useBusy(fn: () => Promise<void>): [boolean, () => Promise<void>] {
  const [busy, setBusy] = useState(false);
  const run = async () => {
    if (busy) return;
    setBusy(true);
    try {
      await fn();
    } finally {
      setBusy(false);
    }
  };
  return [busy, run];
}

const primaryButton =
  "w-full rounded-lg bg-accent py-2.5 text-sm font-medium text-white hover:bg-accent-hover disabled:opacity-50";
const secondaryButton =
  "w-full rounded-lg border border-gray-300 py-2.5 text-sm font-medium text-gray-700 hover:bg-gray-50 disabled:opacity-50";

function Screen({
  title,
  text,
  children,
}: {
  title: string;
  text: string;
  children?: React.ReactNode;
}) {
  return (
    <div className="flex min-h-screen items-center justify-center px-4">
      <div className="w-full max-w-sm text-center">
        <h1 className="mb-2 text-2xl font-bold text-gray-900">{title}</h1>
        <p className="mb-6 text-sm text-gray-500">{text}</p>
        <div className="flex flex-col gap-2">{children}</div>
      </div>
    </div>
  );
}

function RetryButton({ secondary }: { secondary?: boolean }) {
  const { refreshUser } = useAuth();
  const [retrying, retry] = useBusy(() => refreshUser());
  return (
    <button onClick={retry} disabled={retrying} className={secondary ? secondaryButton : primaryButton}>
      {retrying ? "Retrying..." : "Retry"}
    </button>
  );
}

function SignInButton({ secondary }: { secondary?: boolean }) {
  const { signIn } = useAuth();
  const [checking, start] = useBusy(() => signIn());
  return (
    <button onClick={start} disabled={checking} className={secondary ? secondaryButton : primaryButton}>
      {checking ? "Checking..." : "Sign in"}
    </button>
  );
}

export function OfflineScreen() {
  return (
    <Screen title="You're offline" text="A connection is needed to open Trips.">
      <RetryButton />
    </Screen>
  );
}

/** The session ended. The context's `signIn()` checks it first, so an installed window never navigates offline. */
export function SignInScreen() {
  return (
    <Screen title="Signed out" text="Sign in to open your trips.">
      <SignInButton />
    </Screen>
  );
}

/** After an explicit sign-out the app does not go to the login by itself: the user decides. */
export function SignedOutScreen() {
  const { signIn, user } = useAuth();
  const userRef = useRef(user);
  useEffect(() => {
    userRef.current = user;
  }, [user]);
  const [failed, setFailed] = useState(false);
  const [checking, start] = useBusy(async () => {
    setFailed(false);
    await signIn();
    // signIn() does nothing visible offline or inside the logout retry window: say so.
    // When sign-in is needed it has started the navigation to the login: say nothing then.
    if (!userRef.current && getConnectionState() !== "signin_needed") setFailed(true);
  });
  return (
    <Screen title="Signed out" text="You have signed out of Trips.">
      <button onClick={start} disabled={checking} className={primaryButton}>
        {checking ? "Checking..." : "Sign in"}
      </button>
      <RetryButton secondary />
      {failed && (
        <p role="status" className="text-sm text-gray-500">
          Could not sign in yet. Check your connection and try again.
        </p>
      )}
    </Screen>
  );
}

export function NoAccessScreen() {
  const { logout, signingOut } = useAuth();
  return (
    <Screen title="No access" text="This account does not have access to Trips.">
      <button onClick={() => void logout()} disabled={signingOut} className={primaryButton}>
        {signingOut ? "Signing out..." : "Sign out"}
      </button>
    </Screen>
  );
}

/** A failed start that got an answer from the server but not a usable one. */
export function FailureScreen() {
  return (
    <Screen title="Something went wrong" text="Trips could not be opened. Try again.">
      <RetryButton />
    </Screen>
  );
}

/** For the pages that cannot be shown without a connection: Admin and invite. */
export function NeedsConnection({
  onRetry,
  retryOnly = false,
}: {
  onRetry?: () => Promise<void> | void;
  /**
   * Always the offline variant with Retry, never "Sign in". For the invite page: its sign-in is
   * not the app's own (`/api/auth/login` admits only existing users), see PWA_TDD 10.4.
   */
  retryOnly?: boolean;
}) {
  const conn = useConnection();
  const { signIn } = useAuth();
  const [retrying, retry] = useBusy(async () => {
    await onRetry?.();
  });
  const [checking, start] = useBusy(() => signIn());
  const signinNeeded = conn === "signin_needed" && !retryOnly;
  return (
    <Screen
      title={signinNeeded ? "Signed out" : "You're offline"}
      text={signinNeeded ? "Sign in to open this page." : "A connection is needed to open this page."}
    >
      {signinNeeded ? (
        <button onClick={start} disabled={checking} className={primaryButton}>
          {checking ? "Checking..." : "Sign in"}
        </button>
      ) : (
        onRetry && (
          <button onClick={retry} disabled={retrying} className={primaryButton}>
            {retrying ? "Retrying..." : "Retry"}
          </button>
        )
      )}
      <Link to="/" className="text-sm font-medium text-accent hover:text-accent-hover">
        Go to trips
      </Link>
    </Screen>
  );
}
