import { isStepUpNeeded } from "./api";

/** What a page shows where an action's error shows when the action needs a fresh Access sign-in (DEVICE_SESSION_TDD 10.2). */
export const STEP_UP_TEXT = "Sign in again to do this";

/** True for the text `errorText` returns for a step-up refusal. */
export function isStepUpText(message: string): boolean {
  return message === STEP_UP_TEXT;
}

/**
 * The error text of a failed action. A step-up refusal is tested first, before any
 * `isConnectionChange` check, and gets the one shared wording; other errors keep `fallback(err)`.
 */
export function errorText(err: unknown, fallback: (err: unknown) => string = (e) => (e as Error).message): string {
  return isStepUpNeeded(err) ? STEP_UP_TEXT : fallback(err);
}
