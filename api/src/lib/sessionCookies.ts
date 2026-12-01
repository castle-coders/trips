/**
 * Device session cookies (specs/DEVICE_SESSION_TDD.md 8.1).
 *
 * Every attribute of the two cookies is decided in `cookieOptions`, and every line, set or
 * clear, is built by `serializeCookie`. `setSessionCookies`, `clearSessionCookies` and
 * `clearSessionCookieLines` (used by the fetch wrapper, which has no Hono context) all go
 * through them, so the set and the clear cannot drift apart.
 *
 * Nothing here logs. The only place a token value goes is the `Set-Cookie` header.
 */
import type { Context } from "hono";
import { serialize, type CookieOptions } from "hono/utils/cookie";
import type { Env } from "../db";
import type { DeviceSessionConfig, IssuedCredentials } from "../services/deviceSessions";

/** The public path of the session cookie. The Worker sees the path after the prefix is stripped, so this is a constant. */
export const SESSION_COOKIE_PATH = "/api/device";
/** The public path of the device cookie: only the session routes see the long-lived secret. */
export const DEVICE_COOKIE_PATH = "/api/device/session";

/** Names depend on the scheme, not on DEV_MODE (8.1): `__Secure-` needs `Secure`, which needs https. */
export function cookieNames(url: URL): { session: string; device: string; secure: boolean } {
  const secure = url.protocol === "https:";
  return secure
    ? { session: "__Secure-trips_session", device: "__Secure-trips_device", secure }
    : { session: "trips_session", device: "trips_device", secure };
}

/** HttpOnly, SameSite=Strict, Secure over https, a fixed Path, and never a Domain (host-only). */
function cookieOptions(secure: boolean, path: string, maxAgeSeconds: number): CookieOptions {
  return { path, secure, httpOnly: true, sameSite: "Strict", maxAge: maxAgeSeconds };
}

function serializeCookie(name: string, value: string, secure: boolean, path: string, maxAgeSeconds: number): string {
  // `serialize` throws for a `__Secure-` name without `secure: true` and for a Max-Age over 400 days.
  return serialize(name, value, cookieOptions(secure, path, maxAgeSeconds) as never);
}

/** Max-Age is in seconds (Hono throws above 400 days; deviceSessionConfig's bounds keep it below). */
export function setSessionCookies(c: Context<Env>, creds: IssuedCredentials, cfg: DeviceSessionConfig): void {
  const { session, device, secure } = cookieNames(new URL(c.req.url));
  // Appended with c.header, so the lines survive c.json/c.body/c.text (not a hand-built Response).
  c.header(
    "Set-Cookie",
    // The session cookie outlives its session on purpose (TDD 8.1, Phase 1 security review L2): the
    // server decides expiry, and a cookie that stays present makes one planted by a sibling
    // subdomain show up as a duplicate (refused) instead of being the only value after 24 hours.
    serializeCookie(
      session,
      creds.sessionToken,
      secure,
      SESSION_COOKIE_PATH,
      Math.floor((cfg.idleMs + cfg.sessionTtlMs) / 1000)
    ),
    { append: true }
  );
  c.header(
    "Set-Cookie",
    serializeCookie(
      device,
      creds.deviceToken,
      secure,
      DEVICE_COOKIE_PATH,
      Math.floor((cfg.idleMs + cfg.sessionTtlMs) / 1000)
    ),
    { append: true }
  );
}

/** The two clearing `Set-Cookie` lines for a request URL: same name, path and attributes as the set, `Max-Age=0`. */
export function clearSessionCookieLines(url: URL): string[] {
  const { session, device, secure } = cookieNames(url);
  return [
    serializeCookie(session, "", secure, SESSION_COOKIE_PATH, 0),
    serializeCookie(device, "", secure, DEVICE_COOKIE_PATH, 0),
  ];
}

export function clearSessionCookies(c: Context<Env>): void {
  for (const line of clearSessionCookieLines(new URL(c.req.url))) {
    c.header("Set-Cookie", line, { append: true });
  }
}

/**
 * Every value of the cookie `name` in a raw `Cookie` header, in order. A name that appears twice
 * gives two values (a cookie planted by a sibling subdomain, 7.3 F13), which `getCookie` would
 * hide. Names are compared exactly; values are returned as sent (no decoding, no quote handling).
 */
export function cookieValues(cookieHeader: string | null | undefined, name: string): string[] {
  if (!cookieHeader) return [];
  const values: string[] = [];
  for (const part of cookieHeader.split(";")) {
    const eq = part.indexOf("=");
    if (eq < 0) continue;
    if (part.slice(0, eq).trim() === name) values.push(part.slice(eq + 1).trim());
  }
  return values;
}
