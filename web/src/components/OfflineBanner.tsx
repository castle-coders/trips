import { useState } from "react";
import { useAuth } from "../lib/auth";
import { useConnection } from "../lib/offline/connection";
import { useOffline } from "../lib/offline/offlineContext";
import { formatDateTime } from "../lib/format";
import { bannerText } from "../lib/offline/pageRules";

/**
 * FDD 5.6: shown whenever the app is not live, and only while a user is set (the same place
 * ProtectedRoute shows a page). It renders nothing from the saved owner: only the time of the last sync.
 */
export function OfflineBanner() {
  const conn = useConnection();
  const { user, refreshUser, signIn } = useAuth();
  const { installed, status } = useOffline();
  const [busy, setBusy] = useState(false);

  if (conn === "live" || !user) return null;

  const at = installed ? status?.sync?.at : undefined;
  const view = bannerText({
    conn,
    installed,
    tripCount: status ? status.tripCount : null,
    syncedAt: at ? formatDateTime(at) : null,
  });
  if (!view) return null;
  const offline = view.button === "retry";

  const act = async () => {
    if (busy) return;
    setBusy(true);
    try {
      await (offline ? refreshUser() : signIn());
    } finally {
      setBusy(false);
    }
  };

  return (
    <div
      role="status"
      className="flex items-center justify-between gap-3 border-b border-amber-200 bg-amber-50 px-4 py-2 text-sm text-amber-900"
    >
      <span>{view.text}</span>
      <button
        onClick={act}
        disabled={busy}
        className="shrink-0 font-medium text-accent hover:text-accent-hover disabled:opacity-50"
      >
        {offline ? (busy ? "Retrying..." : "Retry") : busy ? "Checking..." : "Sign in"}
      </button>
    </div>
  );
}
