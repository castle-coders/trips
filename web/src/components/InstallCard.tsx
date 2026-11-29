import { useState } from "react";
import { useConnection } from "../lib/offline/connection";
import { useOffline } from "../lib/offline/offlineContext";
import { useInstallOption } from "../lib/offline/install";
import { dismissInstallCard, isInstallCardDismissed } from "../lib/offline/flags";

export const INSTALL_TEXT =
  "Open your trips without a connection. Install Trips and it keeps your current and upcoming trips on this device.";
export const IOS_STEPS = "Tap Share, then Add to Home Screen.";

const primaryButton =
  "rounded-lg bg-accent px-4 py-2 text-sm font-medium text-white hover:bg-accent-hover disabled:opacity-50";
const secondaryButton =
  "rounded-lg border border-gray-300 px-4 py-2 text-sm font-medium text-gray-700 hover:bg-gray-50";

/** The Dashboard suggestion (FDD 5.6): a tab, live, an install option, not dismissed. */
export function InstallCard() {
  const { installed } = useOffline();
  const conn = useConnection();
  const option = useInstallOption();
  const [dismissed, setDismissed] = useState(() => isInstallCardDismissed());
  const [busy, setBusy] = useState(false);

  // The card's four conditions, all required: a tab (`installed` is already covered by
  // option.kind "none" in an installed app; kept explicit), live, an install option, not dismissed.
  const show = !installed && conn === "live" && option.kind !== "none" && !dismissed;
  if (!show) return null;

  const hide = () => {
    dismissInstallCard();
    setDismissed(true);
  };

  const install = async () => {
    if (option.kind !== "prompt") return;
    setBusy(true);
    try {
      await option.prompt();
    } catch {
      // The browser refused or the event was spent. The option disappears or stays as it is.
    } finally {
      setBusy(false);
    }
  };

  return (
    <section className="mb-6 rounded-lg border border-gray-200 bg-white p-4">
      <p className="text-sm text-gray-700">{INSTALL_TEXT}</p>
      {option.kind === "ios" && <p className="mt-2 text-sm text-gray-700">{IOS_STEPS}</p>}
      <div className="mt-3 flex flex-wrap gap-2">
        {option.kind === "prompt" && (
          <>
            <button onClick={install} disabled={busy} className={primaryButton}>
              Install app
            </button>
            <button onClick={hide} className={secondaryButton}>
              Not now
            </button>
          </>
        )}
        {option.kind === "ios" && (
          <button onClick={hide} className={secondaryButton}>
            Got it
          </button>
        )}
      </div>
    </section>
  );
}
