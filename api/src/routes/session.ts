/**
 * Session routes of the device entrance (specs/DEVICE_SESSION_TDD.md 8.2): exchange the device
 * token for a new session, and sign out. Plain handlers, so they are not in the OpenAPI document.
 *
 * Mounted at /session. `requireMount("device")` is the only lock that keeps the Access entrance
 * out (without it `/api/session/exchange` was reachable, spike item 4). No token, hash or cookie
 * value is logged or put in a body: the only place a token goes is a `Set-Cookie` line.
 */
import { Hono } from "hono";
import { getDb, requestIdFrom, type Env } from "../db";
import { requireMount } from "../lib/mount";
import { clearSessionCookies, cookieNames, cookieValues, setSessionCookies } from "../lib/sessionCookies";
import { sessionRateLimit } from "../middleware/rateLimit";
import { sameOrigin } from "../middleware/sameOrigin";
import { deviceSessionConfig, endByCredentials, exchangeDeviceToken } from "../services/deviceSessions";

const app = new Hono<Env>();

app.use("*", requireMount("device"));
// Set before anything can answer, so a limiter's 429 carries it too. The 404 above sets its own.
app.use("*", async (c, next) => {
  c.header("Cache-Control", "no-store");
  return next();
});
app.use("*", sameOrigin);

// Exchange the device token for a new device token and session.
app.post("/exchange", sessionRateLimit, async (c) => {
  const cfg = deviceSessionConfig(c.env);
  if (!cfg) return c.json({ error: "Not found" }, 404);

  // Exactly one device cookie. None, or a duplicated name (a planted cookie, F13), is `invalid`.
  const values = cookieValues(c.req.header("Cookie"), cookieNames(new URL(c.req.url)).device);
  const presented = values.length === 1 ? values[0] : "";
  if (!presented) {
    clearSessionCookies(c);
    // No device cookie at all is the signature of cookies the browser did not keep (TDD 10.1,
    // Phase 2 correctness review 1): the app backs off enrolling only on this answer. Not the gate's
    // `session` marker, so it is never exchanged again.
    if (values.length === 0) c.header("X-Trips-Device", "no-token");
    return c.json({ error: "Unauthorized" }, 401);
  }

  const result = await exchangeDeviceToken(
    getDb(c.env.DB),
    presented,
    cfg,
    new Date(),
    requestIdFrom(c.req.header("cf-ray"))
  );
  if (!result.ok) {
    if (result.reason === "conflict") return c.json({ error: "Conflict" }, 409);
    clearSessionCookies(c);
    return c.json({ error: "Unauthorized" }, 401);
  }
  setSessionCookies(c, result.credentials, cfg);
  return c.json({ sessionExpiresAt: result.credentials.sessionExpiresAt }, 200);
});

// Sign out. Never rate-limited (F5) and never refuses a duplicated cookie (L1): it ends every row
// that any value of either cookie matches, clears both cookies, and answers 204 either way.
app.post("/logout", async (c) => {
  const names = cookieNames(new URL(c.req.url));
  const cookieHeader = c.req.header("Cookie");
  await endByCredentials(
    getDb(c.env.DB),
    { deviceTokens: cookieValues(cookieHeader, names.device), sessionTokens: cookieValues(cookieHeader, names.session) },
    new Date(),
    requestIdFrom(c.req.header("cf-ray"))
  );
  clearSessionCookies(c);
  return c.body(null, 204);
});

export default app;
