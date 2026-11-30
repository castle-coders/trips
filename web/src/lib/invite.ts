// The invite page's sign-in rules (PWA_TDD 10.4, invite page). Pure, so they have tests.
import { isAccessRedirect, isConnectionChange, isUnreachable } from "./api";

/**
 * Where an invitee signs in: the Worker's own invite page, `/api/auth/invite/<token>`. It is
 * behind the "Invites & Linking" Access application, which admits anyone, so a new invitee gets a
 * login code there. The app's own sign-in (`signIn()`, `/api/auth/login`) is behind the main
 * application, which admits only existing users, so it is never used from the invite page. The
 * invitee accepts on the Worker's page, which then returns to the app.
 */
export function inviteSignInPath(token: string): string {
  return `/api/auth/invite/${encodeURIComponent(token)}`;
}

/**
 * What the invite page does when reading or accepting the invite fails:
 * - `sign-in`: Access redirected the request, so there is no session for the "Invites & Linking"
 *   application. Go to `inviteSignInPath(token)`.
 * - `needs-connection`: no answer, a timeout or a 5xx. Show the Retry screen.
 * - `error`: any other answer (an unknown or expired invite, a refused accept). Show its message.
 */
export type InviteFailure = "sign-in" | "needs-connection" | "error";

export function inviteFailure(err: unknown): InviteFailure {
  if (isAccessRedirect(err)) return "sign-in";
  if (isConnectionChange(err) || isUnreachable(err)) return "needs-connection";
  return "error";
}
