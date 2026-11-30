# Technical Design Document: Device Sessions

Companion to `specs/DEVICE_SESSION_FDD.md`. The FDD states what the feature does. This document states how it will be built.

Code facts below were checked against the repository on 2026-11-28 (`main` at `d366376`). Unlike `specs/PWA_TDD.md`, nothing here was tried in a spike. Section 14 and FDD 12 list what has to be confirmed before the build.

The web parts assume the modules of `specs/PWA_TDD.md` exist (`INSTALLED`, `flags.ts`, `ApiError`, `connection.ts`, `session.ts`). Section 4 does not: the hosting change is built first, before the offline PWA (FDD 9).

## 1. Summary

The Worker gains a second entrance, `/api/device/*`, which Cloudflare Access lets through. The fetch wrapper in `api/src/index.ts` strips that prefix, checks the path against an allow-list and marks the request. `authMiddleware` then takes one of two branches: on the Access entrance it does exactly what it does today, and on the device entrance it accepts only a session cookie. Routes are not duplicated.

A new D1 table, `device_sessions`, holds one row per device with SHA-256 hashes of two random secrets: a device token and a session. Enrollment (`POST /api/auth/device`, Access entrance) creates the row and sets both as `HttpOnly` cookies. Exchange (`POST /api/device/session/exchange`) replaces both with one conditional `UPDATE`. A session lasts 24 hours. A device expires 30 days after `last_seen_at`, which any authenticated request moves forward, and at an absolute limit.

The app's files leave Access. Sign-in becomes a navigation to `GET /api/auth/login?next=`, which is behind Access and redirects back.

In the web app, `request()` picks the entrance, and on a `401` from the device entrance it exchanges once and repeats the request. `resolveIdentity()` replaces `account.getMe` as the identity source for `startSession`. The device list is two sections, on the Account and Admin pages.

No new package and no new secret.

## 2. Dependencies and Settings

No new packages. `hono/cookie`, `jose`, Drizzle and the workerd test pool are already in `api/`.

New entries in `api/wrangler.toml`:

```toml
[vars]
DEVICE_SESSIONS = ""             # "on" enables the feature; anything else leaves it inert
DEVICE_SESSION_TTL_HOURS = "24"
DEVICE_IDLE_DAYS = "30"
DEVICE_MAX_AGE_DAYS = "180"      # "0" turns the absolute limit off

[[unsafe.bindings]]
name = "SESSION_RATE_LIMITER"
type = "ratelimit"
namespace_id = "1004"
simple = { limit = 30, period = 60 }
```

`Env["Bindings"]` gains `DEVICE_SESSIONS?`, the three duration strings and `SESSION_RATE_LIMITER?: RateLimiter`. The durations are read through one function that falls back to the defaults above on a missing or non-numeric value.

## 3. Module Layout

```
api/src/
  index.ts                   fetch wrapper: device prefix, allow-list, x-trips-mount
  db/index.ts                Channel + "device_session"; Env additions
  db/schema.ts               + deviceSessions
  lib/mount.ts               mountOf(c), requireMount(m)                          (new)
  lib/sessionCookies.ts      cookie names, set, clear                             (new)
  middleware/auth.ts         authMiddleware branches on the mount; deviceAuth
  middleware/rateLimit.ts    + sessionRateLimit
  middleware/sameOrigin.ts   client header and Origin check                       (new)
  services/deviceSessions.ts enroll, exchange, authenticate, revoke, list         (new)
  services/audit.ts          EntityType + "device_session", snapshot columns, label
  schemas/audit.ts           CHANNEL_SET + device_session
  schemas/device.ts          DeviceSchema                                         (new)
  routes/auth.ts             GET /login, POST /device, GET+DELETE /me/devices
  routes/session.ts          POST /exchange, POST /logout                         (new)
  routes/admin.ts            GET /devices, DELETE /devices/{deviceId}
api/drizzle/
  0013_device_sessions.sql
api/test/
  services.deviceSessions.test.ts, device.routes.test.ts, device.mount.test.ts,
  device.security.test.ts, auth.login.test.ts, + cases in audit and openapi tests
web/
  vite.config.ts             dev proxy keeps the /api prefix
  src/lib/
    api.ts                   entrance selection, client header, exchange-and-retry
    deviceSession.ts         currentMount, resolveIdentity, exchange, enroll, endDevice (new)
    signIn.ts                signIn(next)                                         (new)
    auth.tsx                 getMe: resolveIdentity; endDevice in sign-out
    auditText.ts             channel label, entity noun
    types.ts                 Device, AdminDevice; AuditLiveChannel + device_session
    offline/flags.ts         + device_enrolled
    offline/session.ts       endSession takes endDevice
  src/components/
    DevicesSection.tsx                                                            (new)
  src/pages/
    Account.tsx, Admin.tsx   device sections
  test/
    deviceSession.test.ts, + cases in api.test.ts and session.test.ts
```

## 4. Hosting Change

This section is FDD 5.1 and can ship before everything else.

### 4.1 Cloudflare Access

Dashboard changes, in this order so nothing is exposed early:

1. Deploy the Worker with `GET /auth/login` (4.2) and the web app with `signIn()` (4.3). While the "Trips" application still covers the hostname, both are inert: the page load itself still triggers the login.
2. Change the "Trips" application's domain from `<host>` to `<host>/api/*`.

*Amended 2026-11-29 (after Checkpoint A).* When Access has no page to return to after a login, it sends the browser to the application's domain as written: `https://<host>/api/*`. That happens after the login Access offers following sign-out, from the App Launcher, and from an expired login link. The Worker had no such route and answered `404`. It now answers `GET /api/*` (that literal path) with `302` to `/` (`api/src/index.ts`). Sign-out avoids the case: it goes to `/cdn-cgi/access/logout?returnTo=<origin>/`, so the browser comes back to the app and the next login starts from `signIn()`. Access accepts a `returnTo` on the application's hostname and answers `400` for any other site (checked on the live endpoint).

`/api/mcp` stays under "Trips" with its Service Auth policy. The Eval and Invites & Linking applications are untouched.

### 4.2 `GET /auth/login`

In `api/src/routes/auth.ts`, a plain handler (not in the OpenAPI document):

```ts
app.get("/login", (c) => {
  c.header("Cache-Control", "no-store");
  return c.redirect(safeNext(c.req.query("next")), 302);
});

/** A path on this app, or "/". Never another origin, never back into the API. */
export function safeNext(raw: string | undefined): string;
```

`safeNext` returns `/` unless `raw` starts with `/`, is at most 512 characters, contains no control character, and its path (the part before `?` or `#`, without trailing spaces) has no backslash, no `//`, no `%`, no `.` or `..` segment, and is neither `/api` nor under `/api/`. Query and fragment are not restricted.

*Amended 2026-11-28 (PWA swarm, Gate 0).* The first rule only refused `/api/` as written. A browser or Cloudflare's URL normalisation turns `/api\x`, `/./api/x`, `/x/../api/x` and `/%61pi/x` into `/api/...`, so the path is now required to mean the same thing to the Worker, the browser and the edge. The value returned is always `raw` itself, never a re-serialised URL: `/.//host` parses to a path of `//host`.

The handler needs no middleware. In production Access has already required a session before the request arrives, and the handler reveals nothing. When device sessions are built it is limited to the Access entrance (`requireMount("access")`, 7.2). Until then the API has one entrance and the handler has no guard.

### 4.3 Web

`web/src/lib/signIn.ts`:

```ts
/** Sends the browser through the Access login and back to `next`. */
export function signIn(next: string = location.pathname + location.search): void {
  window.location.assign(`/api/auth/login?next=${encodeURIComponent(next)}`);
}
```

The service worker does not handle `/api/*`, so this navigation goes to the network untouched.

The hosting change is built before the offline PWA, so at this point the app has no banner and no connection states. Two small changes carry it:

- `request()` in `api.ts` throws `ApiError` (`specs/PWA_TDD.md` 5) with kind `access_redirect` for an opaque redirect and kind `http` for a status, in place of the plain `Error`. The messages stay as they are, so no page changes. The other kinds and the outcome reporting arrive with the offline build.
- `AuthProvider`: when `GET /auth/me` at start fails with `access_redirect`, it calls `signIn()`. A timestamp in `sessionStorage` allows one attempt in 5 minutes, so a login that is closed or fails leaves the page on its "Authenticating..." line and does not loop. A `401`, which means Access accepted a user the app does not know, never triggers it. *Amended 2026-11-30:* nor does the invite page (`/invite/<token>`). The sign-in address belongs to the main "Trips" application, which does not admit an invitee who is not a user yet, so the invite page signs in through the "Invites & Linking" application instead (`specs/PWA_TDD.md` 10.4).

  *Amended 2026-11-28 (PWA swarm, Gate 0).* A successful `GET /auth/me` clears the timestamp. Without that, signing out and returning within 5 minutes left the page on "Authenticating...". From the installable shell on (PWA swarm, Gate 1) the timestamp is in `localStorage`, for the reason given in `specs/PWA_TDD.md` 10.4.

The offline build then replaces the second point with `claimAutoSignIn` and the "Sign in" buttons (`specs/PWA_TDD.md` 10.2, 10.4).

`web/vite.config.ts`: the dev proxy drops its `rewrite`, so local requests keep the `/api` prefix. The Worker already strips it (`api/src/index.ts`), and cookie paths then mean the same thing locally and in production.

## 5. Data Model

Added to `api/src/db/schema.ts`:

```ts
export const deviceSessions = sqliteTable(
  "device_sessions",
  {
    id: text("id").primaryKey(),
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    label: text("label").notNull(),
    tokenHash: text("token_hash").notNull().unique(),
    prevTokenHash: text("prev_token_hash"),
    prevTokenRetired: integer("prev_token_retired", { mode: "boolean" }).notNull().default(false),
    sessionHash: text("session_hash").notNull().unique(),
    sessionExpiresAt: text("session_expires_at").notNull(),
    createdAt: text("created_at").notNull(),
    lastSeenAt: text("last_seen_at").notNull(),
    maxExpiresAt: text("max_expires_at"), // null when the absolute limit is off
    revokedAt: text("revoked_at"),
    revokedReason: text("revoked_reason"),
  },
  (t) => [
    index("device_sessions_user").on(t.userId),
    index("device_sessions_prev").on(t.prevTokenHash),
  ]
);
```

- Times are ISO 8601 UTC strings, as everywhere in the schema, so they compare as text.
- The foreign key cascades. Deleting a user, which a merge also does, deletes that user's devices.
- `revokedReason` is one of `signed_out`, `user`, `admin`, `idle`, `max_age`, `reuse_detected`, `limit`.
- Migration `api/drizzle/0013_device_sessions.sql` is generated with `npm run db:generate`. It is a `CREATE TABLE` and two indexes, safe to apply before the code.
- The test harness wipes every table before each test (`api/test/helpers/db.ts`), so this one needs no change there.

## 6. Device Session Service

`api/src/services/deviceSessions.ts`. Everything that touches `device_sessions` is here.

```ts
export interface DeviceSessionConfig {
  sessionTtlMs: number;
  idleMs: number;
  maxAgeMs: number | null;
}
/** null when DEVICE_SESSIONS is not "on". */
export function deviceSessionConfig(env: Env["Bindings"]): DeviceSessionConfig | null;

export const MAX_DEVICES_PER_USER = 20;
export const TOUCH_INTERVAL_MS = 60 * 60_000;
export const PURGE_AFTER_MS = 30 * 24 * 60 * 60_000;

export type RevokeReason =
  | "signed_out" | "user" | "admin" | "idle" | "max_age" | "reuse_detected" | "limit";

export interface IssuedCredentials {
  deviceId: string;
  deviceToken: string;
  sessionToken: string;
  sessionExpiresAt: string;
}
export type ExchangeResult =
  | { ok: true; credentials: IssuedCredentials }
  | { ok: false; reason: "invalid" | "conflict" };

export interface DeviceView {
  id: string;
  label: string;
  createdAt: string;
  lastSeenAt: string;
  /** The earlier of lastSeenAt + idle and maxExpiresAt. */
  expiresAt: string;
  current: boolean;
}

export function newToken(): string;                     // 32 random bytes, base64url
export function sha256Hex(value: string): Promise<string>;
export function deviceLabel(userAgent: string | null): string;

export function enrollDevice(db: Db, actor: Actor, userAgent: string | null, cfg: DeviceSessionConfig, now: Date): Promise<IssuedCredentials>;
export function exchangeDeviceToken(db: Db, presented: string, cfg: DeviceSessionConfig, now: Date, requestId: string | null): Promise<ExchangeResult>;
export function authenticateSession(db: Db, sessionToken: string, cfg: DeviceSessionConfig, now: Date, requestId: string | null): Promise<Actor | null>;
export function endByCredentials(db: Db, tokens: { deviceToken?: string; sessionToken?: string }, now: Date, requestId: string | null): Promise<void>;
export function revokeDevice(db: Db, actor: Actor, deviceId: string, now: Date): Promise<void>;
export function listDevices(db: Db, userId: string, currentDeviceId: string | null, cfg: DeviceSessionConfig, now: Date): Promise<DeviceView[]>;
export function listAllDevices(db: Db, actor: Actor, cfg: DeviceSessionConfig, now: Date): Promise<Array<DeviceView & { userId: string; userName: string; userEmail: string }>>;
```

Secrets are 256 random bits, so a plain SHA-256 is the right stored form. A slow password hash would add nothing.

A row is **expired** at `now` when `lastSeenAt + idleMs <= now`, or `maxExpiresAt` is set and `<= now`. A row is **active** when it is neither revoked nor expired.

### 6.1 Enroll

1. `actor.channel` must be `web` or `dev`. Anything else is `ServiceError("forbidden")`: a service token must not mint a device.
2. Delete this user's rows that were revoked, or expired, more than `PURGE_AFTER_MS` ago.
3. If the user has `MAX_DEVICES_PER_USER` active rows, revoke the one with the oldest `lastSeenAt`, reason `limit`.
4. Create two tokens. Insert the row with their hashes, `lastSeenAt = createdAt = now`, `sessionExpiresAt = now + sessionTtlMs`, `maxExpiresAt = now + maxAgeMs` or null, and `label = deviceLabel(userAgent)`.
5. The insert and its audit statement go in one `db.batch`, as every audited write does (`specs/AUDIT_TDD.md` 7.1).

`deviceLabel` picks a platform (iPhone, iPad, Android, Mac, Windows, Linux, Unknown device) and a browser (Safari, Chrome, Edge, Firefox, Browser) from the `User-Agent` and joins them with a comma. The raw header is not stored.

### 6.2 Exchange

```
h = sha256(presented)
row = the row where token_hash = h or prev_token_hash = h
```

| Case | Action | Result |
|---|---|---|
| No row, or the row is revoked | | `invalid` |
| `prev_token_hash = h` and `prev_token_retired` | Revoke, reason `reuse_detected` | `invalid` |
| The row is expired | Revoke, reason `idle` or `max_age` | `invalid` |
| `token_hash = h` | Rotate (A) | new credentials |
| `prev_token_hash = h`, not retired | Rotate (B). The reply to the last exchange never arrived. | new credentials |

Both rotations create a new device token and a new session, and are one conditional statement:

```sql
-- (A)
UPDATE device_sessions
SET prev_token_hash = token_hash, prev_token_retired = 0,
    token_hash = :newTokenHash, session_hash = :newSessionHash,
    session_expires_at = :sessionExpiresAt, last_seen_at = :now
WHERE id = :id AND token_hash = :h AND revoked_at IS NULL
RETURNING id;

-- (B)
UPDATE device_sessions
SET token_hash = :newTokenHash, session_hash = :newSessionHash,
    session_expires_at = :sessionExpiresAt, last_seen_at = :now
WHERE id = :id AND prev_token_hash = :h AND prev_token_retired = 0 AND revoked_at IS NULL
RETURNING id;
```

If the statement changes no row, another request rotated first. The result is `conflict`, and nothing is issued. D1 has no interactive transaction. The `WHERE` on the hash is what makes two concurrent exchanges safe: only one can match.

An exchange always replaces `session_hash`, so the previous session stops working in the same statement.

### 6.3 Authenticate a session

One query joins `device_sessions` to `users` on `session_hash = sha256(sessionToken)`.

- No row, a revoked row, or `sessionExpiresAt <= now`: `null`.
- An expired row: revoke with the reason, `null`.
- Otherwise the `Actor`: the user's `id`, `email`, `name`, `role`, with `channel: "device_session"`, `clientId: row.id`, `clientName: row.label` and the request id.

One write follows, and only when needed:

```sql
UPDATE device_sessions
SET last_seen_at = :now, prev_token_retired = 1
WHERE id = :id AND revoked_at IS NULL
```

It runs when `lastSeenAt` is more than `TOUCH_INTERVAL_MS` old, or when `prevTokenHash` is set and not yet retired. The second condition is the device showing that it received the new pair: from then on the previous token is retired, and presenting it is reuse (6.2). In practice that is one write right after each exchange and at most one an hour after that.

The user's role and existence come from the join on every request, so a role change or a removal acts at once, as with the Access entrance.

### 6.4 End, revoke, list

- `endByCredentials` finds the row by either hash and revokes it with reason `signed_out`. A missing or already revoked row is not an error.
- `revokeDevice`: an admin may revoke any device (`admin`). Anyone else only their own (`user`). A device of another user is `ServiceError("not_found")`, so its existence is not revealed.
- Every revocation is `UPDATE ... SET revoked_at, revoked_reason WHERE id = ? AND revoked_at IS NULL` batched with its audit statement.
- `listDevices` returns the user's active rows, newest activity first. `listAllDevices` checks `isAdmin` in the service.

## 7. Entrances and Middleware

### 7.1 The fetch wrapper

`api/src/index.ts`, replacing the prefix handling in the default export:

```ts
const DEVICE_PREFIX = "/api/device";
/** What the device entrance can reach, as paths after the prefix. */
const DEVICE_ALLOWED: readonly RegExp[] = [
  /^\/session\/(exchange|logout)$/,
  /^\/trips(\/|$)/,
  /^\/admin(\/|$)/,
  /^\/auth\/me(\/|$)/,
  /^\/auth\/users$/,
];

const headers = new Headers(request.headers);
headers.delete("x-trips-mount");
if (url.pathname === DEVICE_PREFIX || url.pathname.startsWith(`${DEVICE_PREFIX}/`)) {
  const inner = url.pathname.slice(DEVICE_PREFIX.length) || "/";
  if (!deviceSessionConfig(bindings) || !DEVICE_ALLOWED.some((re) => re.test(inner))) {
    return new Response("Not found", { status: 404 });
  }
  url.pathname = inner;
  headers.set("x-trips-mount", "device");
} else if (url.pathname.startsWith("/api/") || url.pathname === "/api") {
  url.pathname = url.pathname.slice(4) || "/";
}
request = new Request(url, new Request(request, { headers }));
```

- A client cannot choose its entrance: its own `x-trips-mount` header is removed before the wrapper sets the real one.
- The device prefix is tested first, because `/api/device/...` also starts with `/api/`.
- With the feature off, the whole device entrance answers `404` before any route runs.
- `/eval/*`, `/auth/invite/*`, `/auth/link*`, `/auth/login`, `/auth/device`, `/mcp`, `/docs` and `/openapi.json` are not in the list, so they cannot be reached through the Bypass.
- The MCP hostname branch above this code is unchanged.

### 7.2 `mountOf` and `requireMount`

`api/src/lib/mount.ts`:

```ts
export type Mount = "access" | "device";
export function mountOf(c: Context<Env>): Mount;       // "device" only when x-trips-mount is "device"
export function requireMount(m: Mount): MiddlewareHandler<Env>; // 404 on the other entrance
```

`requireMount("device")` guards `/session/*`. `requireMount("access")` guards `/auth/login` and `/auth/device`. The allow-list already keeps the device entrance away from those two. The guard is the second lock.

### 7.3 `authMiddleware`

```ts
export const authMiddleware = createMiddleware<Env>(async (c, next) => {
  if (mountOf(c) === "device") return deviceAuth(c, next);
  // ...the existing body, unchanged...
});
```

`deviceAuth`:

1. `sameOrigin` check (7.4). Failure: `403`.
2. Read the session cookie (8.1). Missing: `401`.
3. `authenticateSession`. `null`: `401 { error: "Unauthorized" }`.
4. `c.set("user", actor)` and `next()`.

It never reads `Cf-Access-Jwt-Assertion`, the `CF_Authorization` cookie or `X-Dev-User-Email`. The existing branch never reads the session cookie. `requireAdmin` and `requireTripEditor` run after it as today and need no change: they read `c.get("user")`.

`Channel` in `api/src/db/index.ts` gains `"device_session"`. `CHANNEL_SET` in `api/src/schemas/audit.ts` is typed `Record<Channel, true>`, so the compiler points at it.

### 7.4 Same-origin check

`api/src/middleware/sameOrigin.ts`, used by `deviceAuth`, by `/session/*` and by `POST /auth/device`:

- The request must carry `X-Trips-Client: pwa`. A cross-site page cannot add a custom header without a preflight, and the header is deliberately not in the CORS `allowHeaders` list in `index.ts`.
- For methods other than `GET` and `HEAD`, an `Origin` header must be present and equal to the request URL's origin, to `WEB_APP_ORIGIN`, or, with `DEV_MODE`, to `http://localhost:5173`.

`SameSite=Strict` on the cookies is the main defense. This is the second.

## 8. Routes

### 8.1 Cookies

`api/src/lib/sessionCookies.ts`:

```ts
export const SESSION_COOKIE_PATH = "/api/device";
export const DEVICE_COOKIE_PATH = "/api/device/session";
export function cookieNames(url: URL): { session: string; device: string; secure: boolean };
export function setSessionCookies(c: Context<Env>, creds: IssuedCredentials, cfg: DeviceSessionConfig): void;
export function clearSessionCookies(c: Context<Env>): void;
```

| | Session | Device token |
|---|---|---|
| Name over `https:` | `__Secure-trips_session` | `__Secure-trips_device` |
| Name over `http:` (local dev) | `trips_session` | `trips_device` |
| Attributes | `HttpOnly; SameSite=Strict`, and `Secure` over `https:` | the same |
| `Path` | `/api/device` | `/api/device/session` |
| `Max-Age` | `sessionTtlMs` | `idleMs + sessionTtlMs` |

- The paths are the public ones. The Worker sees the request after the prefix is stripped, so they are constants, not derived from `c.req.path`.
- The device cookie's `Max-Age` exceeds the idle limit by one session length, because activity during a session moves the server's deadline without touching the cookie. The server decides expiry. The cookie only has to outlive it.
- The names depend on the scheme, not on `DEV_MODE`, so the tests, which run with `DEV_MODE` on an `https:` origin, exercise the production attributes.
- `__Host-` is not used because it forbids a `Path`, and limiting where the device token travels matters more.

### 8.2 Session routes

`api/src/routes/session.ts`, mounted at `/session` with `requireMount("device")`, `sameOrigin` and `sessionRateLimit`. Plain handlers, not in the OpenAPI document.

| Route | Reads | Does | Answers |
|---|---|---|---|
| `POST /session/exchange` | Device cookie | `exchangeDeviceToken` | `200 { sessionExpiresAt }` with both cookies. `invalid`: `401`, both cookies cleared. `conflict`: `409`, cookies untouched. |
| `POST /session/logout` | Either cookie | `endByCredentials` | `204`, both cookies cleared. Also `204` when there was nothing to end. |

Both set `Cache-Control: no-store`.

### 8.3 Enrollment

`POST /auth/device` in `routes/auth.ts`: `requireMount("access")`, `sameOrigin`, `sessionRateLimit`, `authMiddleware`.

- Feature off: `404`.
- Otherwise `enrollDevice`, both cookies, `201 { id, label, sessionExpiresAt }`.

### 8.4 Device list

Registered with `createRoute`, so they are in the OpenAPI document and its snapshot.

| Route | Entrance | Answers |
|---|---|---|
| `GET /auth/me/devices` | Both | `DeviceView[]`. `current` is true for the device whose session made the request. `[]` when the feature is off. |
| `DELETE /auth/me/devices/{deviceId}` | Both | `204`. `404` for a device that is not the caller's. |
| `GET /admin/devices` | Both | All active devices with `userId`, `userName`, `userEmail`. |
| `DELETE /admin/devices/{deviceId}` | Both | `204`. |

These sit under `/auth/me/*` and `/admin/*`, which already have `authMiddleware` and, for admin, `requireAdmin`.

### 8.5 Rate limit

`sessionRateLimit` in `middleware/rateLimit.ts` follows `evalRateLimit`: keyed on `cf-connecting-ip`, `429` on refusal, a no-op without the binding.

## 9. Audit

- `EntityType` and `ENTITY_TYPES` in `services/audit.ts` gain `"device_session"`. `SNAPSHOT_COLUMNS.device_session` is `["id", "userId", "label", "createdAt", "lastSeenAt"]`. No hash column is on the list. `labelFor` returns the `label`.
- Events, all with `tripId` null:

| Event | Actor | `metadata` |
|---|---|---|
| `device_session.create` | The enrolling user, channel `web` | |
| `device_session.revoke` by sign-out or from a list | The caller | `{ reason }` |
| `device_session.revoke` by the system (`idle`, `max_age`, `reuse_detected`, `limit`) | The device's user, channel `device_session`, `clientId` the device id | `{ reason }` |

- Exchanges are not events. `last_seen_at` is the record of use.
- Trip changes made through a device carry `channel = "device_session"` and `clientId = <device id>` with no further work, because the `Actor` carries them.
- Web: `AuditLiveChannel` in `types.ts` and `CHANNEL_LABELS` in `auditText.ts` gain `device_session` ("Installed app"). It is not added to `CLIENT_CHANNELS`, so no "via" suffix appears: the person acted themselves. `auditText.ts` gets the noun "device" for the entity type. The Admin audit filter lists the new channel.

## 10. Web

### 10.1 Flag

`flags.ts` gains `device_enrolled` (`"1"`). It is the app's only knowledge of its device, since the cookies are invisible to it. It is set after a successful enrollment and removed on sign-out, on a refused exchange, and when the device entrance answers `404`.

### 10.2 `request()`

```ts
type Mount = "access" | "device";
interface RequestOptions { mount?: Mount; noExchange?: boolean }
async function request<T>(path: string, init?: RequestInit, opts?: RequestOptions): Promise<T>;
```

- The base is `/api/device` for `device` and `/api` for `access`. The default is `currentMount()` (10.3).
- On the device entrance the header `X-Trips-Client: pwa` is added.
- **`401` on the device entrance**, unless `noExchange`: call `exchange()`. If it returns true, repeat the request once with `noExchange`. If not, remove `device_enrolled`, `reportOutcome("signin")` and throw `ApiError("access_redirect", "Unauthorized")`, the same error an Access redirect produces. Everything downstream (`specs/PWA_TDD.md` 9 to 11) then behaves as for an expired Access session.
- **`404` on the device entrance for a path in the allow-list** means the feature was switched off. Remove `device_enrolled` and repeat the request on the Access entrance.
- The existing outcome table (`specs/PWA_TDD.md` 5) applies to both entrances otherwise.

### 10.3 `deviceSession.ts`

```ts
export function currentMount(): Mount;                 // "device" when INSTALLED and device_enrolled
export function resolveIdentity(): Promise<MeResponse>;
/** True when a new session is in place. Single-flight, and one at a time across windows. */
export function exchange(): Promise<boolean>;
export function enroll(): Promise<boolean>;
export function endDevice(): Promise<void>;
```

`resolveIdentity` is what `AuthProvider` passes to `startSession` as `getMe`:

1. If `currentMount()` is `device`: `GET /api/device/auth/me`. Success returns. A sign-in error falls through to 2, with the flag already removed by `request()`. Any other error is thrown, so no connection is still `offline`.
2. `GET /api/auth/me` on the Access entrance. Errors are thrown as today: an Access redirect is `signin_needed`.
3. On success, when `INSTALLED`: `enroll()`. If it succeeds the flag is set and later requests use the device entrance. Its failure is not an error: the app carries on with the Access session.

In a tab, steps 1 and 3 never run.

`exchange`:

- One promise per page. Across windows it runs inside `navigator.locks.request("trips-device-exchange", ...)` where that exists.
- `POST /api/device/session/exchange` with `noExchange`. `200`: true.
- `409`: another window exchanged first. True, so the caller repeats its request with the cookies that window received.
- `401`: false.
- A network error is thrown. A lost connection must not look like a refused device.

`enroll`: `POST /api/auth/device` on the Access entrance with the client header. `201`: true. `404` (feature off), `403` or `429`: false.

`endDevice`: `POST /api/device/session/logout`, removes the flag. It resolves on any HTTP answer and rejects only when there is no connection.

### 10.4 Sign-out

`endSession` in `offline/session.ts` (`specs/PWA_TDD.md` 10.1) takes `endDevice` in its deps and becomes:

1. Wipe, by the existing rule.
2. `endDevice()`. If it rejects, there is no connection: set `offline_signout_pending`, return `signed_out`.
3. Return `logout_redirect`.

The separate connectivity check with `getMe` goes away. The sign-out call is the check, and because the device entrance is a Bypass, any HTTP answer proves there is a connection.

A pending sign-out at the next start (`startSession` step 1) runs the same step 2 before the redirect.

Both the tab and the installed app call `endDevice()`. On Android and desktop Chrome that is what makes a sign-out in a tab end the installed app's device (FDD 5.6). The same call is added where a tab wipes the store because a different user signed in (`startSession` step 4).

### 10.5 Device lists

- `types.ts`: `Device` mirrors `DeviceView`. `AdminDevice` adds the three user fields.
- `api.ts`: `account.listDevices()`, `account.revokeDevice(id)`, `admin.listDevices()`, `admin.revokeDevice(id)`.
- `DevicesSection.tsx` takes a loader and a revoke function and renders the table: label, signed in, last active, "This device", "Sign out" with the inline confirm the Connected apps table uses. It is placed after Connected apps on the Account page and on the Admin page, where it also shows the user.
- "Sign out" on the row marked "This device" runs the normal sign-out (`logout()` in `auth.tsx`), so the saved trips are wiped too.

## 11. Security Design

- **One credential per entrance.** `authMiddleware` branches before reading any credential (7.3). `device.mount.test.ts` proves each entrance ignores the other's.
- **The Bypass reaches only the allow-list** (7.1), and every path on it runs `deviceAuth` or is a session route that authenticates by cookie.
- **Secrets never leave the cookie.** `IssuedCredentials` is passed only to `setSessionCookies`. No route serializes it. `device.security.test.ts` scans every response body and every audit row for the literal tokens and their hashes.
- **Hashes only at rest.** The table has no column that can be replayed.
- **Atomic rotation** by the conditional `UPDATE` (6.2). No path issues two valid pairs for one presented token.
- **Reuse detection** covers one generation: the token replaced by the latest exchange. An older token matches no row and is simply refused.
- **Cross-site requests**: `SameSite=Strict`, the client header, the `Origin` check, and no CORS allowance for the header.
- **Enrollment cannot be triggered from outside.** It is a `POST` with the client header behind `authMiddleware`. The login redirect never enrolls.
- **No open redirect.** `safeNext` (4.2).
- **Service tokens** cannot enroll (6.1) and cannot reach the device entrance with their Access token (7.3).
- **Rate limits** on enrollment and exchange. Authenticated routes on the device entrance are limited by needing a valid session.
- **Logging.** The new code logs no cookie value. `authMiddleware`'s existing `console.log` lines are not copied into `deviceAuth`.

## 12. Testing

API tests run in workerd under the existing harness. `asUser(email)` authenticates through the `DEV_MODE` header on the Access entrance, which is how tests enroll. A small cookie jar helper in `api/test/helpers/device.ts` carries the two cookies to the device entrance and adds the client header and an `Origin`.

| File | Covers |
|---|---|
| `services.deviceSessions.test.ts` | Enroll stores hashes, not tokens. Exchange: normal rotation, previous token before and after retirement, idle on both sides of 30 days, absolute limit on and off, revoked row, unknown token, conflict when the row changed in between. Authenticate: valid, expired session, revoked, touch written once per hour, retirement of the previous token on first use. Limit of 20. Purge. Cascade on user delete. `deviceLabel` for the common user agents. |
| `device.routes.test.ts` | Enrollment `201` with both cookies and their attributes. Exchange `200`, `401` with cleared cookies, `409`. Logout. Lists and revokes for self, for admin, and `404` for another user's device. Feature off: `404` on enrollment, `[]` on lists. `429` from the limiter. |
| `device.mount.test.ts` | The device entrance with a valid `X-Dev-User-Email` and no cookie is `401`. The Access entrance with a valid session cookie and no dev header is `401`. A client-sent `x-trips-mount: device` on `/api/trips` changes nothing. `/api/device/eval/evaluate`, `/api/device/auth/invite/x`, `/api/device/auth/link/x`, `/api/device/auth/login`, `/api/device/auth/device`, `/api/device/mcp`, `/api/device/docs`, `/api/device/openapi.json` are `404`. `/api/session/exchange` is `404`. With the feature off every `/api/device/*` path is `404`. |
| `device.security.test.ts` | No token and no hash in any response body or any `audit_events` column, after enrollment, exchange, reuse detection and revocation. Missing client header `403`. Foreign `Origin` on a write `403`. A service-token actor cannot enroll. |
| `auth.login.test.ts` | `safeNext`: plain path, missing, `//host`, `/\host`, absolute URL, `/api/...`, control characters, over-long. |
| `audit.*.test.ts`, `openapi.test.ts` (extended) | The two device events with reasons. A trip write through a device has `channel = device_session` and the device id. The snapshot includes the four list routes and none of the session routes. |

Web tests (`web/test/`, Node, as in `specs/PWA_TDD.md` 13):

| File | Covers |
|---|---|
| `deviceSession.test.ts` | `resolveIdentity`: device success, device refused then Access success then enrollment, Access redirect, no connection at each step, tab never touches the device entrance. `exchange`: single flight, `409` is true, `401` is false, network error is thrown. |
| `api.test.ts` (extended) | Entrance and header selection. `401` on the device entrance: one exchange, one repeat, never a second. `404` falls back to the Access entrance and clears the flag. |
| `session.test.ts` (extended) | `endSession` with `endDevice` resolving and rejecting. The tab's wipe on a user switch calls `endDevice`. |

### 12.1 Acceptance mapping

One row per criterion in FDD 10.

| AC | Covered by | Status |
|---|---|---|
| 1 | Signed-out browser on production after the hosting change. Then a deep link. | Manual |
| 2 | `auth.login.test.ts` | Automated |
| 3 | Install, sign in, open Account. Sign in from a tab on another browser and check it adds no row. | Manual |
| 4 | `device.routes.test.ts`, `device.security.test.ts` | Automated |
| 5 | `device.routes.test.ts`; client side `api.test.ts` | Automated |
| 6 | Installed app, reopen the next day. Or set `DEVICE_SESSION_TTL_HOURS` low on a test deploy. | Manual |
| 7, 8, 9 | `services.deviceSessions.test.ts` | Automated |
| 10 | `services.deviceSessions.test.ts` | Automated |
| 11, 12, 13 | `device.routes.test.ts`, `services.deviceSessions.test.ts` | Automated |
| 14, 15 | `device.mount.test.ts` | Automated |
| 16, 17 | `device.routes.test.ts`, `device.security.test.ts` | Automated |
| 18 | Extended audit tests | Automated |
| 19 | Desktop Chrome with the app installed: sign out in a tab, open the app, check for the login and for an empty device list afterwards. | Manual |
| 20 | Deploy with `DEVICE_SESSIONS` empty, use the installed app. | Manual |
| 21 | Deploy, open the installed app a day later, compare the footer hash. | Manual |

## 13. Rollout

| Phase | Contents | Sections |
|---|---|---|
| 1 | Verify FDD 12 | |
| 2 | Hosting change: `GET /auth/login`, `signIn()`, `ApiError` for the redirect, dev proxy, then the Access change. Before the offline PWA. | 4 |
| 3 | After the offline PWA. API with `DEVICE_SESSIONS` empty: migration, service, wrapper, middleware, routes, audit, limiter, tests. Then the Bypass application for `<host>/api/device/*`. | 5 to 9, 11 |
| 4 | Web: `deviceSession.ts`, `request()`, sign-out. Set `DEVICE_SESSIONS = "on"`. | 10.1 to 10.4 |
| 5 | Device lists, README | 8.4, 10.5 |

- Phase 3 is invisible. With the feature off the device entrance is `404`, enrollment is `404`, and no client asks.
- The Bypass application is created after the phase 3 deploy, so the path never points at code that does not guard it.
- **Switching off.** Set `DEVICE_SESSIONS` to empty and deploy. The device entrance answers `404`, every installed app falls back to the Access entrance (10.2), and the rows stay for when it is switched on again.
- **Signing everyone out.** `UPDATE device_sessions SET revoked_at = <now>, revoked_reason = 'admin' WHERE revoked_at IS NULL` with `wrangler d1 execute`. Each device then needs one Access sign-in.
- **Behavior changes to announce** (README rollout notes): the app's files are public; sign-in is a redirect through `/api/auth/login`; the installed app stays signed in while it is used; a new channel appears in the audit history.

## 14. Open Items

1. **Nothing here has been run.** The conditional `UPDATE ... RETURNING` on D1, the cookie attributes through `hono/cookie`, and the header rewrite in the fetch wrapper should be the first things built, with their tests, before the rest.
2. **Browsers without Web Locks.** Two windows that exchange at the same moment can leave the browser holding the losing pair. The next request then fails and the user signs in once. The lock prevents it wherever the API exists.
3. **Key binding.** A key pair created on the device and marked non-extractable could sign each exchange, so that a copied cookie would be useless alone. Left out of this version (FDD 13).
4. **Writes on D1.** One row write per device per hour of use, plus one after each exchange. Negligible at this app's size. The interval is one constant.
5. **Device labels** come from the `User-Agent` and will be coarse. Letting the user rename a device is a possible addition.
6. **`CF_Authorization` on the device entrance.** The browser may still send the Access cookie to `/api/device/*`. It is ignored (7.3). FDD 12.2 confirms the Bypass forwards the request as is.
