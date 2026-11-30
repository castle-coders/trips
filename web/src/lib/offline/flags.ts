// Five localStorage flags (TDD 6.2) and one sessionStorage mark (the login attempt, below). Storage
// is read at call time. With storage blocked, reads return the default and writes do nothing.

const OWNER_ID = "offline_owner_id";
const INSTALL_CARD_DISMISSED = "offline_install_card_dismissed";
const SIGNOUT_PENDING = "offline_signout_pending";
const WIPE_PENDING = "offline_wipe_pending";
const AUTO_SIGNIN_AT = "offline_auto_signin_at";
/** Value of offline_auto_signin_at after an explicit sign-out (TDD 10.1, Gate 2). */
const AUTO_SIGNIN_SIGNED_OUT = "signed_out";
const LEGACY_AUTO_SIGNIN_AT = "auto_signin_at";

function get(key: string): string | null {
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
}

function set(key: string, value: string): void {
  try {
    localStorage.setItem(key, value);
  } catch {
    // ignore
  }
}

function remove(key: string): void {
  try {
    localStorage.removeItem(key);
  } catch {
    // ignore
  }
}

/** The store owner's user id, or null. */
export function getOwnerMirror(): string | null {
  return get(OWNER_ID);
}
export function setOwnerMirror(userId: string): void {
  set(OWNER_ID, userId);
}
export function clearOwnerMirror(): void {
  remove(OWNER_ID);
}

export function isInstallCardDismissed(): boolean {
  return get(INSTALL_CARD_DISMISSED) === "1";
}
export function dismissInstallCard(): void {
  set(INSTALL_CARD_DISMISSED, "1");
}

// A sign-out is pending while the key holds a value. "1": no trip to the logout has been made.
// Otherwise the ISO time of the last trip (TDD 10.1). Only an Access redirect clears it.
export function isSignoutPending(): boolean {
  return get(SIGNOUT_PENDING) !== null;
}
/** Returns true when the flag reads back as "1". False means storage is blocked. */
export function setSignoutPending(): boolean {
  set(SIGNOUT_PENDING, "1");
  return get(SIGNOUT_PENDING) === "1";
}
/**
 * The recorded time of the last trip to the logout, as stored (it may not parse), or null
 * when none was made or nothing is pending.
 */
export function getSignoutAttemptAt(): string | null {
  const v = get(SIGNOUT_PENDING);
  return v === null || v === "1" ? null : v;
}
/** Records a trip to the logout. Keeps the sign-out pending. */
export function markSignoutAttempt(iso: string): void {
  set(SIGNOUT_PENDING, iso);
}
export function clearSignoutPending(): void {
  remove(SIGNOUT_PENDING);
}

/** A wipe that had to happen did not succeed. The store is unreadable until one does. */
export function isWipePending(): boolean {
  return get(WIPE_PENDING) === "1";
}
export function setWipePending(): void {
  set(WIPE_PENDING, "1");
}
export function clearWipePending(): void {
  remove(WIPE_PENDING);
}

/** ISO time of the last automatic sign-in attempt, or null. */
export function getAutoSignInAt(): string | null {
  return get(AUTO_SIGNIN_AT);
}
export function setAutoSignInAt(iso: string): void {
  set(AUTO_SIGNIN_AT, iso);
}
/** True after an explicit sign-out: no automatic sign-in until a live start clears it. */
export function isAutoSignInSignedOut(): boolean {
  return get(AUTO_SIGNIN_AT) === AUTO_SIGNIN_SIGNED_OUT;
}
export function setAutoSignInSignedOut(): void {
  set(AUTO_SIGNIN_AT, AUTO_SIGNIN_SIGNED_OUT);
}
/** Removes the current key and the shell release's legacy `auto_signin_at`. */
export function clearAutoSignInAt(): void {
  remove(AUTO_SIGNIN_AT);
  remove(LEGACY_AUTO_SIGNIN_AT);
}

// The per-window mark of an automatic sign-in attempt (TDD 10.4, amended 2026-11-30). Set right
// before the page goes to the login, it says: this window has been sent to the login and may have
// backed out of it. While it is set no automatic sign-in happens in this window, however long ago
// the attempt was. It lives in sessionStorage (it survives navigations of one window or tab and
// ends with it) and, as a second copy for a storage that was deleted under the page (F9), in a
// module variable, which survives a page restored from the back/forward cache and a same-document
// return. A new window has neither, so a fresh launch keeps the 5 minute rule of
// `offline_auto_signin_at`.
const LOGIN_ATTEMPT_MARK = "offline_login_attempt";
let loginAttemptInMemory = false;

function getSession(key: string): string | null {
  try {
    return sessionStorage.getItem(key);
  } catch {
    return null;
  }
}

/** True when this window went to the login and has not signed in since. */
export function isLoginAttemptMarked(): boolean {
  return loginAttemptInMemory || getSession(LOGIN_ATTEMPT_MARK) === "1";
}
/** Sets the mark. Call immediately before navigating to the login. */
export function markLoginAttempt(): void {
  loginAttemptInMemory = true;
  try {
    sessionStorage.setItem(LOGIN_ATTEMPT_MARK, "1");
  } catch {
    // ignore: the module variable still holds for this document
  }
}
/** Removes the mark: a start came back `live`. */
export function clearLoginAttemptMark(): void {
  loginAttemptInMemory = false;
  try {
    sessionStorage.removeItem(LOGIN_ATTEMPT_MARK);
  } catch {
    // ignore
  }
}
