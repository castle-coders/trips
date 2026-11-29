import { useSyncExternalStore } from "react";

/**
 * The app-wide connection state (FDD 5.4).
 *
 * A plain store: it imports nothing from the app and never touches `window`, so it can be
 * loaded in Node. The browser events and the probe live in `OfflineProvider`.
 */
export type ConnectionState = "live" | "offline" | "signin_needed";

/** What the last API call or probe found. */
export type Outcome = "answer" | "unreachable" | "signin";

const STATE_FOR: Record<Outcome, ConnectionState> = {
  answer: "live",
  unreachable: "offline",
  signin: "signin_needed",
};

/** The initial guess: `offline` only when the browser says so outright. */
function initialState(): ConnectionState {
  return typeof navigator !== "undefined" && navigator.onLine === false ? "offline" : "live";
}

let state: ConnectionState = initialState();
const listeners = new Set<() => void>();

export function getConnectionState(): ConnectionState {
  return state;
}

let lastTicket = 0;
let answerTicket = 0;

/** A ticket for a request that is starting. Later tickets are larger. */
export function beginRequest(): number {
  return ++lastTicket;
}

/**
 * Sets the state from the last outcome. Listeners are called only when the state changes.
 *
 * `answer` and `signin` always apply. With a ticket they also raise `answerTicket` to the largest
 * ticket that has reached the server (a `signin` is a reply from the server too). An `unreachable`
 * with a ticket is ignored only when `ticket < answerTicket`: a request that started later has
 * already got through, so this older failure says nothing new. An `unreachable` with no ticket
 * always applies. A wrong `offline` heals at the next probe; a wrong `live` would not.
 */
export function reportOutcome(outcome: Outcome, ticket?: number): void {
  if (outcome !== "unreachable") {
    if (ticket !== undefined) answerTicket = Math.max(answerTicket, ticket);
  } else if (ticket !== undefined && ticket < answerTicket) return;
  const next = STATE_FOR[outcome];
  if (next === state) return;
  state = next;
  // Copied first, so a listener that unsubscribes during the call does not disturb the loop.
  for (const listener of [...listeners]) listener();
}

/** Adds a listener and returns the function that removes it. */
export function subscribeConnection(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/** useSyncExternalStore over the two functions above. */
export function useConnection(): ConnectionState {
  return useSyncExternalStore(subscribeConnection, getConnectionState, getConnectionState);
}
