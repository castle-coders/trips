import { useState, useEffect } from "react";
import { useParams } from "react-router-dom";
import { invitesApi, type InviteInfo } from "../lib/api";
import { inviteFailure, inviteSignInPath } from "../lib/invite";
import { NeedsConnection } from "../components/ConnectionScreens";

/**
 * No session for the "Invites & Linking" Access application: a signed-out visitor where
 * `/invite/*` is public, or a session that ended while the page was open. Sign in there, never
 * through `signIn()`: that login admits only existing users, and an invitee is often not one yet
 * (TDD 10.4). `replace`, so Back does not return to a page that would leave again.
 */
function goToInviteSignIn(token: string): void {
  window.location.replace(inviteSignInPath(token));
}

export function AcceptInvite() {
  const { token } = useParams<{ token: string }>();

  const [info, setInfo] = useState<InviteInfo | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [accepting, setAccepting] = useState(false);
  const [attempt, setAttempt] = useState(0);
  // The read failed on the connection: keep the Retry screen until a read succeeds or gets a real answer.
  const [needsConnection, setNeedsConnection] = useState(false);
  // The page is on its way to the invite sign-in: keep "Loading..." until it leaves.
  const [signingIn, setSigningIn] = useState(false);

  useEffect(() => {
    if (!token) return;
    invitesApi
      .getInfo(token)
      .then((data) => {
        setInfo(data);
        setNeedsConnection(false);
      })
      .catch((err) => {
        const failure = inviteFailure(err);
        if (failure === "sign-in") {
          setSigningIn(true);
          goToInviteSignIn(token);
          return;
        }
        setNeedsConnection(failure === "needs-connection");
        setError(failure === "needs-connection" ? "" : err.message);
      })
      .finally(() => setLoading(false));
  }, [token, attempt]);

  const handleAccept = async () => {
    if (!token) return;
    setError("");
    setAccepting(true);
    try {
      await invitesApi.accept(token);
      window.location.href = "/";
    } catch (err) {
      if (inviteFailure(err) === "sign-in") {
        setSigningIn(true);
        goToInviteSignIn(token);
        return;
      }
      setError(err instanceof Error ? err.message : "Something went wrong.");
      setAccepting(false);
    }
  };

  if (loading || signingIn) {
    return <p className="py-20 text-center text-gray-400">Loading...</p>;
  }

  // Invite details cannot be read without a connection. A form already on screen stays.
  // `retryOnly`: never the "Sign in" variant, whose button goes to the main login (TDD 10.4).
  // A retried read that gets an Access redirect goes to the invite sign-in instead.
  if (!info && needsConnection) {
    return (
      <NeedsConnection
        retryOnly
        onRetry={async () => {
          setError("");
          setLoading(true);
          setAttempt((n) => n + 1);
        }}
      />
    );
  }

  if (!info) {
    return (
      <div className="flex min-h-screen items-center justify-center px-4">
        <div className="w-full max-w-sm text-center">
          <h1 className="mb-2 text-2xl font-bold text-gray-900">Invalid Invite</h1>
          <p className="mb-6 text-sm text-gray-500">
            {error || "This invite link is invalid or has expired."}
          </p>
          <a href="/" className="text-sm font-medium text-accent hover:text-accent-hover">
            Go to trips
          </a>
        </div>
      </div>
    );
  }

  return (
    <div className="flex min-h-screen items-center justify-center px-4">
      <div className="w-full max-w-sm text-center">
        <h1 className="mb-2 text-2xl font-bold text-gray-900">You're invited!</h1>
        <p className="mb-1 text-sm text-gray-500">
          <span className="font-medium text-gray-700">{info.inviterName}</span> invited you to join
        </p>
        <p className="mb-2 text-lg font-semibold text-gray-900">{info.tripName}</p>
        <p className="mb-8 text-xs text-gray-400">as {info.role}</p>

        {error && <p className="mb-4 text-sm text-red-600">{error}</p>}

        <button
          onClick={handleAccept}
          disabled={accepting}
          className="w-full rounded-lg bg-accent py-2.5 text-sm font-medium text-white hover:bg-accent-hover disabled:opacity-50"
        >
          {accepting ? "Joining..." : "Join Trip"}
        </button>
      </div>
    </div>
  );
}
