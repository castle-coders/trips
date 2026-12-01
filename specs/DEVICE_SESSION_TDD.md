# Technical Design Document: Device Sessions

Companion to `specs/DEVICE_SESSION_FDD.md`. The FDD states what the feature does. This document states how it will be built.

Code facts below were checked against the repository on 2026-11-28 (`main` at `d366376`). Unlike `specs/PWA_TDD.md`, nothing here was tried in a spike. Section 14 and FDD 12 list what has to be confirmed before the build.

*Amended 2026-11-30 (device swarm, Phase 0).* The spike has run: `specs/DEVICE_SESSION_SPIKE_RESULTS.md`. Sections 2, 6 to 10 and 12 were amended from it and from the code on `main` at `fbeb7ad`, with dated notes in place. Still unproven: `changes()` and conditional `RETURNING` on production D1 (the chosen audit form does not depend on `changes()`), and cookies in the installed app on iOS and Android (FDD 12.3, 12.4), which the device probes of Phase 2 answer.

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

*Amended 2026-11-30 (device swarm, Phase 0, gap 10).* **The switch is not set by a commit.** `DEVICE_SESSIONS = ""` stays in `wrangler.toml` as the committed default (off). The deploy workflow (`.github/workflows/deploy-api.yml`) passes it with `--var DEVICE_SESSIONS:<value>` from a repository secret of the same name, as it does for the Stage 2 MCP variables. An unset or empty secret passes nothing, so the committed default applies and the feature is off. A secret with any value other than exactly `on` fails the deploy with a message, so a typo cannot leave the operator believing it is on. *Added the same day (design correctness review M7):* the workflow runs only on a push to `main` touching `api/**`, so it gains a `workflow_dispatch:` trigger. Switching on or off is then: set or clear the secret, then run "Deploy API" by hand from the Actions tab. The README gives the steps, including the sign-everyone-out statement before switching back on (13). The three durations stay committed defaults in `[vars]`. For local development the switch is set with `npm run dev -- --var DEVICE_SESSIONS:on`, or in the gitignored `api/.dev.vars.local` loaded with `--env-file .dev.vars --env-file .dev.vars.local`. Never in `api/.dev.vars`: that file is committed and the test pool reads it, so the switch would be on in every test file (spike item 5). `.dev.vars.example` documents both ways.

*Amended 2026-11-30 (spike items 3 and 5).* **Bounds on the durations.** `deviceSessionConfig` reads each duration as a whole number (`^\d+$` after trimming; an empty or blank value counts as missing, since `Number("")` is `0`) and falls back to the default when it is missing, not a whole number, or out of range: `DEVICE_SESSION_TTL_HOURS` 1 to 168, `DEVICE_IDLE_DAYS` 1 to 365, `DEVICE_MAX_AGE_DAYS` 0 to 3650 (0 is off). Hono's `setCookie` throws for a `Max-Age` above 400 days, and the device cookie lives for the idle limit plus one session (8.1), so the idle bound keeps it below that. **The rate limiter** is a fourth `[[unsafe.bindings]]` entry in `wrangler.toml` (namespace `1004`, confirmed to work in the test pool) and a line in `api/test/env.d.ts`.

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
    api.ts                   entrance selection, client header, exchange-and-retry,
                             account.resolveIdentity, account.getAccessMe (10.2, 10.3)
    deviceSession.ts         currentMount, exchange, enroll, endDevice, deviceIdle (new)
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
export function endByCredentials(db: Db, tokens: { deviceTokens: string[]; sessionTokens: string[] }, now: Date, requestId: string | null): Promise<void>;   // amended 2026-11-30, 6.4
export function revokeDevice(db: Db, actor: Actor, deviceId: string, scope: "self" | "admin", now: Date): Promise<void>;   // amended 2026-11-30, 6.4 (M4)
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

If the statement changes no row, another request rotated first. The result is `conflict`, and nothing is issued. *Confirmed 2026-11-30 (spike item 1, local D1):* through Drizzle, `.update(...).where(...).returning({ id: deviceSessions.id })` resolves to `[{ id }]` when the row matched and `[]` when it did not; the losing call of a race does not throw. `conflict` is `rows.length === 0`. D1 has no interactive transaction. The `WHERE` on the hash is what makes two concurrent exchanges safe: only one can match.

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

*Amended 2026-11-30 (design correctness review M6).* The statement also has `AND session_hash = :presentedSessionHash`. The decision to touch is made on a row read before the statement; if an exchange rotated in between, the touch must not retire the new `prev_token_hash` that the device never received (a lost exchange reply would then be ended as reuse). A touch that matches no row is not an error, and the request still proceeds with the actor already read (its session was valid when read).

It runs when `lastSeenAt` is more than `TOUCH_INTERVAL_MS` old, or when `prevTokenHash` is set and not yet retired. The second condition is the device showing that it received the new pair: from then on the previous token is retired, and presenting it is reuse (6.2). In practice that is one write right after each exchange and at most one an hour after that.

The user's role and existence come from the join on every request, so a role change or a removal acts at once, as with the Access entrance.

### 6.4 End, revoke, list

- `endByCredentials` finds the row by either hash and revokes it with reason `signed_out`. A missing or already revoked row is not an error.

  *Amended 2026-11-30 (Phase 1 line 3, from 7.3 L1):* the signature takes every value of each cookie name, `endByCredentials(db, tokens: { deviceTokens: string[]; sessionTokens: string[] }, now, requestId)`, and ends every active row any of them matches, so a duplicated or planted cookie cannot keep a sign-out from ending the real device.

  *Amended 2026-11-30 (design security review F3).* The row is matched by `token_hash = h OR prev_token_hash = h OR session_hash = hs`, where `h` and `hs` are the hashes of the device and session cookies when present. A sign-out that raced an exchange in another window carries the token the exchange just moved to `prev_token_hash`; ending is always the safe direction, so the previous token ends the device too. Retirement does not matter here.
- `revokeDevice`: an admin may revoke any device (`admin`). Anyone else only their own (`user`). A device of another user is `ServiceError("not_found")`, so its existence is not revealed.

  *Amended 2026-11-30 (design correctness review M4).* The signature is `revokeDevice(db, actor, deviceId, scope: "self" | "admin", now)`. `self` (the Account route) matches only `user_id = actor.id`, for admins too, with reason `user`; another user's device is `not_found`. `admin` (the Admin route) requires `isAdmin`, else `forbidden`, matches any device, reason `admin`. An unknown or already revoked id is `not_found` in both.
- *Added 2026-11-30 (L3).* The audit actor of every revocation: from a list, the caller (their channel). From `endByCredentials` (sign-out, which has no other actor) and the system reasons: the device's user, channel `device_session`, `clientId` the device id. `endByCredentials` reads the row's user in the same statement that finds the row. Enrollment's actor has channel `web`, or `dev` under `DEV_MODE`.
- Every revocation is `UPDATE ... SET revoked_at, revoked_reason WHERE id = ? AND revoked_at IS NULL` batched with its audit statement.

  *Amended 2026-11-30 (spike item 2, gap 12).* A plain `db.batch([update, auditInsert(...)])` writes the audit row even when the update matched nothing, so two racing revocations would write two records (FDD 10 criterion 18 says one). Every revocation, including the system ones inside exchange (6.2) and authenticate (6.3), is batched as `[conditional UPDATE, conditional audit INSERT]`. The insert comes from a new helper in `services/audit.ts`, `auditInsertIfRevoked(db, input)`, which builds the same row as `auditInsert` and writes it as `db.insert(auditEvents).select(sql\`select <the row's values, each bound with its column> where exists (select 1 from device_sessions where id = <entity id> and revoked_at is not null) and not exists (select 1 from audit_events where entity_type = 'device_session' and entity_id = <entity id> and action = 'revoke')\`)`. *Corrected the same day (design security review F8):* the `exists` subquery checks that **this** batch revoked the row, `id = <entity id> and revoked_at = <now> and revoked_reason = <reason>`, not only that it is revoked; otherwise a later revocation attempt on a row revoked without a record (the operator statement in 13) would write a record with the wrong actor and reason. The `not exists` removes the same-millisecond double that the state check alone allowed. It rests on two invariants: a device is revoked once, and `revoked_at` is never cleared. The `audit_events_entity_seq` index covers the second subquery. This form was chosen over `WHERE changes() > 0`, which also held locally, because it does not depend on how production D1 runs `changes()` inside a batch, which the spike could not check. A check on the new state alone (`revoked_at = :now`) is not safe: it wrote two rows when two revocations shared a millisecond. `db.run(sql\`...\`)` with parameters cannot be a batch item through Drizzle 0.45 on D1, hence the query builder. `seq` is `null` in the select (autoincrement). `scripts/check-audit-append-only.sh` allows the form (it blocks only `UPDATE` and `DELETE` on `audit_events`).
- `listDevices` returns the user's active rows, newest activity first. `listAllDevices` checks `isAdmin` in the service.

*Added 2026-11-30 (Phase 1 line 3, as built; QA tests these exact rules):*
- **Boundaries.**
  - Expired at `==` for both limits.
  - `sessionExpiresAt <= now` is refused.
  - The touch runs at strictly more than `TOUCH_INTERVAL_MS`.
  - The purge deletes rows revoked strictly more than `PURGE_AFTER_MS` ago, and rows whose idle or absolute expiry is strictly more than `PURGE_AFTER_MS` ago.
  - An unparseable timestamp counts as expired (fails closed).
- **Order.**
  - When both limits are passed, the reason is `idle`.
  - Exchange checks: revoked, then a retired previous token (`reuse_detected`), then expiry.
  - Authenticate checks: revoked, then device expiry (revoke, `null`), then session expiry (`null`, no revoke).
- **`listAllDevices.current`** is true for the row whose id is the actor's `clientId` when the actor's channel is `device_session`.
- **`endByCredentials`** drops empty values, de-duplicates, and looks hashes up in chunks of 30 per name. A header with many planted values then stays under D1's parameter limit and cannot push the real value out. With no values, it does not touch the database.
- **`revokeDevice`** throws `not_found` when its conditional `UPDATE ... RETURNING` matched nothing because a concurrent request revoked first.
- **The limit at enrollment** revokes the single oldest active row. Two enrollments racing at 20 can leave 21 active rows: accepted.
- **Rotation (B)** leaves `prev_token_hash` as it is (6.2). A token issued by an (A) rotation whose reply was lost, and then overwritten by (B), matches no row and is `invalid`, not `reuse_detected`.
- **Query errors** are rethrown as `Error("device session <op> failed: <name>: <cause message>")`, without the original attached.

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

*Amended 2026-11-30 (device swarm, Phase 0, gaps 5 and 13).* As built on `main`, the default export has two branches before the prefix handling: the MCP hostname, and `GET /api/*` (that literal path, or `/api/%2A`) answered with `302` to `/` (4.1). Both stay first and untouched; the device prefix handling replaces only the last `if`. The wrapper's own `404`s carry a header that says why, so the app can tell "switched off" from a route's `404`:

| Wrapper answer | Header |
|---|---|
| `404`, the switch is off | `X-Trips-Device: off` |
| `404`, the path is not on the allow-list | `X-Trips-Device: not-allowed` |

Both answers also set `Cache-Control: no-store`. No route sets this header.

*Amended 2026-11-30 (design security review F7, F13).*

- **Fail closed on a path Access may read differently.** Cloudflare Access matches the Bypass application against the path as the edge sees it; the Worker parses it with `new URL`. Before the prefix handling, the wrapper takes the raw path of `request.url` (the part between the authority and `?`), lowercases it, and percent-decodes `%2e`/`%2E` and `%2f`/`%2F` for this check only. If that starts with `/api/device` but the parsed `url.pathname` does not equal `/api/device` or start with `/api/device/` (exact case), the answer is the `not-allowed` `404`. So `/api/device/../openapi.json`, `/api/device/%2e%2e/docs` and `/api/Device/trips` never reach the Access entrance's routes. *(Security re-review N3.)* Repeated slashes in the raw path are collapsed to one before the prefix test, and a backslash counts as a slash, in case the edge does either before Access matches (`/api//device/../openapi.json`, `/api/device\..\openapi.json`). A raw `/api/devicex...` now starts with `/api/device`, so it answers the `not-allowed` `404` and never reaches the Access entrance: failing closed, and the mount test expects it. The same raw-path rule applies to the existing "Trips - Eval" Bypass prefix `/api/eval`: a raw path under it whose parsed path is not under `/api/eval/` answers `404`. The Checkpoint A probes on `<host>` include these with `curl --path-as-is`, plus `/api/Device/trips`, expecting an Access redirect or a `404`, never a `200`.
- **`x-trips-mount` is removed first**, before the MCP hostname branch, so no path of the Worker sees a client's own value.
- *As built (Phase 1 line 5), 2026-11-30:*
  - The raw-path check runs before the switch check, so a malformed `/api/device...` path answers `not-allowed` even when the feature is off.
  - The eval rule's `404` carries no marker.
  - `%5c` is folded to a slash like `%2f`.
  - The switched-off clearing lines are sent for `/api/device/session` itself and everything under it.
  - **Important for Checkpoint A:** workerd's `Request` normalizes `..` segments, so a plain test request for `/api/device/../openapi.json` reaches the Worker as `/api/openapi.json`. The rule only acts when the platform hands the Worker an unnormalized `request.url`. Tests show the rule by overriding `url`, and only the signed-out `curl --path-as-is` probes on `<host>` prove what the edge does.
- The `401` from `deviceAuth` is marked too (7.3): `X-Trips-Device: session`. The app reads it from a same-origin response, so no CORS exposure is needed. The CORS `exposeHeaders` list is not changed.

### 7.2 `mountOf` and `requireMount`

`api/src/lib/mount.ts`:

```ts
export type Mount = "access" | "device";
export function mountOf(c: Context<Env>): Mount;       // "device" only when x-trips-mount is "device"
export function requireMount(m: Mount): MiddlewareHandler<Env>; // 404 on the other entrance
```

`requireMount("device")` guards `/session/*`. `requireMount("access")` guards `/auth/login` and `/auth/device`. The allow-list already keeps the device entrance away from those two. The guard is the second lock.

*Amended 2026-11-30 (spike item 4).* For `/session/*` the guard is the only lock, not a second one: without it `/api/session/exchange` on the Access entrance reached the route (`200` in the spike). It is required, and `device.mount.test.ts` pins it.

*Amended 2026-11-30 (user decision on design security review F1 and F2).* **Step-up routes.** A device credential must not be able to create an identity or a credential that outlives the device. These routes are on allow-listed prefixes but take `requireMount("access")` on the route itself, so on the device entrance they answer `404` and need an Access sign-in:

| Route | File |
|---|---|
| `POST /auth/me/link-token`, `POST /auth/me/link-preview`, `POST /auth/me/link` | `routes/auth.ts:374, 424, 484` |
| `DELETE /auth/me/emails/{emailId}`, `PUT /auth/me/emails/{emailId}/primary` | `routes/auth.ts:579, 612` |
| `POST /admin/users`, `PUT /admin/users/{userId}`, `DELETE /admin/users/{userId}`, `POST /admin/users/merge` | `routes/admin.ts:90, 126, 163, 192` |
| `POST /admin/service-identities`, `DELETE /admin/service-identities/{identityId}` | `routes/admin.ts:320, 357` |
| `POST /admin/oauth-clients`, `DELETE /admin/oauth-clients/{clientId}` | `routes/admin.ts:500, 564` |
| `POST /trips/{tripId}/invites` | `routes/invites.ts:59` |

*Added 2026-11-30 (user decision on security re-review N2).* **Participant writes that link an account.** `POST /trips/{tripId}/participants` with a `userId` in the body, and `PUT /trips/{tripId}/participants/{participantId}` with a `userId` key in the body (any value, `null` included), answer `404` on the device entrance with a valid session. The check is in the two handlers, after validation, as `if (mountOf(c) === "device" && "userId" in body) return c.json({ error: "Not found" }, 404)`: it depends on the body, so it cannot be a route guard. Trip access follows `userId` only (a participant's `email` is shown, never matched to an account), so these are the only participant writes that grant lasting access. Adding or editing a participant without `userId` stays reachable. In the client, `participants.create` and `participants.update` pass `mount: "access"` and `stepUp: true` when `data` has a `userId` key, and `TripDetail.tsx` shows the step-up message there too. `device.mount.test.ts` covers both, with and without `userId`.

Every read under these prefixes stays reachable, and so do `PUT /auth/me` (the profile), `DELETE /auth/me/grants/{grantId}` and `DELETE /admin/grants/...` (revoking a grant only removes access), the device lists and revocations (8.4), and `DELETE /trips/{tripId}/invites/{inviteId}`. Prefix middleware (`app.use("/trips/*", authMiddleware)` and the admin equivalents) runs before a route's own middleware, so on the device entrance a caller without a valid session gets the gate's `401` first, and one with a valid session gets the guard's `404`. A `404` there is not exchanged and not repeated (10.2). *Corrected 2026-11-30 (security re-review N1).* **The guard is attached through Hono's router, never by comparing path strings.** Each step-up route gets it in its own definition: `createRoute({ ..., middleware: [requireMount("access")] })` (it runs before the validators), or the route-level middleware argument for a plain handler. The wrapper checks its allow-list on the raw path while Hono routes on the decoded one, so a string matcher would let `/api/device/auth/me/link%2Dtoken`, `/api/device/admin/%75sers`, `/api/device/admin/users/%6Derge` or `/api/device/trips/<id>/invite%73` through to the handler. `STEP_UP_ROUTES` in `lib/mount.ts` (method and path) is only the list `device.mount.test.ts` walks; the test also sends each route's percent-encoded forms like those above on the device entrance with a valid session and expects `404`, and checks on the Access entrance that each listed route answers (so a route missing its guard, or a guard on the wrong route, fails). `web/test/api.test.ts` checks that every client wrapper of these routes passes `stepUp` (10.2). The OpenAPI document is unchanged by the guard.

### 7.3 `authMiddleware`

```ts
export const authMiddleware = createMiddleware<Env>(async (c, next) => {
  if (mountOf(c) === "device") return deviceAuth(c, next);
  // ...the existing body, unchanged...
});
```

`deviceAuth`:

1. `sameOrigin` check (7.4). Failure: `403`.
2. Read the session cookie (8.1). Missing: `401`. *Amended 2026-11-30 (F13):* the `Cookie` header carrying the session cookie's name more than once is also `401` (a cookie planted by a sibling subdomain with a `Domain`). `POST /session/exchange` applies the same rule to both names. *Corrected the same day (security final review L1):* `POST /session/logout` does not refuse duplicates, or a cookie planted by a sibling subdomain (which host-only clearing lines cannot remove) would make every sign-out end nothing. It reads every value of both names from the raw `Cookie` header, ends every row any of them matches (token, previous token or session), clears the cookies and answers `204`. No limiter, the failed-auth limiter included, is ever called on logout.
3. `authenticateSession`. `null`: `401 { error: "Unauthorized" }`.
4. `c.set("user", actor)` and `next()`.

*Amended 2026-11-30 (design security review F11, F13).* Every `401` from `deviceAuth` carries `X-Trips-Device: session`, and the app exchanges only on a `401` with that header (10.2): a route-level `401` added later must never make a write repeat. A refusal in steps 2 and 3 also counts against a per-IP limiter (`DEVICE_AUTH_RATE_LIMITER`, a fifth `ratelimit` binding, namespace `1005`, `limit = 60, period = 60`). *Corrected the same day (security re-review N4):* the binding has no read-only check, so `limit()` is called only after a refusal; past the limit that refused request answers `429` instead of `401`. A request with a valid session never calls it. It does not save the read of the refused request, only makes a flood visible and slow to use; the app treats the `429` as `failed`, not refused. Without the binding it is a no-op, as the other limiters.

It never reads `Cf-Access-Jwt-Assertion`, the `CF_Authorization` cookie or `X-Dev-User-Email`. The existing branch never reads the session cookie. `requireAdmin` and `requireTripEditor` run after it as today and need no change: they read `c.get("user")`.

`Channel` in `api/src/db/index.ts` gains `"device_session"`. `CHANNEL_SET` in `api/src/schemas/audit.ts` is typed `Record<Channel, true>`, so the compiler points at it.

### 7.4 Same-origin check

`api/src/middleware/sameOrigin.ts`, used by `deviceAuth`, by `/session/*` and by `POST /auth/device`:

- The request must carry `X-Trips-Client: pwa`. A cross-site page cannot add a custom header without a preflight, and the header is deliberately not in the CORS `allowHeaders` list in `index.ts`.
- For methods other than `GET` and `HEAD`, an `Origin` header must be present and equal to the request URL's origin, to `WEB_APP_ORIGIN`, or, with `DEV_MODE`, to `http://localhost:5173`.

  *Amended 2026-11-30 (device swarm, Phase 0, gap 9, from spike item 6).* **The `DEV_MODE` exception is dropped.** Vite's proxy keeps `Host`, and `wrangler dev` then rewrites the request URL and every request header that contains the incoming host, `Origin` included, to the Worker's own origin. Through the proxy the page's `Origin` therefore equals the request URL's origin on any Vite port, and the first rule accepts it; a foreign `Origin` stays foreign. The rule is: an `Origin` equal to the request URL's origin, or to `WEB_APP_ORIGIN`. Nothing depends on `DEV_MODE`. A proxy in front of `wrangler dev` that changes `Host` (the replica's Access stand-in, for example) breaks this, so such a proxy must keep `Host`.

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
- *Added 2026-11-30 (F13).* No `Domain` attribute, so the cookies are host-only; a test asserts its absence.
- *Amended 2026-11-30 (Phase 1 security review L2).* **Both cookies have `Max-Age` = idle limit + session length.** The table's `sessionTtlMs` for the session cookie is replaced. The server's `session_expires_at` still decides when a session ends. A session cookie that stays present means a cookie planted with a `Domain` by a sibling subdomain always shows up as a duplicate name (refused, 7.3). Otherwise, after 24 hours the planted value would be the only one and would sign the app in as the attacker.

*Amended 2026-11-30 (spike item 3).* Three rules of `hono/cookie`:

- **`Max-Age` is in seconds.** The table's values are `Math.floor(sessionTtlMs / 1000)` and `Math.floor((idleMs + sessionTtlMs) / 1000)`. Hono throws above 400 days (34,560,000 seconds); the bounds in 2 keep the device cookie below it.
- **A `__Secure-` name needs `secure: true`** in the options, or `setCookie` and `deleteCookie` throw and the route answers `500`. `clearSessionCookies` passes the same name, `path`, `secure`, `httpOnly` and `sameSite` as the set, with `maxAge: 0`.
- **Cookies set on the context are lost on a hand-built `Response`.** Every route that sets or clears them returns through `c.json`, `c.body` or `c.text`. Tests read the two lines with `res.headers.getSetCookie()`, never `headers.get("set-cookie")`.

### 8.2 Session routes

`api/src/routes/session.ts`, mounted at `/session` with `requireMount("device")`, `sameOrigin` and `sessionRateLimit`. Plain handlers, not in the OpenAPI document.

| Route | Reads | Does | Answers |
|---|---|---|---|
| `POST /session/exchange` | Device cookie | `exchangeDeviceToken` | `200 { sessionExpiresAt }` with both cookies. `invalid`: `401`, both cookies cleared. `conflict`: `409`, cookies untouched. |
| `POST /session/logout` | Either cookie | `endByCredentials` | `204`, both cookies cleared. Also `204` when there was nothing to end. *Amended 2026-11-30 (F5):* not rate-limited. It only ends things, and a limiter keyed on a shared IP would let anyone behind the same NAT make sign-outs end nothing. `sessionRateLimit` applies to `/session/exchange` and enrollment only. |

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

*Amended 2026-11-30 (design correctness review L4).* With the switch off: both `GET`s answer `[]` and both `DELETE`s `404`. The web list wrappers are `QUIET` reads (`specs/PWA_TDD.md` 11.7), so a failed device list never moves the app to `offline`.

*Amended 2026-11-30 (M8).* `POST /session/exchange` with no device cookie, or a duplicated one, answers `401` with both cookies cleared, as for `invalid`.

### 8.5 Rate limit

`sessionRateLimit` in `middleware/rateLimit.ts` follows `evalRateLimit`: keyed on `cf-connecting-ip`, `429` on refusal, a no-op without the binding.

## 9. Audit

- `EntityType` and `ENTITY_TYPES` in `services/audit.ts` gain `"device_session"`. `SNAPSHOT_COLUMNS.device_session` is `["id", "userId", "label", "lastSeenAt"]`. No hash column is on the list. `labelFor` returns the `label`.
- *Amended 2026-11-30 (design correctness review M3).* `createdAt` was dropped from that list: an existing test (`api/test/services.audit.test.ts`, around line 418) holds that no snapshot but `oauth_grant` carries `createdAt`, and the event's own time already records enrollment.
- Events, all with `tripId` null:

| Event | Actor | `metadata` |
|---|---|---|
| `device_session.create` | The enrolling user, channel `web` (`dev` under `DEV_MODE`) | |
| `device_session.revoke` from a list | The caller, on the caller's channel | `{ reason }` (`user` or `admin`) |
| `device_session.revoke` by sign-out (`endByCredentials`) | The device's user, channel `device_session`, `clientId` the device id (6.4, L3) | `{ reason: "signed_out" }` |
| `device_session.revoke` by the system (`idle`, `max_age`, `reuse_detected`, `limit`) | The device's user, channel `device_session`, `clientId` the device id | `{ reason }` |

- Exchanges are not events. `last_seen_at` is the record of use.
- *Amended 2026-11-30 (F8).* Endings that write no `device_session.revoke` record: devices deleted by the cascade when a user is removed or merged (the `user.delete` or `user.merge` record stands for them); a device that idles out and is never presented again (it is recorded as `idle` only when an exchange or a session observes it, and otherwise disappears with the purge); and the operator's sign-everyone-out statement in 13, which writes none. FDD 10 criterion 18 is read with these exceptions.
- Trip changes made through a device carry `channel = "device_session"` and `clientId = <device id>` with no further work, because the `Actor` carries them.
- *Amended 2026-11-30 (device swarm, Phase 0, gap 13).* As built, labels and nouns are per entity type: `labelFor` in `services/audit.ts` is a `switch` on the type, and gains `case "device_session": label = str(s.label)`. In `auditText.ts` the noun comes from the `NOUNS` record through `entityNoun`, which gains `device_session: "device"`. The event text then reads, for example, "Viki signed out device iPhone, Safari" by the existing verb rules; *Superseded:* the sentence read wrong, so `describeEvent` has a device branch (`deviceHeadline` in `web/src/lib/auditText.ts`; the wording is in 12.1, "Audit wording").
- Web: `AuditLiveChannel` in `types.ts` and `CHANNEL_LABELS` in `auditText.ts` gain `device_session` ("Installed app"). It is not added to `CLIENT_CHANNELS`, so no "via" suffix appears: the person acted themselves. `auditText.ts` gets the noun "device" for the entity type. The Admin audit filter lists the new channel.

## 10. Web

*Rewritten 2026-11-30 (device swarm, Phase 0).* The first version of this section described the offline app as it was designed. It was rewritten against the code on `main` at `fbeb7ad`, where `request()`, `startSession`, `endSession` and the link flow had changed across three review rounds of the offline build (`specs/PWA_TDD.md` 5, 9, 10.1 to 10.4, 11.7). Every gap listed at the top of `specs/DEVICE_SESSION_SWARM.md` has its decision here, marked with the gap's number. The functions, fields and flags named below exist on `main` unless this section introduces them.

### 10.1 Flags

`flags.ts` gains five `localStorage` keys (amended 2026-11-30: `device_end_pending` and `device_exchanged_at` added; `device_user` added by 10.4a G2), with accessors in the style of the existing ones (storage read at call time, a blocked storage reads as the default and ignores writes):

| Key | Value | Set | Removed |
|---|---|---|---|
| `device_enrolled` | ISO time of the enrollment | After an enrollment **and** the first device request after it succeeded (10.3, gap 11) | By `endDevice()`; by a refused exchange or a refused repeat; by a switched-off answer or an opaque redirect on the device entrance (10.2); by an unmarked `404` in `resolveIdentity` (10.3) |
| `device_enroll_after` | ISO time | now + 24 hours when the confirmation of an enrollment gets any answer but `200`, or an exchange is refused with `X-Trips-Device: no-token`, the request having carried no device cookie at all (cookies that survive the confirmation but not a restart, FDD 12.3; ~~"refused less than 7 days after enrolling"~~ was replaced by 10.4a G1); now + 1 hour when an enrollment is answered "switched off" (10.3, design reviews H3, F13, M7) | When an enrollment succeeds. Blocks only while `0 < value − now ≤ 24 hours` (L7). |
| `device_end_pending` | `"1"` | When `endDevice()` got an answer that ended nothing, or no answer (10.3, N1) | When an `endDevice()` ends the device (`ended: true`) |
| `device_exchanged_at` | A counter, as a decimal string | Incremented when an exchange is `renewed` (10.3). *Amended 2026-11-30 (security re-review N6):* a counter, not a time, so a clock change cannot make windows skip their exchange. | Never needed: a stale value only means an exchange is made. |

*Amended 2026-11-30:* `device_enrolled` holds the enrollment time, not `"1"`. Any non-empty value counts as enrolled; an unparseable time only means the 24-hour rule above does not apply.

`device_enrolled` is the app's only knowledge of its device, since the cookies are invisible to it. *Amended 2026-11-30 (G2):* a fifth key, `device_user`, holds the user id the enrollment confirmed. It is set and removed together with `device_enrolled`, and `resolveIdentity` compares it with the device entrance's answer (10.4a G2).

All five keys are per origin, so on Android and desktop Chrome a tab and the installed app share them, as they share the cookies.

### 10.2 `request()`

```ts
export type Mount = "access" | "device";
interface RequestOptions {
  quiet?: boolean;        // as built (specs/PWA_TDD.md 11.7)
  mount?: Mount;          // default currentMount()
  noExchange?: boolean;   // a 401 on the device entrance is not exchanged
  fallback?: boolean;     // a refusal on the device entrance reports no outcome (resolveIdentity only)
  stepUp?: boolean;       // a route that needs the Access entrance (7.2, F1/F2): see "Step-up calls"
}
```

`request()` keeps its tickets, its `quiet` reads and its stall limit (`specs/PWA_TDD.md` 5, 9, 11.7) on both entrances (gap 8).

- The base is `/api/device` for `device` and `/api` for `access`.
- On the device entrance the header `X-Trips-Client: pwa` is added and `X-Dev-User-Email` is not sent.
- The wrappers of the calls that are not on the allow-list pass `mount: "access"`: `invitesApi.getInfo` and `invitesApi.accept` (`/auth/invite/*`, `api.ts:333-347`). The wrappers of the step-up routes (7.2) pass `mount: "access"` and `stepUp: true`. Enrollment, the confirmation request and the session addresses are sent by `deviceSession.ts` itself (10.3), never through the default. `web/test/api.test.ts` holds the list of the client's paths and checks each against the same allow-list as `api/test/device.mount.test.ts` (gap 6).

*Consolidated 2026-11-30 after the two design reviews (correctness H1, H2, L2; security F13).* The table below replaces the first version. Before sending on the device entrance, `request()` waits for an exchange running in this page (`exchangeSettled()`, 10.3), then records the send: `sentCounter` (the value of `device_exchanged_at`) and `gen = exchangeGeneration()`. A "gate `401`" is a `401` carrying `X-Trips-Device: session` (7.3).

| Answer on the device entrance | Action | Reported | Thrown |
|---|---|---|---|
| Gate `401`, the flag is gone or holds a different enrollment time since the send (another window or a sign-out ended the device, or another window enrolled afresh, N6) | No request | `signin`, unless `fallback` | `ApiError("access_redirect", "Unauthorized")` |
| Gate `401`, `exchangeGeneration()` moved since the send (this page renewed after the request left) | Repeat once without exchanging | By the repeat | By the repeat |
| Gate `401`, otherwise, without `noExchange` | `exchange(sentCounter)` (10.3). The `401` itself reports nothing (gap 8). | | |
| ... `renewed` | Repeat the request once, as a new `request()` with `noExchange` and the same `quiet`, `mount` and `fallback`. It has its own ticket and its own stall limit. | By the repeat | By the repeat |
| ... `refused` | `exchange()` removed the flag | `signin`, unless `fallback` | `ApiError("access_redirect", "Unauthorized")` |
| ... `off` | `exchange()` removed the flag. Repeat once with `mount: "access"`. | By the repeat | By the repeat |
| ... `{ failed: status }` (`403`, `429`, `5xx`, anything else) | The flag stays: the device was not refused. | As `specs/PWA_TDD.md` 5 for that status and this request: a `5xx` reports `unreachable` for a read that is not `quiet` and nothing for a write; any other status `answer` | `ApiError("http", <message>, status)` |
| ... rejects (no answer, stall limit, lock timeout) | | As the "Rejects" row of `specs/PWA_TDD.md` 5 | `ApiError("network")` or `ApiError("timeout")`, "No connection" |
| Gate `401` with `noExchange` (a repeat), `exchangeGeneration()` moved since the repeat was sent | One more repeat, at most two repeats per request in all | By the repeat | By the repeat |
| Gate `401` with `noExchange`, otherwise | Remove the flag, with the back-off of a `refused` exchange only for a lost cookie (10.3; the 7-day rule was replaced by 10.4a G1) | `signin`, unless `fallback` | `ApiError("access_redirect", "Unauthorized")` |
| A `401` without the gate's header | As `specs/PWA_TDD.md` 5 (`http` 401, `answer`). No exchange and no repeat: a route's own `401` must never make a write repeat. | | |
| `404` with `X-Trips-Device: off` (the wrapper, switch off) | Remove the flag. Repeat once with `mount: "access"`. | By the repeat | By the repeat |
| An opaque redirect (Access answered on the device path: the Bypass application is missing) | As `off`: remove the flag, repeat once with `mount: "access"`. | By the repeat | By the repeat |
| Any other answer, an unmarked `404` included | As `specs/PWA_TDD.md` 5 | | |

- A refused device looks to everything downstream exactly like an expired Access session (`specs/PWA_TDD.md` 9 to 11). It never surfaces as an `http` `401`, so it never reaches the `no_access` row of `startSession` (gap 4). A device that could not be renewed for another reason (`failed`) is not a refusal: it does not report `signin` and keeps its flag (H1).
- Requests that were sent with the old session and get their `401` after an exchange in this page has settled repeat without a second exchange (the generation row). Across windows `exchange()` itself skips the request when another window renewed after the request was sent (`sentCounter`) (10.3). So any number of refused requests, in one window or several, makes one exchange (H2).
- Only the marked `404` and an opaque redirect mean "switched off". A trip that does not exist still answers an unmarked `404` from the route (gap 5).
- *(Correctness re-review N4.)* **Order at the send:** the `exchangeSettled()` wait comes first; the ticket (`beginRequest()`), the stall timer, `gen` and `sentCounter` are taken after it, so a read cannot time out while it waits behind an exchange. **The exchange's own outcome** (the `failed` and "rejects" rows) is reported with a fresh `beginRequest()` ticket taken when the exchange starts, not the original request's. **Every repeat** (the generation, `renewed`, `off` and opaque-redirect rows alike) is a new `request()` with `noExchange` and the caller's `quiet`, `fallback`, `stepUp` and `signal`, plus an internal `repeats` count (not part of the public options); a repeat whose count is already 2 takes the "otherwise" row instead of repeating.

*As built (Phase 2 line 1), 2026-11-30:*
- A tab forces `mount: "access"` whatever the caller passes, so a tab never sends a data request to the device entrance.
- An `off` or opaque-redirect repeat on the Access entrance still runs when `repeats` is already 2. It cannot recurse, so it is the one bounded case beyond two.
- A `failed` exchange throws `ApiError("http", "Request failed: N", N)`: the exchange's body is not read.
- `isConnectionChange` is false for a step-up refusal, which reported nothing. Pages must test `isStepUpNeeded` before `isConnectionChange` (`TripDetail.tsx`, `Account.tsx`).
- `deviceSession.ts` also exports `forgetRefusedDevice()` (removes the flag; with `lostCookies` it also sets the 24-hour back-off, 10.4a G1), `deviceMarker(res)` and `isTimeoutError(e)`.
- Lock waits use an `AbortController` with a timer (fake-timer friendly), aborting with a `TimeoutError`.
- `enroll` also returns early while the ending mark is set.

**Step-up calls** *(added 2026-11-30, user decision on design security review F1 and F2)*. The routes listed in 7.2 that require the Access entrance are called with `mount: "access"` and `stepUp: true` (a new `RequestOptions` field). For them, an Access redirect reports **no** outcome (the device session is fine; only this action needs a fresh sign-in) and throws `ApiError("access_redirect", "Sign in again to do this")`. `api.ts` exports `isStepUpNeeded(err)`. The page that made the call shows that message with a "Sign in" button, so the person returns to the page they were on and repeats the action.

*Corrected 2026-11-30 (correctness re-review N2).* The button calls `stepUpSignIn()` from the auth context (`auth.tsx`), which runs `markLoginAttemptNow()` and then `goToSignIn()` (`next` = the current page), never `signIn()` from `lib/signIn.ts` directly: every navigation to a login sets the window's mark (`specs/PWA_TDD.md` 10.4), or a back-out of this login would be followed by an automatic one. Call sites, each showing the message where the action's error shows today:
- `Account.tsx`: "Link another email" (`generateLinkToken`), removing an email, making one primary.
- `Admin.tsx`: creating, editing and removing users, merging users, creating and removing service identities, creating and removing OAuth clients.
- `TripDetail.tsx`: the invite form, and the per-participant "Invite" button, which today has `try`/`finally` and no `catch` and gains one.

This is a deliberate exception to "a redirect on a write reports `signin`" (`specs/PWA_TDD.md` 5); the Phase 3 amendment of the PWA TDD records it. In a tab these calls already use the Access entrance; the only difference there is that an expired session shows the same message instead of the banner.

### 10.3 `deviceSession.ts`

*Consolidated 2026-11-30 after the two design reviews (correctness H1, H2, H3, M1, M2, M5, L6, L7, L9; security F3, F4, F5, F9, F13).*

```ts
export type Mount = "access" | "device";   // defined here; api.ts imports it
export type ExchangeResult = "renewed" | "refused" | "off" | { failed: number };
/** "device" when INSTALLED and device_enrolled is set. A tab is always "access". */
export function currentMount(): Mount;
/** Counts exchanges this page completed with "renewed". */
export function exchangeGeneration(): number;
/** Resolves when no exchange of this page is running. Never rejects. */
export function exchangeSettled(): Promise<void>;
/** One at a time per page and across windows. `sentCounter`: `device_exchanged_at` when the refused request was sent. */
export function exchange(sentCounter: number): Promise<ExchangeResult>;
/** Installed only. Never rejects. */
export function enroll(stale: () => boolean, userId: string): Promise<void>;
/** Ends this browser's device on the server and removes device_enrolled. */
export function endDevice(): Promise<{ ended: boolean }>;   // rejects only when nothing answered (N1)
/** Resolves when no enroll(), exchange() or endDevice() of this page is running, or after LOCK_WAIT_MS. */
export function deviceIdle(): Promise<void>;
export const DEVICE_STALL_MS = 5_000;   // as READ_TIMEOUT_MS; its own constant, so no value is imported from api.ts
export const LOCK_WAIT_MS = 10_000;
```

`deviceSession.ts` sends its own requests with `fetch` (`credentials: "include"`, `redirect: "manual"`, the client header, and in development only the dev header on the Access entrance), with a stall limit of `DEVICE_STALL_MS` before the headers. It reports no outcome; `request()` does that for its callers. It imports nothing from `api.ts` (types neither: `Mount` is defined here), so `api.ts` can import it without a cycle.

**Locks.** `exchange`, `enroll` and `endDevice` run their bodies inside `navigator.locks.request("trips-device", { signal: AbortSignal.timeout(LOCK_WAIT_MS) }, ...)` where `navigator.locks` exists, so a sign-out in any window waits for an exchange or enrollment in any other, then ends whatever pair the jar holds (F3). A lock that cannot be had in `LOCK_WAIT_MS` (a frozen window holds it, M5): `exchange` rejects as a timeout, `enroll` does nothing this start, `endDevice` rejects. Code inside the lock never calls a locked function: `enroll` uses the internal unlocked `endDeviceUnlocked()`. Without `navigator.locks` the bodies run unlocked, and the server rule of 6.4 (the previous token also ends the device) covers the exchange race.

**Ending state (M2).** `endDevice()` sets a page-level "ending" mark before it waits for the lock, and removes `device_enrolled` first. While the mark is set, `exchange()` returns `refused` with no request. Other windows see the flag gone and take the first row of the 10.2 table, with no request.

**`exchange(sentCounter)`**

- One promise per page: a call while one runs gets the same promise.
- Inside the lock: if `device_exchanged_at` (a `localStorage` counter raised by every renewal in any window, N6) is larger than the value `request()` read when it sent the refused request, another window renewed after the request left. Return `renewed` with no request. Otherwise `POST /api/device/session/exchange`.

| Answer | Returns | Also |
|---|---|---|
| `200` | `renewed` | Raise the generation, write `device_exchanged_at` |
| `409` (another request rotated first) | `renewed` | As `200` |
| `401` | `refused` | Remove `device_enrolled` (and `device_user`). Only if the answer carries `X-Trips-Device: no-token`, set `device_enroll_after` to now + 24 hours. ~~"If it held a time less than 7 days old"~~: replaced by 10.4a G1. |
| `404` with `X-Trips-Device: off`, or an opaque redirect | `off` | Remove `device_enrolled` |
| Any other answer (`403`, `429`, `5xx`, an unmarked `404`) | `{ failed: status }` | The flag stays |
| No answer, the stall limit, or the lock timeout | Rejects | A lost connection must not look like a refused device |

**Identity.** `account.resolveIdentity()` in `api.ts` (it uses `request()`, so it lives there) is what `AuthProvider` passes to `startSession` as `getMe`. It never enrolls (gap 1):

1. When `currentMount()` is `device`: `GET /auth/me` with `mount: "device"` and `fallback`.
   - Success returns it.
   - An `access_redirect` (refused, the flag is gone) falls through to 2.
   - *(M1)* Any other `http` answer except a `5xx` also falls through to 2; for an unmarked `404` the flag is removed first (the device entrance is not answering as it should, a rolled-back Worker for example). So only an answer from the Access entrance can ever reach the `no_access` row of `startSession`.
   - No answer, a timeout or a `5xx` is thrown as it is, so no connection is still `offline`.
2. `GET /auth/me` with `mount: "access"`. Errors are thrown as today: an Access redirect is `signin_needed`, an `http` `401` or `404` is `no_access`.

`account.getMe()` stays as it is and follows `currentMount()`. `account.getAccessMe()` is `GET /auth/me` with `mount: "access"`.

**`enroll(stale, userId)`**, called by `startSession` step 5 only (10.4), with the id of the user the start is about to show:

*Amended 2026-11-30 (design security review F4, F9).* The signature gains `userId`. Whenever `enroll` stops after a `201` (a sign-out began, or the device is not this user's), it ends the new device itself, inside the lock, before it returns: a sign-out in another window cannot be relied on to come after this reply's cookies.

`device_enroll_after` blocks only while `0 < value − now ≤ 24 hours`. A value further in the future (written under a wrong clock) or unparseable does not block (L7).

| Case | Action |
|---|---|
| A tab, `device_enrolled` set, or `device_enroll_after` blocking | Nothing |
| Otherwise | Inside the lock, check the flag and `device_end_pending` again. Then `endDeviceUnlocked()`: cookies left by a flag that was lost (script storage deleted, F9 of the offline run) end their orphan row (L6). Unless it resolves `{ ended: true }`, stop: no request, no flag (correctness final review R2, security L2). Then `POST /api/auth/device` on the Access entrance with the client header. |
| ... `201` and `stale()` | `endDeviceUnlocked()`. No flag. (gap 1, F4) |
| ... `201` | Confirmation: `GET /api/device/auth/me` with the client header, no exchange. |
| ... ... `200`, the answer's `id` equals `userId`, not `stale()` | Set `device_enrolled` to now, remove `device_enroll_after` |
| ... ... `200` and `stale()`, or an `id` other than `userId` (the Access session changed between the start's identity and the enrollment, F9) | `endDeviceUnlocked()`. No flag. |
| ... ... any other answer (`401`: the cookies did not stick; `403`: an `Origin` or `Host` mismatch; `5xx`; an opaque redirect: no Bypass) | `endDeviceUnlocked()`, set `device_enroll_after` to now + 24 hours. No flag. (H3) |
| ... ... no answer | No flag. The next start tries again. |
| ... `404` (switched off) | Set `device_enroll_after` to now + **1 hour** (M7: an app opened between the web deploy and switch-on must not wait a day) |
| ... `403`, `429`, `5xx`, an opaque redirect, or no answer | Nothing. No row was created. The next start tries again. |

**`endDevice()`**: inside the lock, `POST /api/device/session/logout` with the client header, sent whether or not `device_enrolled` is set (a tab ends the installed app's device this way on Android and desktop, FDD 5.6). It sets the ending mark and removes `device_enrolled` before the request.

*Corrected 2026-11-30 (correctness re-review N1, security re-review N8).* Rejecting on an answer that ended nothing kept the pending sign-out set for as long as the device entrance misbehaved, and every start then returned `signed_out`: the person could not sign in at all. The two questions are now separate. "Is there a connection?" decides the sign-out, as before. "Was the device ended?" is retried on its own, without blocking anything. `endDevice(): Promise<{ ended: boolean }>`:

| Answer | Result | `device_end_pending` |
|---|---|---|
| `204` | `{ ended: true }` | Removed |
| `404` with `X-Trips-Device: off` (it also clears the cookies, 13) | `{ ended: true }` | Removed |
| An opaque redirect (Access answered: no Bypass, so no device entrance exists to end anything on) | `{ ended: true }` | Removed |
| Any other answer (`429`, `5xx`, `403`, an unmarked `404`) | `{ ended: false }` | Set to `"1"` (F5: the device was not ended) |
| No answer, the stall limit, the lock timeout | Rejects | Set to `"1"` |

`device_end_pending` is a fourth `localStorage` key (10.1). While it is set, every start retries `endDevice()` before anything else (10.4, step 0.5). The retry never changes the start's result and never blocks it beyond its own stall limit. `enroll` does nothing while it is set: a new pair would replace the cookies that still have to be ended. *(Security final review L2.)* It checks the key before taking the lock, again inside the lock, and again after its own `endDeviceUnlocked()` of an orphan, and does not enroll if the key is set at any of the three.

The ending mark is cleared when `endDevice` settles. The sign-out route is not rate-limited (8.2).

**`deviceIdle()`** resolves when the page has no `enroll()`, `exchange()` or `endDevice()` running, or after `LOCK_WAIT_MS`, whichever comes first. It never rejects.

### 10.4 Session

`SessionDeps` (`offline/session.ts`) gains an optional field. When it is absent, `startSession` and `endSession` behave exactly as on `main`, so the existing tests run unchanged. `AuthProvider` always passes it (gap 2):

```ts
export interface DeviceDeps {
  /** GET /auth/me on the Access entrance only. */
  getAccessMe: () => Promise<MeResponse>;
  enroll: (stale: () => boolean, userId: string) => Promise<void>;
  endDevice: () => Promise<{ ended: boolean }>;
  deviceIdle: () => Promise<void>;
}
export interface SessionDeps {
  installed: boolean;
  getMe: () => Promise<MeResponse>;   // AuthProvider: account.resolveIdentity
  now: () => Date;
  device?: DeviceDeps;
}
```

The rows below are what changes with `device` present. Everything not named keeps `specs/PWA_TDD.md` 10.1 as amended.

**`startSession`, step 1, pending sign-out** (gap 2). The wipe comes first, as built. Then:

| # | Case | Action | Returns |
|---|---|---|---|
| 0.5 | *(Added 2026-11-30, N1.)* Before step 1, whenever `device_end_pending` is set and `offline_signout_pending` is not (step 1 sends the same call then): `await deviceIdle()`, then `endDevice()`. Its result and a rejection are ignored here (the key records them). | | Continues |
| 1.1 | `await deviceIdle()`, then `endDevice()` rejects (nothing answered) | ~~Keep the flag~~ *Amended 2026-12-01 (10.4b H6):* go on to `getAccessMe()`, with `device_end_pending` left set; rows 1.2 to 1.5 apply to its result | ~~`signed_out`~~ as 1.2 to 1.5 |
| 1.2 | `endDevice()` answered, `ended` true or false (a false one leaves `device_end_pending` set); `getAccessMe()` unreachable | Keep the flag | `signed_out` |
| 1.3 | ... `getAccessMe()` Access redirect | Clear the flag (as built) | `signed_out` |
| 1.4 | ... any other result, a trip to the logout less than `SIGNOUT_RETRY_MS` ago | Keep the flag | `signed_out` |
| 1.5 | ... any other result, otherwise | Record the time | `logout_redirect` |
| 1.6 | The epoch changed during any of the above | | `signed_out` |

Step 1 never calls `getMe` (which could answer from the device entrance and say nothing about the Access session) and never enrolls.

**Step 3, `getMe`** (`resolveIdentity`). The table of `specs/PWA_TDD.md` 10.1 stands. The `401` or `404` row applies only to an answer from the Access entrance: inside `resolveIdentity` a refused device, and any other device-entrance `http` answer but a `5xx`, falls through to the Access entrance (10.3, M1); no answer, a timeout or a `5xx` is thrown as unreachable. A test pins that an unmarked `404` from the device entrance never wipes the store, and that a refused exchange followed by an Access redirect gives `signin_needed` and leaves the store and the owner untouched (gap 4).

**Step 4, owner check.**

| # | Case | Action |
|---|---|---|
| 4.1 | Tab: the mirror is set and differs from `me.id` | The existing wipe, then `endDevice()`. Its result does not change the outcome. (A different user signed in in a tab: the shared device belongs to the other user, FDD 5.6.) |
| 4.2 | Tab: no mirror and the store is listed | The existing wipe, then `endDevice()`, its result ignored. *Amended 2026-11-30 (F10):* the owner is unknown, and a shared browser's next user must not inherit the first user's device. If the device was this user's, the installed app enrolls again at its next start with an Access session. |
| 4.3 | Installed | As built. No `endDevice()`: an answer from the device entrance is the device's own user, and an answer from the Access entrance means there is no flag. |

*As built (Phase 2 line 3), 2026-11-30:*
- Row 4.2 checks "the store is listed" with a private `storeListed()` in `session.ts`, the same as the facade's. It runs before the wipe, only when `device` is present and the tab has no mirror, because `wipe()` does not report whether it wiped.
- A tab's `endDevice()` in step 4 is skipped on a stale start: the sign-out's own call covers it.
- Step 5 also runs when step 4 was skipped for an unreadable store.
- Every device call is wrapped defensively. A rejecting `enroll` counts as done, and `stale()` is still checked after it.

**Step 5, enrollment (new).** Only when installed and the start is about to return `live`, after the last `stale()` check of step 4: `await enroll(stale, me.id)`. Then, if `stale()`, wipe and return `signed_out`; otherwise `live`. A tab has no step 5.

**`endSession`.**

| # | Step | |
|---|---|---|
| E1 | Set the flag, raise the epoch, write `signed_out` to the auto sign-in value | As built |
| E2 | Wipe | As built |
| E3 | Connection state `offline` | Return `signed_out` (as built). No request. |
| E4 | `await deviceIdle()` | A running enrollment or exchange finishes first, so its reply cannot set cookies after the device was ended (gap 1). |
| E5 | `endDevice()` rejects (nothing answered) | ~~Return `signed_out`.~~ *Amended 2026-12-01 (10.4b H6):* run the `getMe` connectivity check of the no-device path. Unreachable: return `signed_out`, the flag stays and step 1 ends the device at the next start with a connection. Any other result: return `logout_redirect`, with `device_end_pending` left set. |
| E6 | `endDevice()` answered, `ended` true or false | Return `logout_redirect`. A false one leaves `device_end_pending` set, and step 0.5 retries it at every start until the device entrance ends it (N1). |

The `getMe` connectivity check is not made when `device` is present. The sign-out call is the check, and because the device entrance is a Bypass, any answer, a `404` or an Access redirect included, proves a connection. Tab and installed app alike call `endDevice()`. On Android and desktop Chrome that is what makes a sign-out in a tab end the installed app's device (FDD 5.6).

**`AuthProvider`** (`auth.tsx`):

- `sessionDeps()` passes `getMe: account.resolveIdentity` and `device: { getAccessMe: account.getAccessMe, enroll, endDevice, deviceIdle }`.
- `endForLink` (gap 3): after the wipe, `await deviceIdle()` and `endDevice()`. A rejection (nothing answered) is thrown like a failed wipe: the page shows the error and does not navigate. An answer with `ended: false` goes on, with `device_end_pending` set (N1). Without this the device cookie still belongs to the first user and the app comes back as that user. *Note 2026-11-30 (L8):* in production the link completes on the Worker's own page, and the merge keeps the first user, so there the call only ends a device that the link login would otherwise outlive; the "link never offered" case is the development and in-app (`checkLinkToken`) path, which the checklist tests. With F1, creating the link token is itself a step-up call (10.2), so the installed app reaches this point only after an Access sign-in.
- The development branch of `logout` also awaits `deviceIdle()` and calls `endDevice()`, ignoring its result. So does `devLoginFailed` (L12), so a dev login as another email is not answered by the old device's user.
- *Added 2026-11-30 (L11, corrected after N1).* For a tab, `endDevice()` answered `5xx` now gives `logout_redirect` (E6) with `device_end_pending` set, where `specs/PWA_TDD.md` 10.1 gave `signed_out` for a `5xx` check. The Phase 3 amendment of the PWA TDD records it.
- `OfflineProvider` needs no change: its probes go through `fetchMe` and its sync through the `api.ts` wrappers.

**Tests named here.** No test that exists on `main` changes. The new rows are covered by new cases in `web/test/session.test.ts` (one per row of the three tables above, with `device` present), `web/test/deviceSession.test.ts` (each row of the `exchange` and `enroll` tables, `endDevice`, `deviceIdle`, the locks), `web/test/api.test.ts` (each row of the 10.2 table, the entrance and header selection, the path list) and `web/test/flags.test.ts` (the five keys). *Added 2026-11-30 (N1):* a row for step 0.5, and a test that a logout answering an unmarked `404` at every attempt still lets a later start reach the Access login (1.2 to 1.5 run, `device_end_pending` stays set).

*Known and accepted (correctness re-review N9):* row 4.2 also ends the device when a tab of the same user finds the store listed with no mirror (the installed app opened its database offline before an owner was set). The installed app then needs one login.

### 10.4a Amendments from the Phase 2 reviews (2026-11-30)

Both reviewers said go at Gate 2. These changes were made before the Gate 2 commit, from findings below the fix threshold and from the reviewer's judgement of the 7-day rule.

| # | Change | Where | From |
|---|---|---|---|
| G1 | **The enrollment back-off applies only to lost cookies.** The exchange's `401` carries `X-Trips-Device: no-token` when the request had no device cookie at all (none, not a duplicate). The client sets `device_enroll_after` (24 h) on a refused exchange **only** for that answer, at any age, and no longer for "refused within 7 days of enrolling". A revoke, an idle or absolute expiry, an operator sign-out or an admin ending the device then gives "the Access login, once, then the app enrolls again" (FDD 5.4). `no-token` is not the gate's `session` marker and is never exchanged. The 24 h back-off after a non-200 confirmation and the 1 h back-off for "switched off" stay. | `routes/session.ts`, `deviceSession.ts` `forgetRefusedDevice`, 10.1 table | correctness 1 |
| G2 | **The device's user is remembered and checked.** `enroll` stores the confirmed user id in a fifth key, `device_user`, set and removed together with `device_enrolled`. `resolveIdentity`: a `200` from the device entrance whose `id` differs from `device_user` (or with `device_user` missing while the flag is set) ends the device (`endDevice()`, result ignored) and falls through to the Access entrance. A planted or stale cookie of another user can no longer sign the app in as that user. | `flags.ts`, `deviceSession.ts`, `api.ts` | security L1 |
| G3 | **`resolveIdentity` falls through only where the device cannot answer for this app.** An `access_redirect` (refused) falls through. Any other `http` answer (a `403`, an unmarked `404` or `401`, the status-less error of a failed exchange's 4xx under G7) removes the flag and falls through, so only an Access answer can reach `no_access` (M1). A `429`, a `5xx`, no answer or a timeout is thrown as it is (a `429` reaches the `error` row; it is transient). Before, a `429` or `403` fell through with the flag kept, so the identity came from Access while data kept going to the device. | `api.ts` | security L2 |
| G4 | **Rows 4.1 and 4.2 also run when the tab's store is unreadable** (a wipe pending): the mirror check and the listed-store check decide `endDevice()` there too. Ending a device whose owner is unknown is safe. | `session.ts` | security L3 |
| G5 | **`enroll` checks inside the lock**: `stale()`, the flag, `device_end_pending`, the ending mark and `isDeviceEnrollBlocked(now)`, before the orphan end and the `POST`. | `deviceSession.ts` | security L4, correctness 8 |
| G6 | **No device repeat after the flag changed.** Before any repeat on the device entrance (after `renewed`, or when the generation moved), if the flag no longer holds the value it had at the send, or the ending mark is set, the request takes the refused row instead (no request). | `api.ts` | security L5, correctness 6 |
| G7 | **A `failed` exchange answered with a 4xx other than `429` throws `ApiError("http", "Request failed: N", undefined)`**: no status, so `TripDetail` and `sync` do not read it as "the trip is gone" and delete a saved copy. `429` and `5xx` keep their status (`isUnreachable` needs the `5xx`). The reported outcome is unchanged. | `api.ts` | correctness 4 |
| G8 | **`resolveIdentity` does not ask the Access entrance twice.** When the device request was answered `off` or by an opaque redirect, `request()` has already repeated it on the Access entrance; that answer, success or error, is final. | `api.ts` | correctness 7 |
| G9 | **The wiring is testable.** `sessionDeps()` moves out of `auth.tsx` into `web/src/lib/offline/sessionDeps.ts` (a plain module, so the fast-refresh lint rule is not tripped), and a test pins `getMe: account.resolveIdentity` and the four device functions. | `auth.tsx`, new module | correctness 5, security L7 |

Accepted, not changed:
- `endForLink` across windows: another installed window can enroll the first user again between the link's device end and the link login. That needs two installed windows on desktop or Android and a link started in one of them. Security L6.
- A step-up sign-in made with a different Access email than the device's user. Step-up calls then run as that other user while the app shows the device's user. The server authorizes each call by its own credential. Correctness note 10.
- A `5xx` from the device entrance keeps enrolled installed apps `offline` until it is fixed or the switch is turned off. The README names the switch as the remedy. Correctness note 10.

**Do not ship the Gate 2 commit alone.** The step-up wrappers are live, but no page handles `isStepUpNeeded` yet. Phase 3 line 1 adds the "Sign in" button with `stepUpSignIn()` at every call site of 10.2, and the missing `catch` at `TripDetail.tsx:910`. The branch ships only after Phase 4.

### 10.4b Amendments from the Phase 3 reviews (2026-12-01)

The full-diff reviews ran on Fable. Security said no-go on two medium findings, and correctness on one (the audit wording, fixed in TDD 9 and 12.1). The user decided the second security finding.

| # | Change | Where | From |
|---|---|---|---|
| H1 | **The device entrance never returns an invite token.** `GET /trips/{tripId}/invites` answers on the device entrance with `token: ""` on every row. The Access entrance is unchanged. In the app, "Copy link" on a row whose token is empty fetches the list again with `STEP_UP`. It copies the link from that answer, or shows the step-up message with "Sign in". A pending invite is a bearer credential: a stolen device could read one, redeem it under another email, and then raise that participant's role (the accepted FDD 7 row), all with no Access sign-in. This follows from the user's F2 decision. | `api/src/routes/invites.ts`, `web/src/pages/TripDetail.tsx` | security M1 |
| H2 | **A device ended from a list stays ended until a newer Access login** (user decision). `authMiddleware` keeps the verified Access token's `iat`, in a new context variable `accessIssuedAt` (ISO), on the Access branch. Enrollment passes it to `enrollDevice`. The service refuses with `ServiceError("forbidden")` when one of the user's rows has `revoked_reason` `user` or `admin` and `revoked_at >= accessIssuedAt`. The route answers `403 { error: "Sign in again" }` with `X-Trips-Device: login-required`. Under `DEV_MODE` (the dev header) there is no token, so `accessIssuedAt` is the request time and the rule never refuses. Tests use the JWKS-stub JWT to exercise it. The operator's sign-everyone-out statement (reason `admin`) then makes every device need a new Access login, as section 13 says. The client treats the `403` as before: no flag and no back-off, so the next start after a real login enrolls. | `middleware/auth.ts`, `db/index.ts` (Variables), `routes/auth.ts`, `services/deviceSessions.ts` | security M2 |
| H3 | **Sign-out reads at most 200 values per cookie name.** | `routes/session.ts` or the service | security L3 |
| H4 | **The step-up "Sign in" button does nothing without a connection.** It is disabled while `useConnection()` is `offline`, and `stepUpSignIn` returns early on `navigator.onLine === false`. `/api/auth/login` is not handled by the service worker. | `FormError.tsx`, `auth.tsx` | correctness 2 |
| H5 | **A device-list revoke answered `404` removes the row** as success does. The device is already gone. | `DevicesSection.tsx` | correctness 3 |
| H6 | **A sign-out whose device call got no answer still asks the Access entrance.** In step 1, a rejection of `endDevice()` goes on to `getAccessMe()`. In `endSession` (E5) it goes on to the existing `getMe()` connectivity check. Only if that is also unreachable is the result `signed_out` with the pending flag. Otherwise rows 1.2 to 1.5 or E6 apply, with `device_end_pending` left set. A path that drops only `/api/device/*` (a content blocker) can then no longer keep a browser signed out for good. | `offline/session.ts` | correctness 5 |
| H7 | **Blocked storage does not enroll at every start.** If `device_enrolled` does not read back after it was set, `enroll` ends the new device and sets a page-level mark that stops further enrollment in this page. | `deviceSession.ts` | correctness 6 |

H2 limits what a device holder can recover without a login. It does not end an Access session. The Worker cannot do that, and when the browser's application token runs out, Access may silently re-issue one from its account-wide session. For a lost phone, the README tells the user to end the device **and** revoke the Access session in Zero Trust.

Not changed: the Activity feed's expanded detail shows the device label after the channel (security note). Every channel's `clientName` already appears there, and a label is not a credential.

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
- **Rate limits** on enrollment and exchange. Authenticated routes on the device entrance are limited by needing a valid session. *Amended 2026-11-30:* refused session cookies are limited per IP (7.3, F11); sign-out is not limited (8.2, F5).
- **Logging** *(amended 2026-11-30, F12)*. A `DrizzleQueryError` puts the query parameters in its message, and `onError` in `index.ts` logs the error. The device service catches query errors and rethrows an `Error` whose message names the operation and carries no parameters (the original's `name` and cause message only), so no hash reaches a log line.
- **Logging.** The new code logs no cookie value. `authMiddleware`'s existing `console.log` lines are not copied into `deviceAuth`.

## 12. Testing

API tests run in workerd under the existing harness. `asUser(email)` authenticates through the `DEV_MODE` header on the Access entrance, which is how tests enroll. A small cookie jar helper in `api/test/helpers/device.ts` carries the two cookies to the device entrance and adds the client header and an `Origin`.

*Amended 2026-11-30 (spike items 5 and 7).* `asUser` alone cannot enroll: it runs with the pool's env, where `DEVICE_SESSIONS` is unset. `api/test/helpers/device.ts` sends every device test request, enrollment included, through `worker.fetch(req, { ...env, DEVICE_SESSIONS: "on" }, ctx)`, as `test/grants.test.ts` does for `MCP_HOST`, with the dev header for enrollment. The "switched off" cases pass `DEVICE_SESSIONS: ""`. The other tests keep today's env, and `api/.dev.vars` is not changed. The helper's `Origin` is `TEST_ORIGIN` (`https://example.test`, `test/helpers/http.ts`), which reaches the Worker unchanged, so the routes produce the production cookie names and `Secure`. The criterion 18 test races two revocations of one device with `Promise.all` and the same `now`, and expects one audit record.

| File | Covers |
|---|---|
| `services.deviceSessions.test.ts` | Enroll stores hashes, not tokens. Exchange: normal rotation, previous token before and after retirement, idle on both sides of 30 days, absolute limit on and off, revoked row, unknown token, conflict when the row changed in between. Authenticate: valid, expired session, revoked, touch written once per hour, retirement of the previous token on first use. Limit of 20. Purge. Cascade on user delete. `deviceLabel` for the common user agents. |
| `device.routes.test.ts` | Enrollment `201` with both cookies and their attributes. Exchange `200`, `401` with cleared cookies, `409`. Logout. Lists and revokes for self, for admin, and `404` for another user's device. Feature off: `404` on enrollment, `[]` on lists. `429` from the limiter. |
| `device.mount.test.ts` | The device entrance with a valid `X-Dev-User-Email` and no cookie is `401`. The Access entrance with a valid session cookie and no dev header is `401`. A client-sent `x-trips-mount: device` on `/api/trips` changes nothing. `/api/device/eval/evaluate`, `/api/device/auth/invite/x`, `/api/device/auth/link/x`, `/api/device/auth/login`, `/api/device/auth/device`, `/api/device/mcp`, `/api/device/docs`, `/api/device/openapi.json` are `404`. `/api/session/exchange` is `404`. With the feature off every `/api/device/*` path is `404`. *Added 2026-11-30:* the switched-off `404` carries `X-Trips-Device: off` and the allow-list `404` `X-Trips-Device: not-allowed`; a route's own `404` (an unknown trip through the device entrance) carries neither. `GET /api/*` still answers `302` to `/` and the MCP hostname branch is unchanged. The list of paths the web client calls is checked against the allow-list here and in `web/test/api.test.ts` (gap 6). A `POST` keeps its method and body through the rewrite. |
| `device.security.test.ts` | No token and no hash in any response body or any `audit_events` column, after enrollment, exchange, reuse detection and revocation. Missing client header `403`. Foreign `Origin` on a write `403`. A service-token actor cannot enroll. |
| `auth.login.test.ts` | `safeNext`: plain path, missing, `//host`, `/\host`, absolute URL, `/api/...`, control characters, over-long. |
| `audit.*.test.ts`, `openapi.test.ts` (extended) | The two device events with reasons. A trip write through a device has `channel = device_session` and the device id. The snapshot includes the four list routes and none of the session routes. |

Web tests (`web/test/`, Node, as in `specs/PWA_TDD.md` 13):

| File | Covers |
|---|---|
| `deviceSession.test.ts` | `currentMount` in a tab and installed. One case per row of the `exchange` and `enroll` tables in 10.3. `exchange`: single flight in a page, the lock used where `navigator.locks` exists. `enroll`: the lock, the flag checked again inside it, `stale()` before and after the confirmation. `endDevice`: removes the flag first; resolves `{ ended: true }` on `204`, a `404` with `X-Trips-Device: off` and an opaque redirect; resolves `{ ended: false }` on any other answer and sets `device_end_pending`; rejects only on no answer, the stall limit or the lock timeout, and sets `device_end_pending`. `deviceIdle`: waits for a running `enroll` and a running `exchange`. |
| `api.test.ts` (extended) | Entrance and header selection: base, client header, no dev header on the device entrance. One case per row of the table in 10.2, including: one exchange and one repeat, never a second; the `401` that leads to an exchange reports nothing; `fallback` reports nothing on a refusal; only a `404` with `X-Trips-Device: off` falls back to the Access entrance and clears the flag; an unmarked `404` is passed on. `resolveIdentity`: device success, refused then Access success, refused then Access redirect, no connection at each step, a tab never touches the device entrance, and it never enrolls. The list of the client's paths against the allow-list (gap 6). |
| `session.test.ts` (extended) | With `device` present: one case per row of the step 1, step 4, step 5 and `endSession` tables in 10.4. A refused device followed by an Access redirect is `signin_needed` and never reaches the wipe of `no_access`. A sign-out during an enrollment: `endDevice` runs after the enrollment settles, and no flag is left. All existing cases unchanged (they pass no `device`). |
| `flags.test.ts` (extended) | `device_enrolled` and `device_enroll_after`, including blocked storage and an unparseable time. |

*Amended 2026-11-30 (design security review F3 to F14).* Cases added to the tables above, so that removing each protection fails a test:

- **API, criterion 14:** a real Access JWT (the JWKS stub of `test/acceptance.test.ts`, with `DEV_MODE` off) in `Cf-Access-Jwt-Assertion` and in the `CF_Authorization` cookie at the device entrance is `401`. The dev header alone is not enough to prove it, because the pool's placeholder team domain fails every JWT.
- **API, criterion 4:** a service token cannot enroll, through the route with a stubbed service-token JWT, not a hand-built actor.
- **API, criterion 17:** on each of the device entrance, `/session/*` and enrollment: missing client header, missing `Origin` on a write, `Origin: null`, a foreign `Origin`; and a CORS preflight asking for `X-Trips-Client` gets no allowance.
- **API, F3 to F13:** logout with the previous token after a rotation revokes the row; logout is not rate-limited; the switched-off logout clears both cookies; the audit insert on a row revoked without a record writes none; `deviceAuth`'s `401` carries `X-Trips-Device: session` and a route's own `401` does not; a duplicated session cookie name is `401`; refused session cookies hit the limiter; the raw-path cases of 7.1 (`/api/device/../openapi.json` and `%2e%2e` forms, `/api/Device/trips`) are `404`; a client `x-trips-mount` on the MCP hostname is removed; no `Domain` on either cookie; duration values `""`, `" "`, `"1.5"`, `"-1"`, `"9999"` fall back to the defaults.
- **Allowed changes to existing tests (design correctness review M3).** Exactly these, and no other existing assertion changes: `api/test/services.audit.test.ts` (around line 988) expects `ENTITY_TYPES` to have length 12, not 11; the same file's "every entity type's allow-list matches the TDD 6.4 table" gains the line `device_session: ["id", "userId", "label", "lastSeenAt"]` (added 2026-11-30, Phase 1 line 2: the test compares the whole map); and `api/test/__snapshots__/openapi.json` is regenerated. Its expected difference is: the four list routes of 8.4; the schemas `Device` and `AdminDevice`; and `device_session` added to the `AuditEvent.channel` enum, the `AuditEntityType` enum and the `channel` enum of the admin audit query. The step-up guard changes nothing in the document. `openapi.test.ts` asserts the routes of the session addresses and enrollment are absent.
- **API boundaries and units (M8).** Exact boundaries, each on both sides: `lastSeenAt + idle == now` is expired; `maxExpiresAt == now` is expired; the limit off; a touch at exactly `TOUCH_INTERVAL_MS`; a purge at exactly `PURGE_AFTER_MS`; `sessionExpiresAt == now` is refused. Every bound of `deviceSessionConfig` (1 and 168 hours, 1 and 365 days, 0 and 3650 days, one past each), and off unless exactly `"on"`. `endByCredentials` by the previous token and by the session alone. `revokeDevice` for `self` and `admin`, an admin's own device through the Account route recorded as `user`. `listDevices` order, expired rows left out, `expiresAt` as the earlier of the two limits; `listAllDevices` refuses a non-admin. The actor and channel of the `limit`, `idle`, `max_age`, `reuse_detected` and `signed_out` records. The spike's encoded paths on the mount test (`/api/device/%74rips`, `/api/device/TRIPS`, `/api/device/trips%2F..%2F..%2Feval`, `/api/device/auth/me%2F..%2Flink`, `/api/device/auth/users/`, `/api/devicex`). The exact `Max-Age` values in seconds. Touch and rotation interleaved (M6): the touch does not retire the new previous token. Every step-up route (7.2) is `404` on the device entrance with a valid session and reachable on the Access entrance.
- **`deviceLabel`** expected values. Platform, first match: `iPad` "iPad"; `iPhone` "iPhone"; `Android` "Android"; `Macintosh` or `Mac OS X` "Mac" (iPadOS in desktop mode sends `Macintosh` and is labelled "Mac": the header cannot tell them apart); `Windows` "Windows"; `Linux` "Linux"; else "Unknown device". Browser, first match: `Edg/` "Edge", `CriOS/` or `Chrome/` "Chrome", `FxiOS/` or `Firefox/` "Firefox", `Safari/` "Safari", else "Browser". A null or empty header is "Unknown device, Browser". The test holds one real user agent for each of: iPhone Safari, iPhone Chrome (CriOS), iPad Safari, Android Chrome, Android Firefox, Mac Safari, Mac Chrome, Mac Edge, Windows Edge, Windows Firefox, Linux Chrome.
- **Web, locks (L13).** Node 25 and later has `navigator.locks`. Every lock case is run twice, with `navigator.locks` stubbed in and stubbed out, so neither depends on the Node version. A lock that never comes back times out after `LOCK_WAIT_MS` (fake timers).
- **Web, design review cases.** One per row of the consolidated 10.2 and 10.3 tables, and in particular: four gate `401`s that arrive after the first exchange settled make one exchange (H2); a renewal in another window (a later `device_exchanged_at`) makes no exchange request; a repeat refused after a newer exchange repeats once more, never a third time; an exchange answered `5xx` reports `unreachable` for a read and nothing for a write, `429` and `403` report `answer`, none reports `signin` or removes the flag (H1); an opaque redirect on the device entrance falls back to the Access entrance; an unmarked device-entrance `404` in `resolveIdentity` falls through to the Access entrance and never reaches `no_access` (M1); `exchange` returns `refused` without a request while `endDevice` runs (M2); `enroll` begins by ending any orphan device (L6); `device_enroll_after` far in the future does not block (L7); a step-up call's Access redirect reports no outcome and `isStepUpNeeded` is true.
- **Web, `auditText.test.ts` (extended).** `channelLabel("device_session")` is "Installed app"; no "via" suffix; the noun "device"; the sentences for create and revoke.
- **Web:** `endDevice` resolves `{ ended: false }` on `429`, `5xx`, `403` and an unmarked `404`; `exchange`, `enroll` and `endDevice` take the same lock; `enroll` ends the device after a `201` when `stale()` or when the confirmation's `id` is not `userId`; an exchange refused with `X-Trips-Device: no-token` sets `device_enroll_after`, and any other refusal does not (10.4a G1; this replaces the earlier 7-day rule); a `401` without `X-Trips-Device: session` is not exchanged; row 4.2 calls `endDevice`.

### 12.1 Acceptance mapping

One row per criterion in FDD 10.

*Merged 2026-12-01.* The single table below holds the files that cover each criterion as built (Phase 3 line 2). The manual ones go to `specs/DEVICE_SESSION_CHECKLIST.md`.

**Audit wording (TDD 9).** `describeEvent` has a device branch.
- An enrollment reads "<actor> signed in the installed app on <label>".
- *Corrected 2026-12-01 (Phase 3 correctness review 1).* A revoke has one sentence per `metadata.reason`. For every reason but `admin`, the actor is the device's own user; for `admin` it is the admin, who never reads as the owner:
  - `signed_out`: "<actor> signed out the installed app on <label>"
  - `user`: "<actor> signed out device <label> from the device list"
  - `admin`: "<admin> signed out device <label> as an admin" (the owner is in the snapshot's `userId`)
  - `idle`, `max_age`, `reuse_detected`, `limit`: "<actor>'s device <label> was signed out: <unused for too long | reached its maximum age | its sign-in was used twice, which can mean it was copied | too many signed-in devices>"

| AC | Covered by | Status |
|---|---|---|
| 1 | Signed-out browser on production after the hosting change. Then a deep link. | Manual |
| 2 | `auth.login.test.ts` | Automated |
| 3 | Install, sign in, open Account. Sign in from a tab on another browser and check it adds no row. | Manual |
| 4 | `services.deviceSessions.test.ts`, `device.security.test.ts`: service token, unknown user, device session | Automated |
| 5 | `device.routes.test.ts`, `web/test/api.test.ts` | Automated |
| 6 | Installed app, reopen the next day. Or set `DEVICE_SESSION_TTL_HOURS` low on a test deploy. | Manual |
| 7, 8 | `services.deviceSessions.test.ts`, `device.routes.test.ts` | Automated |
| 9, 10 | `services.deviceSessions.test.ts`, `device.security.test.ts` | Automated |
| 11, 12 | `device.routes.test.ts`, `services.deviceSessions.test.ts` | Automated |
| 13 | `services.deviceSessions.test.ts`, `device.audit.test.ts` | Automated |
| 14, 15 | `device.mount.test.ts` | Automated |
| 16, 17 | `device.routes.test.ts`, `device.security.test.ts` | Automated |
| 18 | `device.audit.test.ts`, `web/test/auditText.test.ts` | Automated |
| 19 | Desktop Chrome with the app installed: sign out in a tab, open the app, check for the login and for an empty device list afterwards. | Manual |
| 20 | Deploy with `DEVICE_SESSIONS` empty, use the installed app. | Manual |
| 21 | Deploy, open the installed app a day later, compare the footer hash. | Manual |
| 22 | `device.mount.test.ts` (every step-up route), `web/test/api.test.ts` (`stepUp` wrappers), `web/test/stepUp.test.ts`; in the installed app, "Link another email" and inviting someone lead through the login and back. | Automated and manual |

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
  *Amended 2026-11-30 (design security review F6).* A sign-out while the switch is off cannot end the row, so the cookies of a signed-out user would work again once the switch is back on. Two measures: the wrapper's switched-off `404` for `/api/device/session/*` also sends the two clearing `Set-Cookie` lines (no database call, built with the same attributes as 8.1); and **switching back on** is preceded by the sign-everyone-out statement below, so no row from before the switch-off survives. The README's switch steps say so. *(Security re-review N5.)* The same rule holds for the "Trips - Device sessions" Bypass application: while it is missing, a sign-out gets Access's redirect and ends nothing, so re-creating it is preceded by the same statement. No zone redirect rule may match `/api/device/*`.
- **Signing everyone out.** `UPDATE device_sessions SET revoked_at = strftime('%Y-%m-%dT%H:%M:%fZ','now'), revoked_reason = 'admin' WHERE revoked_at IS NULL` with `wrangler d1 execute`. Each device then needs one Access sign-in made after it (10.4b H2). *Amended 2026-12-01 (Phase 3 security re-review):* the time must be ISO with `T` and `Z`, because H2 compares it as text with the token's `iat`; `datetime('now')` (a space, no `Z`) would sort below any same-day `iat` and let older sign-ins enroll.
- *Added 2026-11-30 (gap 14).* **Revoking an Access session no longer signs out an installed app** that has a device: the app does not use the Access session. The README says how a device is ended (the device lists, or the statement above), and the steps of `specs/PWA_DEVICE_CHECKLIST.md` that revoke an Access session to sign the installed app out are amended in Phase 3.
- **Behavior changes to announce** (README rollout notes): the app's files are public; sign-in is a redirect through `/api/auth/login`; the installed app stays signed in while it is used; a new channel appears in the audit history.

## 14. Open Items

1. ~~**Nothing here has been run.**~~ *Resolved 2026-11-30:* the spike ran the conditional `UPDATE ... RETURNING`, the cookie attributes and the header rewrite on local D1 and workerd (`specs/DEVICE_SESSION_SPIKE_RESULTS.md`). Production D1 was not run; the chosen audit form does not depend on `changes()`.
2. **Browsers without Web Locks.** Two windows that exchange at the same moment can leave the browser holding the losing pair. The next request then fails and the user signs in once. The lock prevents it wherever the API exists.
3. **Key binding.** A key pair created on the device and marked non-extractable could sign each exchange, so that a copied cookie would be useless alone. Left out of this version (FDD 13).
4. **Writes on D1.** One row write per device per hour of use, plus one after each exchange. Negligible at this app's size. The interval is one constant.
5. **Device labels** come from the `User-Agent` and will be coarse. Letting the user rename a device is a possible addition.
6. **`CF_Authorization` on the device entrance.** The browser may still send the Access cookie to `/api/device/*`. It is ignored (7.3). FDD 12.2 confirms the Bypass forwards the request as is.
