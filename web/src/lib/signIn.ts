/** Sends the browser through the Access login and back to `next`. */
export function signIn(next: string = location.pathname + location.search): void {
  window.location.assign(`/api/auth/login?next=${encodeURIComponent(next)}`);
}
