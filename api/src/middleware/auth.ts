import type { Context, Next } from "hono";
import { createMiddleware } from "hono/factory";
import { createRemoteJWKSet, jwtVerify } from "jose";
import { getCookie } from "hono/cookie";
import { eq } from "drizzle-orm";
import type { Env, Actor, AuthUser, CfIdentity, Channel } from "../db";
import { getDb, requestIdFrom } from "../db";
import { users, userEmails, serviceIdentities } from "../db/schema";
import { insertUserWithPrimaryEmail } from "../services/users";
import { authenticateSession, deviceSessionConfig } from "../services/deviceSessions";
import { mountOf } from "../lib/mount";
import { cookieNames, cookieValues } from "../lib/sessionCookies";
import { isSameOrigin, sameOriginRefusal } from "./sameOrigin";
import { countDeviceAuthFailure } from "./rateLimit";

export { findUserByEmail, createUserWithEmail };

const jwksCache = new Map<string, ReturnType<typeof createRemoteJWKSet>>();

function getJWKS(teamDomain: string) {
  if (!jwksCache.has(teamDomain)) {
    const url = new URL(`https://${teamDomain}/cdn-cgi/access/certs`);
    jwksCache.set(teamDomain, createRemoteJWKSet(url));
  }
  return jwksCache.get(teamDomain)!;
}

/** Look up a user by any of their linked emails */
async function findUserByEmail(
  db: ReturnType<typeof getDb>,
  email: string
): Promise<AuthUser | null> {
  const rows = await db
    .select({
      id: users.id,
      email: users.email,
      name: users.name,
      role: users.role,
    })
    .from(userEmails)
    .innerJoin(users, eq(userEmails.userId, users.id))
    .where(eq(userEmails.email, email))
    .limit(1);

  return rows.length ? rows[0] : null;
}

/**
 * Create a new user and their primary email entry. Records `user.create` with the new user as
 * its own actor (AUDIT_TDD 7.2): `audit.channel` is the session's channel when the caller knows
 * it (default "web"), `audit.requestId` the cf-ray when present.
 */
async function createUserWithEmail(
  db: ReturnType<typeof getDb>,
  email: string,
  name: string,
  bootstrapAdminEmail?: string,
  audit: { channel?: Channel; requestId?: string | null } = {}
): Promise<AuthUser> {
  const isBootstrapAdmin = bootstrapAdminEmail && email === bootstrapAdminEmail;
  const anyUser = await db.select({ id: users.id }).from(users).limit(1);
  const role = isBootstrapAdmin || anyUser.length === 0 ? "admin" : "viewer";
  const now = new Date().toISOString();
  const id = crypto.randomUUID();

  const actor: Actor = {
    id,
    email,
    name,
    role,
    channel: audit.channel ?? "web",
    clientId: null,
    clientName: null,
    requestId: audit.requestId ?? null,
  };
  await insertUserWithPrimaryEmail(db, actor, { id, email, name, role, now });

  return { id, email, name, role };
}

async function authenticateCFAccess(
  jwt: string,
  teamDomain: string,
  audienceTag: string,
  db: ReturnType<typeof getDb>,
  requestId: string | null,
  bootstrapAdminEmail?: string
): Promise<{ actor: Actor; issuedAt: string | null } | null> {
  try {
    const jwks = getJWKS(teamDomain);
    const { payload } = await jwtVerify(jwt, jwks, {
      issuer: `https://${teamDomain}`,
      audience: audienceTag,
    });

    // For service tokens, CF Access sets sub to "" and uses common_name instead
    const subject = (payload.sub as string) || (payload.common_name as string);
    if (!subject) return null;

    // 1. Check service identity mapping (for CF Access service tokens)
    const serviceRows = await db
      .select({
        userId: serviceIdentities.userId,
        userName: users.name,
        userEmail: users.email,
        userRole: users.role,
        commonName: serviceIdentities.commonName,
      })
      .from(serviceIdentities)
      .innerJoin(users, eq(serviceIdentities.userId, users.id))
      .where(eq(serviceIdentities.cfAccessSubject, subject))
      .limit(1);

    // The token's `iat` as an ISO string, or null when it is missing or not a number. Only the
    // human path uses it: it gates device enrollment (DEVICE_SESSION_TDD 10.4b, H2).
    const issuedAt =
      typeof payload.iat === "number" && Number.isFinite(payload.iat)
        ? new Date(payload.iat * 1000).toISOString()
        : null;

    if (serviceRows.length) {
      return {
        actor: {
          id: serviceRows[0].userId,
          email: serviceRows[0].userEmail,
          name: serviceRows[0].userName,
          role: serviceRows[0].userRole,
          channel: "service_token",
          clientId: serviceRows[0].commonName,
          clientName: serviceRows[0].commonName,
          requestId,
        },
        issuedAt,
      };
    }

    // 2. Human user — look up by any linked email (no auto-creation)
    const email = payload.email as string | undefined;
    if (!email) return null;

    const user = await findUserByEmail(db, email);
    return user ? { actor: { ...user, channel: "web", clientId: null, clientName: null, requestId }, issuedAt } : null;
  } catch {
    return null;
  }
}

async function authenticateDevUser(
  email: string,
  db: ReturnType<typeof getDb>,
  requestId: string | null,
): Promise<Actor | null> {
  const user = await findUserByEmail(db, email);
  return user ? { ...user, channel: "dev", clientId: null, clientName: null, requestId } : null;
}

/**
 * The device entrance (DEVICE_SESSION_TDD 7.3): accepts the session cookie and nothing else. It
 * never reads Cf-Access-Jwt-Assertion, CF_Authorization, Authorization or X-Dev-User-Email, and
 * it logs nothing (no cookie value or hash may reach a log line).
 */
async function deviceAuth(c: Context<Env>, next: Next): Promise<Response | void> {
  // 1. Same-origin check. A refusal here is not a session refusal and does not count.
  if (!isSameOrigin(c)) return sameOriginRefusal(c);

  // The wrapper answers 404 before this point with the switch off. Fail closed if it did not.
  const cfg = deviceSessionConfig(c.env);
  if (!cfg) {
    c.header("Cache-Control", "no-store");
    return c.json({ error: "Not found" }, 404);
  }

  // 2. The session cookie: exactly one value, not empty. A repeated name is a planted cookie.
  const values = cookieValues(c.req.header("Cookie"), cookieNames(new URL(c.req.url)).session);
  const token = values.length === 1 ? values[0] : "";
  let actor: Actor | null = null;

  // 3. The session itself.
  if (token) {
    actor = await authenticateSession(
      getDb(c.env.DB),
      token,
      cfg,
      new Date(),
      requestIdFrom(c.req.header("cf-ray"))
    );
  }

  if (!actor) {
    // The limiter is called only after a refusal; past the limit the answer is 429 (N4).
    const allowed = await countDeviceAuthFailure(c);
    c.header("Cache-Control", "no-store");
    if (!allowed) return c.json({ error: "Too many requests" }, 429);
    // The app exchanges only on a 401 with this marker (F11).
    c.header("X-Trips-Device", "session");
    return c.json({ error: "Unauthorized" }, 401);
  }

  // 4. The actor.
  c.set("user", actor);
  return next();
}

export const authMiddleware = createMiddleware<Env>(async (c, next) => {
  if (mountOf(c) === "device") return deviceAuth(c, next);
  const db = getDb(c.env.DB);
  const path = c.req.path;
  const requestId = requestIdFrom(c.req.header("cf-ray"));

  const cfJwt = c.req.header("Cf-Access-Jwt-Assertion") || getCookie(c, "CF_Authorization");
  if (cfJwt && c.env.CF_ACCESS_TEAM_DOMAIN && c.env.CF_ACCESS_AUDIENCE) {
    const authed = await authenticateCFAccess(
      cfJwt,
      c.env.CF_ACCESS_TEAM_DOMAIN,
      c.env.CF_ACCESS_AUDIENCE,
      db,
      requestId,
      c.env.BOOTSTRAP_ADMIN_EMAIL
    );
    if (authed) {
      c.set("user", authed.actor);
      // Only a verified Access token sets this; a missing `iat` leaves it unset and enrollment
      // refuses (fail closed). Service tokens cannot enroll, so they do not need it.
      if (authed.issuedAt) c.set("accessIssuedAt", authed.issuedAt);
      return next();
    }
    console.log(`[auth] CF Access auth failed for path=${path}`);
  }

  // Dev-only bypass: accept X-Dev-User-Email header when DEV_MODE is set
  if (c.env.DEV_MODE) {
    const devEmail = c.req.header("X-Dev-User-Email");
    if (devEmail) {
      const user = await authenticateDevUser(devEmail, db, requestId);
      if (user) {
        c.set("user", user);
        // No token under the dev header: the request time, so the H2 rule never refuses.
        c.set("accessIssuedAt", new Date().toISOString());
        return next();
      }
    }
  }

  return c.json({ error: "Unauthorized" }, 401);
});

/**
 * Lighter middleware that verifies the CF Access JWT and extracts email/name
 * but does NOT require the user to exist in the DB.
 * Sets c.var.cfIdentity with { email, name }.
 * Also sets c.var.user if the user happens to exist.
 */
export const jwtOnlyMiddleware = createMiddleware<Env>(async (c, next) => {
  // Second lock (Phase 1 security review L4): the invite and link flows are Access-only. The
  // device entrance's allow-list already keeps them out.
  if (mountOf(c) === "device") return c.json({ error: "Not found" }, 404);
  const db = getDb(c.env.DB);
  const path = c.req.path;
  const isInviteFlow = path.includes("/invite/");
  const isLinkFlow = path.includes("/link");
  const requestId = requestIdFrom(c.req.header("cf-ray"));
  console.log(`[jwt-only] path=${path} invite=${isInviteFlow} link=${isLinkFlow}`);

  const cfJwt = c.req.header("Cf-Access-Jwt-Assertion") || getCookie(c, "CF_Authorization");
  console.log(`[jwt-only] hasJwt=${!!cfJwt} hasCookie=${!!getCookie(c, "CF_Authorization")} hasHeader=${!!c.req.header("Cf-Access-Jwt-Assertion")}`);

  // Accept JWTs from either the main app or the invite/link app
  const audiences = [c.env.CF_ACCESS_AUDIENCE, c.env.CF_ACCESS_INVITE_AUDIENCE].filter(Boolean);
  if (cfJwt && c.env.CF_ACCESS_TEAM_DOMAIN && audiences.length > 0) {
    const jwks = getJWKS(c.env.CF_ACCESS_TEAM_DOMAIN);

    // Try each audience — the JWT will match whichever CF Access app issued it
    for (const aud of audiences) {
      try {
        const { payload } = await jwtVerify(cfJwt, jwks, {
          issuer: `https://${c.env.CF_ACCESS_TEAM_DOMAIN}`,
          audience: aud,
        });

        const email = payload.email as string | undefined;
        if (!email) {
          console.log(`[jwt-only] no email in JWT for aud=${aud}`);
          continue;
        }

        const isInviteAud = aud === c.env.CF_ACCESS_INVITE_AUDIENCE;
        const name = (payload.name as string | undefined) || email.split("@")[0];
        console.log(`[jwt-only] verified email=${email} aud=${isInviteAud ? "invite" : "main"} invite=${isInviteFlow} link=${isLinkFlow}`);
        c.set("cfIdentity", { email, name });

        // Also resolve user if they exist
        const existing = await findUserByEmail(db, email);
        console.log(`[jwt-only] existingUser=${!!existing}`);
        if (existing) {
          c.set("user", { ...existing, channel: "web", clientId: null, clientName: null, requestId });
        }

        return next();
      } catch (err: any) {
        console.log(`[jwt-only] aud=${aud} failed: ${err.message}`);
      }
    }
    console.log("[jwt-only] all audiences failed, returning 401");
    return c.json({ error: "Unauthorized" }, 401);
  }

  // Dev-only bypass
  if (c.env.DEV_MODE) {
    const devEmail = c.req.header("X-Dev-User-Email");
    if (devEmail) {
      console.log(`[jwt-only] dev bypass email=${devEmail}`);
      const name = devEmail.split("@")[0];
      c.set("cfIdentity", { email: devEmail, name });

      const existing = await findUserByEmail(db, devEmail);
      if (existing) {
        c.set("user", { ...existing, channel: "dev", clientId: null, clientName: null, requestId });
      }

      return next();
    }
  }

  console.log("[jwt-only] no JWT found, returning 401");
  return c.json({ error: "Unauthorized" }, 401);
});
