/** `navigator.standalone` is iOS-only and missing from the DOM typings. */
interface StandaloneNavigator {
  standalone?: boolean;
}

function detectInstalled(): boolean {
  try {
    if (
      typeof window !== "undefined" &&
      typeof window.matchMedia === "function" &&
      window.matchMedia("(display-mode: standalone)").matches
    ) {
      return true;
    }
    if (
      typeof navigator !== "undefined" &&
      (navigator as StandaloneNavigator).standalone === true
    ) {
      return true;
    }
    if (import.meta.env.DEV) {
      if (
        typeof localStorage !== "undefined" &&
        localStorage.getItem("dev_force_installed") === "1"
      ) {
        return true;
      }
    }
  } catch {
    // Treat any failure as "not installed".
  }
  return false;
}

/** True when the app runs in its own window. Worked out once per page load. */
export const INSTALLED: boolean = detectInstalled();
