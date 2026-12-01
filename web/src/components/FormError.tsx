import { useAuth } from "../lib/auth";
import { useConnection } from "../lib/offline/connection";
import { isStepUpText } from "../lib/stepUp";

/**
 * An action's error line. For the step-up message it adds a "Sign in" button that runs
 * `stepUpSignIn()` (marks the login attempt, returns to this page). Pass text from `errorText`.
 */
export function FormError({ message, className = "text-sm text-red-600" }: { message: string; className?: string }) {
  const { stepUpSignIn } = useAuth();
  // The sign-in address is not handled by the service worker: with no connection it would show the
  // browser's error page (TDD 10.4b H4).
  const offline = useConnection() === "offline";
  if (!message) return null;
  if (!isStepUpText(message)) return <p className={className}>{message}</p>;
  return (
    <p className={className}>
      {message}{" "}
      <button
        type="button"
        onClick={stepUpSignIn}
        disabled={offline}
        className="font-medium text-accent underline hover:text-accent-hover disabled:cursor-not-allowed disabled:opacity-50 disabled:no-underline"
      >
        Sign in
      </button>
    </p>
  );
}
