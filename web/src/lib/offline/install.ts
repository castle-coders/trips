import { useMemo, useSyncExternalStore } from "react";
import { INSTALLED } from "./env";

export type InstallOption =
  | { kind: "prompt"; prompt: () => Promise<"accepted" | "dismissed"> }
  | { kind: "ios" }
  | { kind: "none" };

/** `BeforeInstallPromptEvent` is not in the DOM typings: only the two members used are declared. */
interface BeforeInstallPromptEvent extends Event {
  prompt(): Promise<void>;
  userChoice: Promise<{ outcome: "accepted" | "dismissed" }>;
}

export interface InstallKindInput {
  installed: boolean;
  hasPrompt: boolean;
  userAgent: string;
  platform: string;
  maxTouchPoints: number;
}

/** Which install offer applies (TDD 11.6). Pure, so it can be tested in Node. */
export function installKind(input: InstallKindInput): InstallOption["kind"] {
  if (input.installed) return "none";
  if (input.hasPrompt) return "prompt";
  if (/iPhone|iPad|iPod/.test(input.userAgent)) return "ios";
  if (input.platform === "MacIntel" && input.maxTouchPoints > 1) return "ios";
  return "none";
}

/**
 * Whether the page must reload because the display mode no longer matches what `INSTALLED`
 * was worked out as at load. Desktop Chrome and Edge move the tab into the new app window
 * without a reload, so the page would keep `INSTALLED === false`. True only when they differ.
 *
 * Never while the window is in fullscreen: an installed app's window in fullscreen reports
 * `display-mode: fullscreen`, not `standalone`, and it is still the installed app. Reloading
 * there would run it as a tab, with no saved trips.
 */
export function shouldReloadForDisplayMode(input: {
  installedAtLoad: boolean;
  standaloneNow: boolean;
  fullscreenNow?: boolean;
}): boolean {
  if (input.fullscreenNow) return false;
  return input.installedAtLoad !== input.standaloneNow;
}

let held: BeforeInstallPromptEvent | null = null;
/** An install option was available at some point during this page load (reset only when the app is installed). */
let offeredThisLoad = false;
let captureStarted = false;
const listeners = new Set<() => void>();

function emit(): void {
  for (const l of listeners) l();
}

function subscribe(l: () => void): () => void {
  listeners.add(l);
  return () => {
    listeners.delete(l);
  };
}

function getHeld(): BeforeInstallPromptEvent | null {
  return held;
}

/** Called in main.tsx before render: the event can fire before React mounts. */
export function initInstallCapture(): void {
  if (captureStarted || typeof window === "undefined" || typeof window.addEventListener !== "function") return;
  captureStarted = true;
  window.addEventListener("beforeinstallprompt", (e) => {
    e.preventDefault();
    held = e as BeforeInstallPromptEvent;
    offeredThisLoad = true;
    emit();
  });
  window.addEventListener("appinstalled", () => {
    held = null;
    // Installed: the Account page no longer points to the browser's install menu.
    offeredThisLoad = false;
    emit();
  });
  // Reload once when the display mode changes under a running page. After the reload INSTALLED
  // matches the display mode, so the condition is false and it cannot loop. Only a change event
  // triggers it: the dev override (INSTALLED true in a browser tab) never reloads at load time.
  try {
    if (typeof window.matchMedia === "function") {
      const mq = window.matchMedia("(display-mode: standalone)");
      const onChange = (e: { matches: boolean }) => {
        let fullscreenNow = false;
        try {
          fullscreenNow = window.matchMedia("(display-mode: fullscreen)").matches === true;
        } catch {
          // Treated as not fullscreen.
        }
        if (shouldReloadForDisplayMode({ installedAtLoad: INSTALLED, standaloneNow: e.matches, fullscreenNow })) {
          window.location.reload();
        }
      };
      if (typeof mq.addEventListener === "function") mq.addEventListener("change", onChange);
      else if (typeof mq.addListener === "function") mq.addListener(onChange); // old Safari
    }
  } catch {
    // No display-mode tracking: the next page load works it out.
  }
}

/** True when an install option was offered during this page load, even if it is spent now. */
export function useInstallWasOffered(): boolean {
  return useSyncExternalStore(subscribe, () => offeredThisLoad, () => false);
}

export function useInstallOption(): InstallOption {
  const event = useSyncExternalStore(subscribe, getHeld, () => null);
  return useMemo<InstallOption>(() => {
    const nav = typeof navigator !== "undefined" ? navigator : undefined;
    const kind = installKind({
      installed: INSTALLED,
      hasPrompt: event !== null,
      userAgent: nav?.userAgent ?? "",
      platform: nav?.platform ?? "",
      maxTouchPoints: nav?.maxTouchPoints ?? 0,
    });
    if (kind === "prompt" && event) {
      return {
        kind,
        prompt: async () => {
          try {
            await event.prompt();
            const choice = await event.userChoice;
            return choice.outcome;
          } finally {
            // A prompt event can be used once.
            if (held === event) {
              held = null;
              emit();
            }
          }
        },
      };
    }
    return { kind: kind === "ios" ? "ios" : "none" } as InstallOption;
  }, [event]);
}
