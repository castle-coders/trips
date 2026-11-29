import { useState } from "react";
import { useAuth } from "../lib/auth";
import { getConnectionState } from "../lib/offline/connection";
import { signIn } from "../lib/signIn";

function Screen({
  title,
  text,
  action,
  busy,
  onAction,
}: {
  title: string;
  text: string;
  action: string;
  busy?: boolean;
  onAction: () => void;
}) {
  return (
    <div className="flex min-h-screen items-center justify-center px-4">
      <div className="w-full max-w-sm text-center">
        <h1 className="mb-2 text-2xl font-bold text-gray-900">{title}</h1>
        <p className="mb-6 text-sm text-gray-500">{text}</p>
        <button
          onClick={onAction}
          disabled={busy}
          className="w-full rounded-lg bg-accent py-2.5 text-sm font-medium text-white hover:bg-accent-hover disabled:opacity-50"
        >
          {action}
        </button>
      </div>
    </div>
  );
}

export function OfflineScreen() {
  const { refreshUser } = useAuth();
  const [retrying, setRetrying] = useState(false);

  const retry = async () => {
    if (retrying) return;
    setRetrying(true);
    try {
      await refreshUser();
    } finally {
      setRetrying(false);
    }
  };

  return (
    <Screen
      title="You're offline"
      text="A connection is needed to open Trips."
      action={retrying ? "Retrying..." : "Retry"}
      busy={retrying}
      onAction={retry}
    />
  );
}

export function SignInScreen() {
  const { refreshUser } = useAuth();
  const [checking, setChecking] = useState(false);

  // The login address is not handled by the service worker. Going there without a connection
  // would leave an installed window on a browser error page, so the session is checked first.
  const start = async () => {
    if (checking) return;
    setChecking(true);
    try {
      await refreshUser();
      if (getConnectionState() === "signin_needed") signIn();
    } finally {
      setChecking(false);
    }
  };

  return (
    <Screen
      title="Signed out"
      text="Sign in to open your trips."
      action="Sign in"
      busy={checking}
      onAction={start}
    />
  );
}
