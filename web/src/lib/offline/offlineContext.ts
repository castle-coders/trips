import { createContext, useContext } from "react";
import type { StoreStatus } from "./index";

/** What `OfflineProvider` offers (TDD 11.1). In a browser tab `status` is null and `savedTripIds` is empty. */
export interface OfflineContextValue {
  installed: boolean;
  status: StoreStatus | null;
  savedTripIds: ReadonlySet<string>;
  /** `navigator.storage.persisted()`, null when unsupported or in a tab. */
  persisted: boolean | null;
  syncing: boolean;
  /** Runs a full sync now. Resolves when it ends. Does nothing when not installed, not live or no user. */
  syncNow: () => Promise<void>;
  /** Re-reads status and savedTripIds. Called after a write-through. */
  refresh: () => Promise<void>;
}

export const OfflineContext = createContext<OfflineContextValue | null>(null);

/** Throws outside `OfflineProvider`: a page rendered without it is a wiring mistake, not a state to show. */
export function useOffline(): OfflineContextValue {
  const value = useContext(OfflineContext);
  if (!value) throw new Error("useOffline must be used inside <OfflineProvider>");
  return value;
}
