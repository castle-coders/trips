import { useState } from "react";
import { useConnection } from "../lib/offline/connection";
import { useOffline } from "../lib/offline/offlineContext";
import { useInstallOption, useInstallWasOffered } from "../lib/offline/install";
import { isWipePending } from "../lib/offline/flags";
import { formatDateTime } from "../lib/format";
import { INSTALL_TEXT, IOS_STEPS } from "./InstallCard";

const cardClass = "mb-8 rounded-lg border border-gray-200 bg-white p-5";
const primaryButton =
  "rounded-lg bg-accent px-4 py-2.5 text-sm font-medium text-white hover:bg-accent-hover disabled:opacity-50";

/** The Account page's Offline section (TDD 11.5). Renders nothing in a tab that cannot install. */
export function OfflineSection() {
  const { installed, status, persisted, syncing, syncNow } = useOffline();
  const conn = useConnection();
  const option = useInstallOption();
  const wasOffered = useInstallWasOffered();
  const [installing, setInstalling] = useState(false);

  if (!installed) {
    // A spent prompt turns the kind to "none": keep the section if an option existed this load.
    if (option.kind === "none" && !wasOffered) return null;
    const install = async () => {
      if (option.kind !== "prompt") return;
      setInstalling(true);
      try {
        await option.prompt();
      } catch {
        // Nothing to do: the option updates itself.
      } finally {
        setInstalling(false);
      }
    };
    return (
      <section className={cardClass}>
        <h2 className="mb-4 text-lg font-semibold text-gray-900">Offline</h2>
        <p className="mb-4 text-sm text-gray-500">
          The installed app keeps your current and upcoming trips on this device.
        </p>
        {option.kind === "prompt" ? (
          <>
            <p className="mb-4 text-sm text-gray-500">{INSTALL_TEXT}</p>
            <button onClick={install} disabled={installing} className={primaryButton}>
              Install app
            </button>
          </>
        ) : option.kind === "ios" ? (
          <p className="text-sm text-gray-500">{IOS_STEPS}</p>
        ) : (
          <p className="text-sm text-gray-500">Use your browser's install menu to install Trips.</p>
        )}
      </section>
    );
  }

  // Read at render, not reactive: it refreshes the next time the page renders.
  const wipePending = isWipePending();
  const count = status?.tripCount ?? 0;
  let syncLine: string;
  if (!status || !status.sync) syncLine = "Not synced yet.";
  else if (!status.sync.complete) syncLine = `Last sync did not finish (${formatDateTime(status.sync.at)}).`;
  else syncLine = `Last synced ${formatDateTime(status.sync.at)}.`;

  const persistLine =
    persisted === true
      ? "Storage is persistent: the browser will not clear saved trips on its own."
      : persisted === false
        ? "Storage is not persistent: the browser may clear saved trips when space is low."
        : "Whether storage is persistent is unknown.";

  return (
    <section className={cardClass}>
      <h2 className="mb-4 text-lg font-semibold text-gray-900">Offline</h2>
      {wipePending ? (
        <p className="text-sm text-gray-700">
          Saved trips could not be removed from this device. Trips will try again the next time it opens.
        </p>
      ) : (
        <>
          <p className="text-sm text-gray-700">
            {count} saved trip{count !== 1 ? "s" : ""} on this device.
          </p>
          <p className="mt-1 text-sm text-gray-500">{syncLine}</p>
        </>
      )}
      <p className="mt-1 text-sm text-gray-500">{persistLine}</p>
      {conn === "live" && !wipePending && (
        <button onClick={() => void syncNow()} disabled={syncing} className={`mt-4 ${primaryButton}`}>
          {syncing ? "Syncing..." : "Sync now"}
        </button>
      )}
      <p className="mt-4 text-xs text-gray-400">Signing out removes the saved trips from this device.</p>
    </section>
  );
}
