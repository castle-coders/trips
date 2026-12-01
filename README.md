# Trips

A travel itinerary management app for organizing group trips. Plan flights, lodging, restaurants, activities, and more — with role-based access so trip owners control who can view or edit.

## Architecture

Monorepo with two packages:

- **`web/`** — React 19 SPA (Vite, Tailwind CSS, React Router)
- **`api/`** — Hono REST API on Cloudflare Workers (D1 SQLite, Drizzle ORM)

The web app proxies `/api` requests to the API server during development.

## Getting Started

### Prerequisites

- Node.js 18+
- [Wrangler CLI](https://developers.cloudflare.com/workers/wrangler/) (`npm i -g wrangler`)

### Setup

```bash
# Install dependencies
cd api && npm install
cd ../web && npm install
```

### Database

```bash
cd api

# Generate migrations from schema
npm run db:generate

# Apply migrations locally
npm run db:migrate:local

# (Optional) Open Drizzle Studio
npm run db:studio
```

### Development

Run both servers in separate terminals:

```bash
# Terminal 1 — API (port 8787)
cd api
npm run dev

# Terminal 2 — Web (port 5173)
cd web
npm run dev
```

Open http://localhost:5173. The first registered user is automatically an admin.

The service worker is off under `npm run dev`. To try the offline behavior without it, treat the tab as the installed app: in the browser console run `localStorage.setItem("dev_force_installed", "1")` and reload. The key is read only in development builds (`import.meta.env.DEV`). Stopping the API then makes the app go offline (the dev proxy answers `5xx`, which a read treats as unreachable). Remove the key to go back to a tab.

To run the real worker locally, with the API on port 8787:

```bash
cd web
npm run build:offline-dev
npm run preview                        # http://localhost:4173
```

`build:offline-dev` sets `NODE_ENV=development` for `vite build`, so the dev login works against the local API. **It writes a development build into `dist/`.** Never run `wrangler pages deploy dist` after it without `npm run build` first; the CI workflow always builds fresh. Stop the preview server to see the offline shell. Afterwards, in the browser's developer tools (Application), unregister the worker and clear the site's storage for `localhost:4173`.

### Testing

The API tests run with Vitest inside the Workers runtime (workerd), through `@cloudflare/vitest-pool-workers`. The config is `api/vitest.config.mts`.

```bash
cd api
npm test                               # run the test suite
npx tsc --noEmit -p test/tsconfig.json # typecheck the tests
```

The PRD acceptance tests for the [MCP server](#mcp-server) are in `api/test/acceptance.test.ts`. The checks that need live clients or production Cloudflare (claude.ai, Gemini Spark, a real Access service token, latency from Anthropic and Google networks) can't run offline. They are listed as manual steps in the comment at the bottom of that file. The acceptance tests for [Activity history](#activity-history) are in `api/test/audit.acceptance.test.ts`; the two UI checks (no Activity section for Viewers, "via <client>" on MCP edits) are manual and listed in `specs/AUDIT_TDD.md` section 11.1.

```bash
cd api
npm run check:audit                    # audit_events must stay append-only
```

`check:audit` runs `api/scripts/check-audit-append-only.sh`, a textual scan of `api/src` and `api/drizzle` that fails on any `UPDATE`, `DELETE`, `DROP TABLE` or `TRUNCATE` against `audit_events`, in SQL or through Drizzle. The API deploy workflow runs the same script as its first step after `npm ci`, before the secrets are validated. The test harness under `api/test` is not scanned.

The web tests run with Vitest in Node, with `fake-indexeddb`. The config is `web/vitest.config.ts`.

```bash
cd web
npm test                               # run the test suite
npx tsc --noEmit -p test/tsconfig.json # typecheck the tests
```

The suite covers the pure rules of the offline app: offline set selection, the store, sync, the session and sign-out rules, the connection state, the API client's failure kinds, the banner and screen rules, the install option and display-mode detection, the flags, and the service worker's request filter (against a fake Workbox). Nothing renders React, and nothing runs in a real browser, on a device or against Cloudflare Access. Install, the service worker's precache and fallback, `_headers`, the Access round trip and the read-only screens are checked by hand with [`specs/PWA_DEVICE_CHECKLIST.md`](specs/PWA_DEVICE_CHECKLIST.md), which ends with a table from each acceptance criterion in `specs/PWA_FDD.md` section 10 to its tests and steps. `npm test` in `web/` is not run by CI.

## Roles & Permissions

### Global roles (set by admins)

| Role | Access |
|---|---|
| **admin** | Full system access, user management |
| **editor** | Can be granted edit access to trips |
| **viewer** | Default for new/invited users |

### Trip-level roles (per participant)

| Role | Can do |
|---|---|
| **Owner** | Full control — edit trip, manage participants & invites, CRUD all items |
| **Editor** | CRUD itineraries, expenses, documents. Cannot manage participants or invites |
| **Viewer** | Read-only. Sensitive fields (confirmation numbers, ticket numbers) are stripped from API responses via dedicated view schemas |

## Data Model

All trip content is stored in a single `itineraries` table with type-specific JSON content:

- **Flight** — supports multiple legs, per-leg seat assignments, timezone-aware times
- **Lodging** — check-in/check-out with planned arrival/departure
- **Rail** — train operator, stations, carriage/seat assignments
- **Car** — rental with driver roles per participant
- **Restaurant** — reservation time, party size
- **Transport** — buses, ferries, shuttles
- **Activity** — events with location and time
- **Parking** — facility with entry and exit times (shown as separate timeline entries), space and license plate

Other tables: `trips`, `participants`, `users`, `expenses`, `documents`, `invites`, `service_identities`, and the append-only `audit_events` (see [Activity history](#activity-history)).

## API

OpenAPI docs available at `/docs` when the API is running.

Key endpoint groups:

- `POST /auth/login` | `/auth/register` | `/auth/google` — authentication
- `GET/POST /trips` — trip CRUD
- `GET/POST/PUT/DELETE /trips/:tripId/itineraries` — itinerary management
- `GET/POST/PUT/DELETE /trips/:tripId/participants` — participant management (owners only)
- `GET/POST/DELETE /trips/:tripId/invites` — invite management (owners only)
- `GET/POST/PUT/DELETE /trips/:tripId/expenses` — expense tracking
- `GET/POST/PUT/DELETE /trips/:tripId/documents` — document attachments
- `GET /trips/:tripId/audit` | `/trips/:tripId/audit/:entityType/:entityId` — change history (editors and owners; see [Activity history](#activity-history))
- `GET/POST/PUT/DELETE /admin/*` — user & service identity management (admins only)
- `GET /admin/audit` — change history across all trips and administration (admins only)
- `/mcp` — MCP server for AI agents (see [MCP server](#mcp-server))

### Behavior changes

Seven REST behaviors changed on purpose. The first two came with moving trip, itinerary and expense logic into a shared service layer (`api/src/services/`); the third came with the MCP server's hardening; the last four came with [Activity history](#activity-history), which moved the remaining write paths (participants, documents, invites, users) into the same service layer. All other responses are unchanged.

**Non-members get 404 from itinerary reads.** Before, a signed-in user who was not a participant of a trip could read that trip's itineraries if they knew the trip id. They got `200` with the viewer projection. Now a non-admin who is not a participant gets `404`:

| Endpoint | Before | Now |
|---|---|---|
| `GET /trips/:tripId/itineraries` | `200` with viewer-projected items | `404` `{"error":"Trip not found"}` |
| `GET /trips/:tripId/itineraries/:itineraryId` | `200` with the viewer-projected item | `404` `{"error":"Not found"}`, the same response as for an itinerary that does not exist |

This also applies when a non-admin requests a trip id that does not exist. The list endpoint returned `200 []` before and now returns `404` `{"error":"Trip not found"}`. Participants are unaffected and still get the projection for their role. Admins are also unaffected: they get the full projection on every trip, and the list endpoint still returns `200 []` for a trip id that does not exist.

**Creating a trip adds the creator as Owner.** `POST /trips` now inserts a `participants` row for the creator (`userId`, `email`, `name`, role `Owner`, not traveling) in the same batch as the trip, so both rows are written or neither is. This applies to admins too. The `201` response body is the same trip object as before. As a result, a non-admin creator can now see, edit and delete the trip they created, and the trip shows up in their trip list. Before, they were not a participant and could not read it back. Global viewers still get `403` and nothing is written.

**Account-link errors no longer echo internal messages.** `POST /auth/me/link` and `POST /auth/link` used to return the exception text in a `500` body. They now always return `500` `{"error":"Internal server error"}`, and the detail is logged on the server only. `POST /auth/link/:token/confirm` still answers with its generic HTML error page. When the token's owner no longer exists, all three now answer as for an unknown token (`404` `{"error":"Token not found or already used"}`, or the "Link Not Found" page) before anything is changed.

**A no-op `PUT` no longer bumps `updatedAt`.** `PUT /trips/:tripId`, `PUT /trips/:tripId/itineraries/:itineraryId`, `PUT /trips/:tripId/expenses/:expenseId`, `PUT /trips/:tripId/participants/:participantId`, `PUT /trips/:tripId/documents/:documentId`, `PUT /admin/users/:userId` and `PUT /auth/me` compare the request with the stored row first. When nothing changes, nothing is written: no history entry, `updatedAt` untouched, and the response is the stored row with `200` as before. The MCP `update_itinerary` tool behaves the same way.

**Non-members get `404` from participant and document lists.** `GET /trips/:tripId/participants` used to return the full list to any signed-in user who knew the trip id. It now answers `404` `{"error":"Trip not found"}` for a non-admin who is not a participant, the same as the itinerary endpoints above. `GET /trips/:tripId/documents` already returned `404` and is unchanged. Participants and admins are unaffected.

**Account merge and invite acceptance are atomic.** `POST /admin/users/merge`, the three account-link routes (`POST /auth/me/link`, `POST /auth/link`, `POST /auth/link/:token/confirm`) and `POST /auth/invite/:token/accept` used to run their writes one statement at a time, so a failure half-way left a partly merged or partly accepted account. Each now reads first and then runs every write in one D1 batch, together with its history entry, so all of it is written or none of it is. Responses are unchanged.

**`POST /admin/users/merge` returns `500` on unexpected failure.** It used to return `404` with the internal error text for any failure. Now `404` `{"error":"User not found"}` means exactly that one of the two users does not exist; anything else is `500` `{"error":"Internal server error"}`, with the detail logged on the server only. `400` for merging a user with themselves is unchanged.

Two new migrations, `0011_audit_events.sql` and `0012_audit_client_name.sql`, must be applied before the new code runs. The deploy workflow's **Run Migrations** step does this (`wrangler d1 migrations apply trips-db --remote`); locally, run `npm run db:migrate:local`. The table starts empty and the old code ignores it, so the migrations can go out ahead of the deploy.

### Rollout notes: offline app

The offline app (see [Offline app](#offline-app)) changes how the web app signs in, and what a device keeps. The API gains one route and no migration.

- **Sign-in goes through `/api/auth/login`.** `GET /auth/login?next=<path>` answers `302` to `next` with `Cache-Control: no-store`. It is behind Access, so reaching it forces the login, and the browser comes back to `next`. `next` must be a path on this app of at most 512 characters; anything else (another origin, a backslash, `//`, a percent escape, a `.` or `..` segment, `/api` or a path under it) is answered with `/`. The Worker also answers `GET /api/*` (that literal path, which Access uses as the return address when it has no page to go back to) with `302` to `/`.
- **The app's files are public.** Only `/api/*` is behind Access, so a page load no longer meets the login. See [Cloudflare Access configuration](#cloudflare-access-configuration) and the order of the change under [For operators](#for-operators).
- **The installed app keeps trips on the device.** Nothing is saved until a user installs the app. The first launch after the update in an installed app is a normal start with a connection: it saves the offline set without asking.
- **Account linking.** "Link another email" now ends the Access session with a top-level navigation to the Access logout, with `returnTo` set to the link page, so that the login that follows should ask for the other email and not reuse the current session (to be confirmed on the deployed host, checklist steps IP-44, AN-43 and DT-48).
- **First launch after the update.** A tab or an installed copy of an earlier build loads the new build at its next launch with a connection (navigations go to the network first), and the new offline shell is ready once that launch has finished loading. A signed-out visit goes to the Access login by itself, at most once in 5 minutes, and returns to the same page; backing out shows "Signed out" with a Sign in button, however long you stayed on the login. The page's fonts are now served from the app itself, with no Google requests.

Behavior a user with a good connection will notice:

- A tab or the app brought back after at least 15 minutes with an expired session goes to the login by itself.
- Sign out reads "Signing out...", then returns to the app's own "Signed out" screen. Other windows sign out too.
- Dashboard: Account and Admin open without a full page reload. A failed load shows its error with Retry. The install card appears where the browser allows install. The installed app marks saved trips "Available offline".
- Trip page: a failed reload shows its error with Retry above the content. "Could not load pending invites." and "Could not load users." replace lists that used to look empty. Changing your own role reloads the page.
- A failed read says "No connection". A read that gets no response headers in 5 seconds fails. A server error (`5xx`) on the sign-in check, the trip list, a trip, its participants or its itineraries puts the app in the read-only "Offline" state, with the banner, until a check succeeds (up to 30 seconds).
- Losing the connection or the session while using the app shows the banner and hides the write controls. Open forms stay open with Save disabled.

### Rollout notes: device sessions

The installed app now stays signed in (see [Device sessions](#device-sessions)). One migration (`0013_device_sessions.sql`, a new table the old code ignores) and one Access application are involved, and nothing changes for anyone until the switch is set. The order: deploy the API, create the "Trips - Device sessions" Bypass application, ship the web app, then set `DEVICE_SESSIONS` and run "Deploy API".

- **First start of an installed app after the switch.** It has an Access session and no device, so it enrolls itself: no prompt, one extra request, and a row appears under "Signed-in devices". From then on it uses `/api/device/*` and exchanges when its session runs out. A new build reaches it at its next launch with a connection, with no login.
- **A browser tab does not change.** It never enrolls, never calls `/api/device/*` for data, and keeps the Access session and its length. Signing out or signing in as another user in a tab of the same browser also ends the installed app's device there (Android, desktop Chrome).
- **Revoking an Access session no longer signs out an installed app that has a device.** The app does not use the Access session. End the device from a list, or sign everyone out; for a lost phone do both that and the Zero Trust revoke. A tab is still signed out by the revoke.
- **Some actions in the installed app need a fresh Access sign-in** and show "Sign in again to do this" (see the list under [Device sessions, for users](#for-users-1)).
- **A new audit channel**, "Installed app", appears in the Activity history and in Admin's channel filter.
- **Switched off, the installed app behaves as before.** It falls back to the Access session at its next request.

## Activity history

Every create, update and delete of trip data is recorded in an append-only history: who made the change, through which channel, when, and the field-level before and after values. Rows in `audit_events` are only ever inserted, never updated or deleted, and they carry no foreign keys, so the history of a trip or user survives deleting that trip or user. Rows that existed before this feature shipped have no history until they are first edited; a backfill of synthetic "created" entries is an open decision in `specs/AUDIT_PRD.md` section 11 and there is no backfill script.

**What is recorded.** Trips, itinerary items, expenses, participants, documents and invites (created, changed, deleted, and for invites, accepted). Deleting a trip records one entry for the trip with a snapshot of the trip row and the counts of deleted items; the deleted items are not recorded one by one. Administration is recorded too, visible only to admins: users (created, changed, deleted, merged, including a user editing their own name), email addresses (linked, unlinked, made primary), service identities (created, deleted), OAuth clients (created, deleted) and connected-app grants (revoked). Snapshots copy only an allow-list of columns per entity type (`SNAPSHOT_COLUMNS` in `api/src/services/audit.ts`): confirmation numbers, ticket numbers and document URLs are included; password hashes, invite and link tokens, OAuth tokens and client secrets never are. Each entry keeps the actor's name and email as they were at the time, so it still reads correctly after the user is renamed, merged or deleted.

**Who can see it.** Editors and Owners of a trip, and admins. Viewers never see history: the Activity section and the History buttons are not rendered for them, and the API refuses them independently with `403`. There is no MCP tool for reading history.

**Trip page.** An **Activity** section at the bottom of the trip page, collapsed by default. Open it to see the trip's entries newest first, with filters for **Person** (participants who have an account), **Item type** (trip, itinerary item, expense, participant, document, invite) and a **From**/**To** date range, and a **Load more** button at the end of each page. Each itinerary card and each participant row also has a **History** button that opens the same list for that one item. The section reloads after any edit made on the page.

**What an entry shows.** A sentence such as "Alice changed Flight UA123 SFO to NRT leg 1 departure time from Apr 10, 8:30 AM to Apr 10, 9:45 AM" or "Carol deleted participant Dave". Expanding an entry lists every changed field with its old and new value; for a create or delete it lists the item's fields instead. The footer of an expanded entry shows the actor's email and the channel (Web, MCP (OAuth), MCP (service token), Service token, Dev).

**Edits made through Claude or another MCP client** are attributed to the person the client was acting for, and the entry carries a **via `<client name>`** badge: the OAuth client's registered name (for example "Claude") in Stage 2, or the service token's common name in Stage 1 and for a service token calling the REST API. A client registered without a name shows its client id instead. The MCP write tools (`create_trip`, `create_itinerary`, `update_itinerary`, `add_expense`) go through the same service functions as the REST routes, so their entries are identical to REST entries except for the channel and client.

**Admin page.** An **Audit log** section after OAuth clients lists every entry across all trips, newest first, including administration entries and entries for trips that no longer exist. Filters: **Trip id** (a UUID), **Person**, **Channel**, **Client id**, **Entity type**, **Action**, **From** and **To**. An expanded row also shows the raw `before`, `after`, `changes` and `metadata` JSON and the Cloudflare `requestId` (the request's `cf-ray`), which only admins receive.

### History endpoints

All three return the same page shape, `{ "events": [...], "nextCursor": "<opaque>" | null }`, newest first. They are in the OpenAPI document at `/docs`.

| Endpoint | Who | Query parameters |
|---|---|---|
| `GET /api/trips/{tripId}/audit` | Editor or Owner on the trip, or admin | `cursor`, `limit`, `entityType`, `entityId`, `actorUserId`, `action`, `since`, `until` |
| `GET /api/trips/{tripId}/audit/{entityType}/{entityId}` | Editor or Owner on the trip, or admin | `cursor`, `limit`, `actorUserId`, `action`, `since`, `until` |
| `GET /api/admin/audit` | admin | all of the above plus `tripId`, `channel`, `clientId` |

- **Pagination.** `limit` is the page size: default 50, maximum 200 (a larger or non-integer value is `400`). When more rows remain, `nextCursor` is set; pass it back as `cursor` to get the next page. The cursor is opaque and encodes the position in the log, so pages don't repeat or skip rows while new entries arrive. A malformed cursor is `400` `{"error":"Invalid cursor"}`.
- **Filters.** `entityType` is one of `trip`, `itinerary`, `expense`, `participant`, `document`, `invite`, `user`, `user_email`, `service_identity`, `oauth_grant`, `oauth_client`. `action` is one of `create`, `update`, `delete`, `accept`, `merge`, `link`, `unlink`, `set_primary`, `revoke`. `since` and `until` are ISO 8601 timestamps with a time zone (a bare date is `400`), inclusive on `createdAt`. `channel` is one of `web`, `service_token`, `mcp_stage1`, `mcp_oauth`, `dev`. The two trip endpoints only ever return that trip's entries, whatever filters are passed; administration entries have no trip and are reachable only through `/api/admin/audit`.
- **Status codes.** A Viewer on the trip gets `403` `{"error":"Forbidden"}`. A non-admin who is not a participant gets `404` `{"error":"Trip not found"}`, the same as for a trip that does not exist. A non-admin on `/api/admin/audit` gets `403`. Admins are treated as Owner on every trip with no existence check, so they can read a deleted trip's history through either the trip endpoint or `/api/admin/audit`.
- **Event fields.** `id`, `createdAt`, `actorUserId` (kept after the user is deleted; null only for imported rows), `actorName`, `actorEmail`, `actorRole`, `channel`, `clientId`, `clientName`, `tripId` (null for administration entries), `entityType`, `entityId`, `entityLabel`, `action`, `before`, `after`, `changes` (`{ "<path>": { "from"?, "to"? } }`; a missing side means the path did not exist) and `metadata`. `requestId` is present only on `/api/admin/audit`.

## MCP server

The API also serves a [Model Context Protocol](https://modelcontextprotocol.io) server, so AI agents can read and edit trips through tools instead of raw REST calls. The tools call the same service layer as the REST routes (`api/src/services/`), so they enforce the same trip roles and the same Viewer projection.

The same Worker serves the MCP server in two ways:

| | Stage 1 | Stage 2 |
|---|---|---|
| Endpoint | `/api/mcp` on the app host, served by the existing `/api/*` Worker route | `/mcp` on a dedicated MCP hostname (`${MCP_PUBLIC_URL}`) |
| Auth | Cloudflare Access (service token), through the same `authMiddleware` as the REST API | OAuth 2.1 bearer token issued by the Worker itself |
| For | Clients that can send custom HTTP headers: Claude Code, the MCP Inspector, curl, local scripts | Any MCP client with OAuth: Claude Code, claude.ai, Claude Desktop and mobile, Gemini Spark, Gemini CLI |
| Scopes | Always `trips:read` and `trips:write` | What the user approved on the consent page |

- **Transport:** Streamable HTTP, stateless, on both endpoints. Each request builds a fresh server, and the user is reloaded from D1 on every request, so a role change applies to the next call. If the user has been deleted, the next request gets `401`: in Stage 1 from `authMiddleware`, in Stage 2 as `invalid_token` with the same `WWW-Authenticate` challenge as a bad token.
- **Stage 1 auth:** requests that don't resolve to an existing user get `401` before any MCP handling.
- **Stage 2 auth:** requests without a valid bearer token get `401` with a `WWW-Authenticate` header that points the client at the discovery metadata, which starts the sign-in. See [Stage 2: OAuth on the MCP hostname](#stage-2-oauth-on-the-mcp-hostname).

Stage 2 is off until it is configured: with `MCP_HOST` empty (the committed default), every request is served by the existing app.

### Tools

| Tool | Scope | Required trip role | Read/write |
|---|---|---|---|
| `get_me` | `trips:read` | none | read |
| `list_trips` | `trips:read` | none (returns only trips you belong to) | read |
| `get_trip` | `trips:read` | Viewer | read |
| `search_itineraries` | `trips:read` | Viewer (searches only trips you belong to) | read |
| `list_expenses` | `trips:read` | Viewer | read |
| `create_trip` | `trips:write` | none (global role `editor` or `admin`; global viewers are refused) | write |
| `create_itinerary` | `trips:write` | Editor | write |
| `update_itinerary` | `trips:write` | Editor | write |
| `add_expense` | `trips:write` | Editor | write |

Read tools carry the MCP annotation `readOnlyHint: true`. All tools set `destructiveHint: false`, and there is no delete tool. `update_itinerary` is idempotent. `create_trip`, `create_itinerary` and `add_expense` are not, so each call creates a new record. `create_trip` makes the caller the trip's Owner.

**Scopes.** Each tool checks its scope before it runs, read tools included. Stage 1 grants every caller both `trips:read` and `trips:write`, so in Stage 1 only the trip role limits what a caller can do. In Stage 2 the token carries only the scopes the user ticked on the consent page, and both the scope and the trip role must allow the call.

**Roles.** "Editor" in the table means Editor or Owner. Admins are treated as Owner on every trip. A trip you don't belong to looks the same as a trip that doesn't exist: the tool returns `Trip not found`.

**Viewer projection.** A caller with the Viewer role on a trip gets itineraries with confirmation numbers and traveler ticket numbers removed. That applies in `get_trip` and `search_itineraries`. A search across several trips projects each item for your role on that item's trip. Seat assignments are still visible to Viewers. Editors and Owners see every field.

**Search limits.** `search_itineraries` returns at most `limit` items (default 50, max 200). `text` is a case-insensitive substring of at most 40 characters. The search loads at most 1000 candidate rows from the database; when there are more, `truncated` is `true` and `total` is a lower bound. The cap is applied before the date filter and the time sort, so a truncated search with `from`/`to` can miss matching items. Narrow it with `tripId`, `types` or `text`. D1 rejects `LIKE` patterns longer than 50 bytes, so text that grows past that once `%`, `_` and `\` are escaped (or that uses multi-byte characters) is refused with `Search text is too long; use a shorter phrase`.

**Errors.** Tool failures come back as MCP tool errors (`isError: true`) with a short message, for example a missing scope, `Trip not found`, `Forbidden`, or a validation error listing the invalid fields. Any unexpected error comes back as `Internal error`, and the details are logged on the server only. The server also checks each tool's result against the tool's output schema before sending it. A result that doesn't match comes back as `Internal error` too, so schema details never reach the client.

### Rate limit

`/api/mcp` and the Stage 2 `/mcp` endpoint are limited to 120 requests per 60 seconds per user, through the `MCP_RATE_LIMITER` binding in `api/wrangler.toml`. The limit is keyed on the resolved Trips user id, not the IP address, and both endpoints share it. It counts every HTTP request to the endpoint, not only tool calls. Over the limit, the endpoint answers `429` `{"error":"Too many requests"}`. If the binding is missing, no limit is applied.

On the MCP hostname, `/authorize`, `/callback`, `/oauth/token` and `/oauth/register` are also limited to 30 requests per 60 seconds per IP address (`cf-connecting-ip`), through the `OAUTH_RATE_LIMITER` binding. Over the limit, these paths answer `429` `{"error":"Too many requests"}`. The `/.well-known/` metadata is not rate-limited.

### Audit log

This is the Worker request log. The data changes a tool makes are also recorded in the [Activity history](#activity-history), with the channel and client name.

Every tool call writes one line to the Worker logs (Workers observability is enabled in `wrangler.toml`):

```
[mcp] tool=<name> user=<user id> trip=<trip id or -> scopes=<comma-separated scopes> ok=<true|false> err=<code or -> ms=<duration>
```

`trip` comes from the call's `tripId` argument, or is `-` when there isn't one. `err` is `-` on success. On failure it is `scope`, a service error code (such as `not_found`, `forbidden` or `validation`), `internal`, or `output`. Unexpected errors also log a second `[mcp] tool=<name> internal error: ...` line, with the error message stripped of control characters and clipped to 200 characters. `output` means the tool ran but its result failed the output schema check. It appears on an extra line, `[mcp] tool=<name> user=... trip=... scopes=... ok=false err=output paths=<schema paths>`, logged after the tool's own line (which still reads `ok=true`). It names the failing fields but never their values. Tool log lines don't include credentials or the `X-Dev-User-Email` value.

The Stage 2 sign-in flow logs `[oauth] event=<authorize|consent|upstream|error> ...` lines with the client id, the consent decision and approved scopes, the sign-in step, the user id once known, and OAuth error codes. They never include tokens, authorization codes, PKCE verifiers, state, client secrets or email addresses.

### Connecting (Stage 1: Cloudflare Access service token)

1. **Create a service token.** In Zero Trust → Access → Service Auth → Service Tokens, create (or reuse) a token for the MCP client. Keep its Client ID and Client Secret out of the repo, for example as `TRIPS_CF_ID` and `TRIPS_CF_SECRET` in the client's environment.
2. **Allow the token on the Trips Access application.** Add a policy with action **Service Auth** that includes the token, next to the existing External Evaluation policy (see [Cloudflare Access configuration](#cloudflare-access-configuration)).
3. **Map the token to a user.** A service token has no email, so `authMiddleware` looks it up in `service_identities`. Access sets `sub` to `""` for service tokens, so the middleware uses the token's `common_name` (its Client ID) as the subject and matches it against `cfAccessSubject`. As an admin, call:

   ```
   POST /api/admin/service-identities
   { "cfAccessSubject": "<token common_name>", "commonName": "<token common_name>", "userId": "<user id>" }
   ```

   The token then acts as that user, with that user's global role and trip roles. A subject can be mapped only once (`409` otherwise).
4. **Add the server to Claude Code:**

   ```bash
   claude mcp add --transport http trips "${TRIPS_MCP_URL}" \
     --header "CF-Access-Client-Id: ${TRIPS_CF_ID}" \
     --header "CF-Access-Client-Secret: ${TRIPS_CF_SECRET}"
   ```

   `TRIPS_MCP_URL` is `https://<app-host>/api/mcp`.
5. **Verify.** Call `get_me` and check that it returns the mapped user.

### Stage 2: OAuth on the MCP hostname

- **Dedicated hostname.** Stage 2 runs on its own hostname (`MCP_HOST`), routed to the same Worker. The Worker dispatches on the hostname: requests to `MCP_HOST` go to the OAuth provider, everything else keeps the `/api` behavior. A separate hostname is needed because OAuth discovery metadata must sit at `/.well-known/` on the origin root, and no Access application may cover it.
- **OAuth 2.1 with PKCE `S256`**, implemented with [`@cloudflare/workers-oauth-provider`](https://github.com/cloudflare/workers-oauth-provider). Clients register through Dynamic Client Registration, identify themselves with a client metadata document URL, or use a static client an admin created.
- **Consent page.** The Worker shows the app's name, who publishes it (or a note that it is self-registered and can't be verified), the host it will send you back to, a warning when that is a program on your computer (loopback redirect), and one checkbox per scope. Deny, or approving with nothing ticked, sends the app an `access_denied` error.
- **Sign-in through Cloudflare Access.** After you approve, the Worker sends you to a Cloudflare Access for SaaS OIDC application, where you sign in as usual. The Worker verifies the returned ID token and looks up its email in `user_emails`. **The user must already exist**: an unknown email gets an "Account not registered" page and nothing is created.
- **Scopes.** `trips:read` (view trips, itineraries and expenses), `trips:write` (create and update, never delete) and `offline_access` (stay connected while you are away). `trips:read` and `offline_access` are ticked by default; `trips:write` is not, so tick it to let the app make changes. The page offers only the scopes the app asked for (all three if it asked for none), and a forged form can't add others.
- **Token lifetimes.** Access tokens last 1 hour. Refresh tokens rotate on every use. A grant stays alive as long as it is refreshed at least once every 30 days, with no absolute cap.
- **Revocation.** Disconnecting an app from the Account or Admin page deletes the grant and its tokens. The app's next `/mcp` call gets `401` and its refresh token stops working, so it must sign in again.
- **Deleted and merged users.** Deleting a user (`DELETE /api/admin/users/{userId}`) revokes all of that user's grants first. Merging accounts, by an admin or through account linking, revokes the grants of the account that is merged away; the kept account's grants are untouched. Apps that were connected under the merged-away account must reconnect, signing in as the kept account. If revoking fails, the delete or merge stops with `500` and nothing is changed. A token whose user no longer exists gets `401` `invalid_token`.

### Stage 2 endpoints

All on `https://${MCP_HOST}`:

| Path | Purpose |
|---|---|
| `/mcp` | MCP endpoint (Streamable HTTP). Needs `Authorization: Bearer <access token>` |
| `/.well-known/oauth-protected-resource/mcp` | Protected resource metadata (RFC 9728). Its `resource` equals `MCP_PUBLIC_URL` exactly |
| `/.well-known/oauth-authorization-server` | Authorization server metadata (RFC 8414) |
| `/oauth/register` | Dynamic Client Registration (RFC 7591) |
| `/authorize` | Consent page (`GET`) and consent decision (`POST`) |
| `/callback` | Return from the Cloudflare Access for SaaS sign-in |
| `/oauth/token` | Code exchange and refresh |

- **Tokens only in the header.** A request to any path on the MCP hostname with a `token`, `access_token` or `apiKey` query parameter (any case) gets `400` `invalid_request`, before any other handling. Cloudflare's own request logs still record the URL, so never put a token in one.
- **Redirect allow-list.** Every client redirect URI must be one of:
  - `https://claude.ai/api/mcp/auth_callback`
  - `https://vertexaisearch.cloud.google.com/oauth-redirect`
  - any path under `https://oauth-redirect.googleusercontent.com/`
  - loopback `http://localhost[:port]/...` or `http://127.0.0.1[:port]/...`

  Registration with any other URI fails with `invalid_redirect_uri`. The list is checked again at `/authorize` for every client, including static and metadata-document clients; a mismatch shows an error page and never redirects. URIs must be written in canonical form (lowercase host, no userinfo, no fragment, no extra port on the https targets).

### Connecting (Stage 2: OAuth)

`${MCP_PUBLIC_URL}` is `https://<mcp-host>/mcp`. Enter it exactly: the client compares it with the `resource` in the discovery metadata. In every client the sign-in opens a browser for the consent page and then the Cloudflare Access sign-in.

**Claude Code**

```bash
claude mcp add --transport http trips "${MCP_PUBLIC_URL}"
```

Then run `/mcp` inside Claude Code to sign in. Claude Code registers itself with a loopback redirect such as `http://localhost:<port>/callback`. A different port on later sign-ins is fine, but the host (`localhost` and `127.0.0.1` are not interchangeable) and the path must stay the same as when it registered. No `callbackPort` setting is needed. If you also keep a Stage 1 entry, give one of them a different name.

**claude.ai, Claude Desktop and Claude mobile**

Settings → Connectors → Add custom connector, and enter `${MCP_PUBLIC_URL}`. Claude registers itself (Dynamic Client Registration or a client metadata document) with the `https://claude.ai/api/mcp/auth_callback` redirect and opens the consent page.

**Gemini Spark**

1. In gemini.google.com, open **Settings & help** → **Connected Apps** → **Custom apps for Spark** → **Add a custom app**.
2. Enter `${MCP_PUBLIC_URL}`.
3. If Gemini asks for a client ID and secret, an admin creates a static client in **Admin → OAuth clients** (or with `POST /api/admin/oauth-clients`, see [Connected apps and OAuth clients](#connected-apps-and-oauth-clients)) using the exact redirect URI Gemini shows (it must be one of the two Google entries on the allow-list), then copies the client ID and secret into Gemini. **The secret is shown once.** Otherwise Gemini registers itself.
4. Sign in through Cloudflare Access and approve. Keep `offline_access` ticked for scheduled routines, and tick `trips:write` if Spark should make changes.
5. Use the tools in chat or from recurring routines.

**Gemini CLI**

Add `${MCP_PUBLIC_URL}` as a remote HTTP MCP server and sign in when prompted. The CLI uses a loopback redirect (`http://localhost:<port>/...`), which is on the allow-list.

### Connected apps and OAuth clients

- **Account page → Connected apps:** lists the apps you connected (name, permissions, connected date) with a **Revoke** button.
- **Admin page → Connected apps:** every user's grants, with the user's email, and a revoke action per row.
- **Admin page → OAuth clients:** lists stored clients (static and dynamically registered, never their secrets), creates a static client and deletes a client. Creating one shows the client ID and secret once; the secret is stored only as a hash and cannot be shown again. If it is lost, delete the client and create a new one. Deleting a client also revokes all of its grants.

The pages call these endpoints on the main hostname:

| Endpoint | Guard | Description |
|---|---|---|
| `GET /api/auth/me/grants` | signed in | Your grants, newest first |
| `DELETE /api/auth/me/grants/{grantId}` | signed in | Revoke one of your grants. `404` if it isn't yours |
| `GET /api/admin/grants` | admin | Every user's grants |
| `DELETE /api/admin/grants/{userId}/{grantId}` | admin | Revoke any grant. The owner's `userId` is required |
| `GET /api/admin/oauth-clients` | admin | Stored clients, without secrets |
| `POST /api/admin/oauth-clients` | admin | Create a static confidential client. Body: `clientName`, `redirectUris` (1 to 10, each on the allow-list), optional `tokenEndpointAuthMethod` (`client_secret_basic`, the default, or `client_secret_post`). The `201` response is the only place the `clientSecret` appears |
| `DELETE /api/admin/oauth-clients/{clientId}` | admin | Delete a client and revoke its grants. Clients identified by a metadata document URL are not stored and give `404`; revoke their grants instead |

While Stage 2 is not configured (`MCP_PUBLIC_URL` empty), the list endpoints return `[]` and the others return `503` `{"error":"OAuth is not configured"}`.

### Local development

`api/.dev.vars` is committed with `DEV_MODE=true`, so `npm run dev` (`wrangler dev`, port 8787) accepts an `X-Dev-User-Email` header instead of Cloudflare Access. This works for both the REST API and `/api/mcp`.

```bash
# Terminal 1
cd api
npm run dev

# Terminal 2: register the local server with Claude Code
claude mcp add --transport http trips-local http://localhost:8787/api/mcp \
  --header "X-Dev-User-Email: <your seeded email>"
```

To try the tools interactively, run the MCP Inspector:

```bash
npx @modelcontextprotocol/inspector
```

In the Inspector, choose the **Streamable HTTP** transport, enter `http://localhost:8787/api/mcp`, and add the same `X-Dev-User-Email` header.

The dev header works only when `DEV_MODE` is set and the email is already in the `user_emails` table of your local database. An unknown email gets `401`, and no user is created.

**Stage 2 locally.** `wrangler dev` rewrites every request URL to a single host, so one process can't serve both the app and the MCP hostname. Run Stage 2 as its own `wrangler dev` process next to the normal one. `api/.dev.vars.example` lists every name.

1. Create a **dev** Access for SaaS OIDC application (never reuse the production one) with the redirect URL `http://localhost:8788/callback` and a policy that lets your account in.
2. Put the Stage 2 values in `api/.dev.vars.local` (gitignored): `MCP_HOST=localhost`, `MCP_PUBLIC_URL=http://localhost:8788/mcp`, the three `ACCESS_*` endpoint URLs, `ACCESS_ISSUER`, and the `ACCESS_CLIENT_ID` and `ACCESS_CLIENT_SECRET` of the dev app. Plain `wrangler dev` reads only `.dev.vars`, so pass both files; the later one wins.
3. Start the Stage 2 process:

   ```bash
   cd api
   npx wrangler dev --port 8788 \
     --env-file .dev.vars --env-file .dev.vars.local \
     --local-upstream localhost:8788
   ```

   `--local-upstream` makes the Worker see `http://localhost:8788/...`, which matches `MCP_HOST` and `MCP_PUBLIC_URL`. Keep `npm run dev` on port 8787 for the web app.
4. Connect the MCP Inspector or `claude mcp add --transport http trips-dev http://localhost:8788/mcp`.

The local D1, `OAUTH_KV` and rate limiters are simulated by `wrangler dev`. The dev proxy also rewrites `localhost` origins inside response headers such as `Location` and the `resource_metadata` pointer, so when you register a test client by hand, use `http://127.0.0.1:<port>/...` redirect URIs. The port in step 1 can be any free port, as long as the Access redirect URL, `MCP_PUBLIC_URL`, `--port` and `--local-upstream` all use the same one.

## Offline app

Trips can be installed as an app. The installed app keeps a copy of your current and upcoming trips on the device, and with no connection it still opens and shows them: header, participants and the full itinerary. Offline is read-only. Editing needs a connection.

### For users

**Install.**

- **iPhone and iPad (Safari).** Open the site, tap Share, then Add to Home Screen. The Dashboard shows the same two steps in a card, with a "Got it" button.
- **Android (Chrome).** Use the "Install app" button on the Dashboard card or on the Account page, or the browser's menu (Install app or Add to Home screen).
- **Desktop Chrome or Edge.** Use the "Install app" button, or the install icon in the address bar. The tab moves into the new app window, and the app reloads itself once at that moment so that it starts saving trips.

Install is offered only in a browser tab, and only where the browser allows it. "Not now" and "Got it" hide the card in that browser; the Account page, under Offline, keeps the install button, or points to the browser's install menu once the browser has used up its prompt. The card says "Open your trips without a connection. Install Trips and it keeps your current and upcoming trips on this device."

**Where trips are saved.** Only in the installed app. It never asks and has no switch: its first start with a connection saves your trips. A browser tab saves no trips and no identity, so on a shared or borrowed browser a tab keeps nothing. Installing is the consent.

**Which trips.** The trips you can see that have no end date or ended no more than 3 days ago (by the device's calendar), at most 50: trips with a start date first, by start date, then trips without one. An admin's device keeps every trip that has not ended. A trip card shows "Available offline" when its copy is saved, and a trip page shows "Saved {time}" under the dates when it is showing a saved copy.

**How they stay current.** The installed app syncs when it starts with a connection, when the connection returns, when it comes back to the foreground after 15 minutes, when you open a trip, after you save a change, and when you press "Sync now" on the Account page. It does not sync while closed, so a saved copy is as new as the last time the app was open with a connection. A device that has not synced for 30 days is emptied at the next start. Being removed from a trip, or being made a Viewer, reaches a device only at its next sync.

**What is stored.** Plain, unencrypted records in the browser profile, protected only by the device's own account and encryption. For Editors and Owners they include confirmation numbers, ticket numbers, addresses and license plates. Viewers' copies have none. Invites, activity history, the user list and admin data are never saved.

**What works without a connection.** The installed app opens, shows the Dashboard (Upcoming and Past trips that are saved; Past lists only trips that ended in the last 3 days, because the store keeps nothing older, and shows "Older trips need a connection.") and each saved trip, read-only: no "+ New Trip", no edit, delete or participant controls, no "+ Add Item", no History buttons, no Activity section, no invite controls. The Account page shows the Offline section: the number of saved trips, the last sync, whether storage is persistent, and a line that signing out removes the saved trips. "Sync now" appears only with a connection.

**What does not.** Admin, invitations and the rest of the Account page need a connection ("A connection is needed to open this page." with a "Go to trips" link). Maps and provider links need a connection. A trip that is not saved shows "This trip isn't saved on this device. Connect to open it." in the installed app and "A connection is needed to open this trip." in a tab. In a tab with no connection, the app shows the "You're offline" screen with Retry and no trips. After you have signed out, a tab opened with no connection shows "Signed out" ("You have signed out of Trips.") with Sign in and Retry instead, and it stays after Retry until there is a connection. A tab page that is already showing live data when the connection drops keeps it, read-only; a page opened without a connection says "A connection is needed to load your trips." or "A connection is needed to open this trip."

**Banners and screens.** A banner sits at the top of every page while the app is not live, with a Retry or Sign in button:

| Banner | Where | Meaning |
|---|---|---|
| Offline. Trips are saved only in the installed app. | Browser tab | No connection. A tab has no saved trips. |
| Offline. Showing trips saved {time}. | Installed app | No connection, or the server is failing. You are reading saved copies, last synced at {time}. |
| Offline. No trips are saved on this device. | Installed app | No connection and nothing is saved yet. |
| Offline. | Installed app | No connection; what is saved is not known yet. |
| Signed out. Showing trips saved {time}. | Installed app | The session expired. Saved trips stay readable. "Sign in" renews it. |
| Signed out. | Either | The session expired and nothing is saved, or this is a tab. |

The app checks again by itself when the browser reports a connection, when you return to it, and every 30 seconds while it is visible, so the banner goes away within about 30 seconds of the connection returning. A read that gets no answer in 5 seconds counts as no connection, and so does a server error (`5xx`) on the sign-in check, the trip list, a trip, its participants or its itineraries. While the banner shows, write controls are hidden; a form that was already open stays open, with its contents, and its Save button is off with "No connection. Your changes are kept."

Full-page screens: "You're offline" (A connection is needed to open Trips.) with Retry; "Signed out" (Sign in to open your trips.) with Sign in; "No access" (This account does not have access to Trips.) with Sign out; "Something went wrong" (Trips could not be opened. Try again.) with Retry.

**Signing in again.** The app's files load without a session. When you open the app, or bring it back after at least 15 minutes, with a connection and an expired session, it goes to the Access login by itself, at most once in 5 minutes, and returns to the same page. It never does that while you are reading, nor on an invite link: an invitee may not have an account yet, so the invite page signs in through the "Invites & Linking" application instead (see [How it works](#how-it-works)). If you back out of the login, you land on "Signed out" and the saved trips stay readable; press "Sign in" to try again. A back-out is honoured however long you stayed on the login (for example, waiting for a one-time PIN): returning to the same window never starts another automatic attempt, after an automatic login or after a tap on "Sign in". Closing the app and opening it more than 5 minutes later is a fresh start and makes one. How to back out depends on the device: on an iPhone use Close, on desktop the X in the bar above the login, and on Android the X at the top of the login. Android's system Back button does not return to the app: Chrome skips the page that went to the login, so Back closes the installed app. Open it again within 5 minutes and it shows the banner and the saved trips. On an iPhone, the installed app signs in separately from Safari, because the two do not share storage. On Chromium, a tab and the installed app share the saved trips and the session.

**Signing out.** "Sign out" reads "Signing out..." and removes the saved trips and the saved identity from the device first, then ends the Access session and returns to the app's own "Signed out" screen, which has a Sign in button. The app does not go to the login by itself after an explicit sign-out. Without a connection the trips are removed at once, and the Access session is ended the next time the app opens with a connection. Other windows of the app sign out too, and on Chromium signing out in a tab empties the store of the installed app. Signing in as a different user empties it as well.

### For operators

**Hosting change, in this order.**

1. Deploy the Worker (it has `GET /auth/login`, and answers the literal `GET /api/*` with a redirect to `/`) and the web app. While the "Trips" Access application still covers the whole hostname, both are inert.
2. Only then change the "Trips" Access application's domain from `<host>` to `<host>/api/*` (see [Cloudflare Access configuration](#cloudflare-access-configuration)).

To roll back, widen the Access application back to `<host>` first, then revert the code. Reverting the code first would leave the previous code running behind an Access application that no longer covers the app's files.

**Nothing may touch the public files.** `/`, `/assets/*`, `/sw.js`, the manifest and the icons must not be challenged or rewritten: no Access application, WAF challenge, Bot Fight Mode, Rocket Loader or injected analytics. In particular, Cloudflare Web Analytics with automatic setup injects a script (`static.cloudflareinsights.com/beacon.min.js`) into the pages that browsers load, and runs it on the origin that holds the saved trips: turn it off, or its automatic setup, for the zone and for the Pages project. `curl` does not show the injected script; check in a desktop browser tab with the service worker bypassed (device checklist step OP-02). The service worker precaches whatever those URLs return. After a deploy, the offline shell is updated on a device only once a launch with a connection has finished loading.

**Headers.** `web/public/_headers` sets, for every path, `X-Frame-Options: DENY` and `Content-Security-Policy: frame-ancestors 'none'`, and `Cache-Control: no-cache` for `/sw.js`. Check with `curl -sI https://<host>/`, `https://<host>/trips/x` and `https://<host>/sw.js`: all three must show the two framing headers. As observed on the deployed site, the zone's Browser Cache TTL replaces the `no-cache` on `/sw.js`, so it answers `Cache-Control: max-age=14400` with edge status `REVALIDATED`. Updates still arrive, because the registration uses `updateViaCache: "none"`, which makes the browser skip its HTTP cache when it checks `/sw.js`. To get `Cache-Control: no-cache` there, set the zone's Browser Cache TTL to "Respect Existing Headers", or add a Cache Rule for `/sw.js`; `curl -sI` then shows `no-cache`. Either result is acceptable.

**Kill switch.** Set `selfDestroying: true` in the options of `VitePWA` in `web/vite.config.ts` and deploy. The plugin then emits a worker that unregisters itself and deletes its caches; every client picks it up on its next load. Every window it controls reloads once, so unsaved input in an open window is lost. It does not delete saved trips: signing out or the 30-day limit does. Leave it deployed long enough for devices that are opened rarely. This is different from a rollback or a revert, which restores the previous code and leaves the worker that was already installed in place; only the kill switch removes it. Never deploy a build with no `sw.js`: the single-page fallback would answer `/sw.js` with HTML, and old workers would stay.

**What the app stores.** Only the installed app stores trips: IndexedDB database `trips-offline` (object stores `meta` and `trips`), unencrypted. Five `localStorage` keys `offline_owner_id` (the owner's user id), `offline_install_card_dismissed`, `offline_signout_pending` (`1`, or the time of the last trip to the logout), `offline_wipe_pending` and `offline_auto_signin_at` (a time, or `signed_out` after an explicit sign-out). One `sessionStorage` key, `offline_login_attempt` (`1`, per window), marks that the window went to a login, so backing out of it does not send the window there again. Limits: 3 days after a trip ends, 30 days without a sync, 50 trips. Nothing from `/api/` is written to Cache Storage; the service worker leaves `/api/*` and `/cdn-cgi/*` alone.

**Configuration.** No new Worker vars, secrets, bindings or migrations. The deploy workflows are unchanged.

For local use see [Development](#development); for tests, [Testing](#testing).

## Device sessions

By default a person stays signed in for as long as the Cloudflare Access session lasts, 24 hours, in every browser. Device sessions give the installed app a longer life. Its device holds a long-lived token that is traded for a new session of standard length (24 hours) whenever the old one has run out, with no login. A browser tab does not get one. The feature is off until the operator switches it on (see [For operators](#for-operators-1)).

### For users

**Staying signed in.** The installed app stays signed in while you use it. It asks for a sign-in again after 30 days without use, or after 180 days at the latest, however often you use it. Opening the app on day 29 starts a new 30 days. Using it without a connection does not count: a phone that is offline for more than 30 days needs one sign-in when it is back. A browser tab is unchanged and keeps the Access session and its length. On an iPhone the installed app signs in separately from Safari, because the two do not share storage; on Android and desktop Chrome a tab and the installed app share their sign-in.

**Signed-in devices.** Account has a section "Signed-in devices" with one row for each installed app that is signed in to your account: its label (for example "iPhone, Safari"), when it signed in, when it was last active, a "This device" mark on the one you are using, and "Sign out". Admins also have "Devices" on the Admin page, with the same list for every user and the user's name and email.

- **"Sign out" on another device's row** ends that device at once. Its next request is refused, and it cannot enroll again with an Access sign-in made before it was ended. It can enroll again after any Access sign-in made later, and Access can make one without asking for a login while its account-wide session is still alive (for example when the app's own Access cookie runs out). So for a phone you do not hold, see "A lost phone" below.
- **"Sign out" on the "This device" row** is the normal sign-out: the saved trips are removed, the device is ended and the Access session ends too.
- **Signing out** in the installed app ends the device and removes the saved trips. Signing out in a browser tab of the same browser (Android, desktop Chrome) also ends the installed app's device, because they share cookies. Signing in as a different user in a tab does the same.
- **A lost phone.** End its device from the list, and also revoke your Access session in Cloudflare Zero Trust (Users, revoke session; an operator does this). Ending the device alone is not enough while your Access session is alive, and revoking the Access session alone does not sign out an installed app that has a device. Operators: keep the Access account-wide session timeout no longer than the application session length, so a lapsed application token cannot be renewed silently long after a device was ended.

**"Sign in again to do this".** A device cannot create access that outlives it. In the installed app these actions need a fresh Access sign-in, and when the Access session has lapsed they show "Sign in again to do this" with a "Sign in" button that brings you back to the same page:

- Account: "Link another email", removing an email address, making an address primary.
- Trips: creating an invite, and adding or changing a participant so that it is linked to an account. "Copy invite link" on a pending invite reads the invite again, so it needs the sign-in too.
- Admin: creating, changing, removing and merging users, creating and removing service identities, and creating and removing OAuth clients.

Everything else, including reading these pages, editing trips and ending a device, works on the device's own session. With no connection the "Sign in" button is disabled.

### For operators

**Access applications.** A fourth application is needed (see [Cloudflare Access configuration](#cloudflare-access-configuration)): "Trips - Device sessions", `<host>/api/device/*`, **Bypass**, Everyone. Create it only after the API that guards it is deployed, so the path never points at code that does not. It must win over "Trips" for that path. No zone redirect rule or page rule may match `/api/device/*`. Access matches the path without regard to case, so `/api/Device/...` also bypasses Access; the Worker refuses every variant it does not recognise with `404` and `X-Trips-Device: not-allowed`. If the application is ever deleted and re-created, sign every device out first (below): while it is missing a sign-out gets Access's redirect and ends nothing.

**The switch.** It is the repository secret `DEVICE_SESSIONS`: exactly `on`, or unset. Any other value fails the deploy with a message. The workflow passes it as `--var DEVICE_SESSIONS:on`; unset passes nothing, and the committed default (`""`, off) applies. The workflow runs on a push to `main` that touches `api/`, so after you set or clear the secret, run **Deploy API** by hand from the Actions tab, on `main` (the manual run deploys `main` only). GitHub masks secret values in its logs, so the word "on" may show as `***` wherever it appears.

- **Off:** the device entrance (`/api/device/*`) and enrollment answer `404`. The Worker marks the answer `X-Trips-Device: off`.
- **Switching off.** Clear the secret and deploy. Installed apps fall back to the Access session at their next request, as a tab does. The device rows stay. A sign-out while it is off cannot end the row, but the switched-off `404` for the sign-out address clears both cookies.
- **Switching back on.** First sign everyone out, so that no row from before the switch-off comes back:

  ```bash
  cd api
  npx wrangler d1 execute trips-db --remote --command "UPDATE device_sessions SET revoked_at = strftime('%Y-%m-%dT%H:%M:%fZ','now'), revoked_reason = 'admin' WHERE revoked_at IS NULL"
  ```

  Then set the secret and deploy. Each installed app then needs one Access login to enroll again. The statement writes no audit records.
- **A `5xx` from the device entrance** keeps installed apps that are enrolled "Offline" until it is fixed. The remedy is the switch: clear it and deploy, and they fall back to the Access session.

**The durations** are Worker vars in `wrangler.toml`, committed defaults that the deploy does not override. A value that is missing, not a whole number or out of range is replaced by the default.

| Variable | Default | Range | Meaning |
|---|---|---|---|
| `DEVICE_SESSION_TTL_HOURS` | `24` | 1 to 168 | Life of a session, from the exchange |
| `DEVICE_IDLE_DAYS` | `30` | 1 to 365 | Days after the last activity before a device expires. Activity is written at most once an hour |
| `DEVICE_MAX_AGE_DAYS` | `180` | 0 to 3650 | Days after enrollment before a device expires, however active. `0` turns the limit off |

The switch `DEVICE_SESSIONS` is listed under [Environment variables](#environment-variables). A user has at most 20 active devices: the 21st enrollment ends the one idle longest.

**Ending a person's device.**

- By the person: Account, "Signed-in devices", "Sign out" on the row, or Sign out in the app itself.
- By an admin: Admin, "Devices", "Sign out" on the row.
- By removing the user, or merging two accounts: their devices end with the account.
- All devices at once: the statement above.
- Ending the person's Access session in Cloudflare Zero Trust no longer signs out an installed app that has a device. For a lost phone do both: end the device and revoke the Access session.

**Audit.** Devices write to the Activity history. Enrolling and ending a device are recorded with the reason, for example "signed in the installed app on iPhone, Safari", "signed out device iPhone, Safari from the device list", "signed out device iPhone, Safari as an admin", or "was signed out: unused for too long". A change to trip data made through an installed app carries the new channel "Installed app" (`device_session`) and the device id. Admin's Activity filter lists the channel and the entity type "Device". Devices removed with their user, devices that idle out unobserved and the sign-everyone-out statement write no record.

**Rate limits.** Two bindings, listed with the others under [Environment variables](#environment-variables). Sign-out is never limited.

## Authentication & Access Control

Authentication is handled by Cloudflare Access with an External Evaluation rule that restricts access to known users only. New users can only be created through invite acceptance or account linking.

### How it works

1. **Known users** — the eval endpoint checks if the authenticating email exists in the `userEmails` table. If so, access is granted.
2. **Invite/link flow** — invite and account linking paths use a separate CF Access application with an "Allow Everyone" policy. Any authenticated user can reach these endpoints. The app-level `jwtOnlyMiddleware` validates the actual invite/link token before creating a user. After completing the flow, the user must re-authenticate through the main application (where the eval now recognizes them). The invite page (`/invite/<token>`) therefore never sends a visitor to the app's own sign-in (`/api/auth/login`, behind the main application): an invitee who is not a user yet would never get a login code there. If the page has no session for the "Invites & Linking" application, it goes to `/api/auth/invite/<token>`, the Worker's invite page under that application, where the invitee signs in and accepts.
3. **Unknown users** — blocked by External Evaluation (`success: false`). CF Access denies access.

### Cloudflare Access configuration

Four CF Access applications are required, plus the Stage 2 one below:

| Application | Path(s) | Policy | Purpose |
|---|---|---|---|
| Trips - Eval | `trips.your-domain.com/api/eval/*` | **Bypass** | Allows CF Access to call the eval endpoints without triggering another eval |
| Trips - Invites & Linking | `trips.your-domain.com/api/auth/invite/*`, `trips.your-domain.com/api/auth/link*`, optionally `trips.your-domain.com/invite/*` | **Allow — Everyone** | Lets unknown users authenticate to accept invites or link accounts. With `/invite/*` included, an invitee signs in before the invite page loads; without it, the page sends them to `/api/auth/invite/<token>` to sign in. |
| Trips - Device sessions | `trips.your-domain.com/api/device/*` | **Bypass** — Everyone | Lets the installed app reach the device entrance, where the Worker authenticates every request itself (see [Device sessions](#device-sessions)). Create it only after the API that guards it is deployed. The path is matched without regard to case; the Worker refuses any variant it does not recognise |
| Trips | `trips.your-domain.com/api/*` | **Allow — External Evaluation** | Blocks unknown users at the CF Access layer. The app's own files are outside it (see [Offline app, for operators](#for-operators)) |

The "Trips - Device sessions" application must win over "Trips" for `/api/device/*` (the more specific path does), and no zone redirect rule may match that path.

The External Evaluation rule on the "Trips" application should be configured with:

- **Evaluate URL**: `https://trips.your-domain.com/api/eval/evaluate`
- **Keys URL**: `https://trips.your-domain.com/api/eval/keys`

The "Trips" application covers `/api/*` only. The web app's files (`/`, `/assets/*`, `/sw.js`, the manifest, the icons) are public, so a page load never meets the Access login and the service worker can install without a session. The one exception is the invite page (`/invite/*`), where you place it under "Trips - Invites & Linking" (see the table above). Sign-in is a navigation to `/api/auth/login?next=<path>`, which is behind Access and sends the browser back to `next`. Before narrowing the application, check that the Worker route (`<host>/api/*`) and the Access path share the `/api/` prefix, that `/api/mcp` keeps its Service Auth policy, that the Eval and Invites & Linking applications are unchanged, and that the Access cookie is not `SameSite=None`. See the order of the change in [Offline app, for operators](#for-operators).

For the [MCP server](#mcp-server), the "Trips" application also needs a **Service Auth** policy that includes the MCP client's service token, next to the External Evaluation policy. `/api/mcp` must not match the Eval or Invites & Linking applications. With the paths above, it doesn't.

Stage 2 adds a further application of a different kind: an **Access for SaaS (OIDC)** application that the Worker uses as its sign-in provider. It carries the same External Evaluation rule as "Trips", so unknown users are blocked at Access as well as in the Worker's callback. The MCP hostname itself must **not** be covered by any self-hosted Access application, because the Worker's OAuth layer is the gate there. See [MCP hostname (Stage 2)](#mcp-hostname-stage-2).

The `jwtOnlyMiddleware` accepts JWTs from both the main application and the invite/link application (configured via `CF_ACCESS_AUDIENCE` and `CF_ACCESS_INVITE_AUDIENCE`).

### MCP hostname (Stage 2)

These steps turn on Stage 2 of the [MCP server](#mcp-server). Nothing is created by the deploy itself. The full operator list, including the static client for Gemini Spark and rollback, is in [`specs/MCP_OPERATOR_CHECKLIST.md`](specs/MCP_OPERATOR_CHECKLIST.md).

> **Do steps 1 and 2 before the next push to `main` that touches `api/`.** The deploy workflow now injects the `OAUTH_KV` namespace id and fails with `Repository secret CLOUDFLARE_KV_OAUTH_ID is not set` until it exists. This blocks every API deploy, not only Stage 2.

1. **KV namespace.** Create it and note the id:

   ```bash
   cd api
   npx wrangler kv namespace create OAUTH_KV
   ```

2. **GitHub secret `CLOUDFLARE_KV_OAUTH_ID`** set to that id.
3. **DNS: nothing to add.** The deploy attaches `<mcp-host>` to the Worker as a Workers Custom Domain, and Cloudflare creates the DNS record and certificate. The hostname must be in a zone on this account and must **not** already have a DNS record; delete any existing one first, or the deploy fails.
4. **Access for SaaS OIDC application.** Zero Trust → Access → Applications → Add → SaaS → OIDC:
   - Redirect URL: `https://<mcp-host>/callback`.
   - Scopes `openid email`; turn PKCE on if offered (the Worker sends `S256` and the client secret).
   - Policy: the same **External Evaluation** rule as the "Trips" application.
   - Note its client ID, client secret, authorization endpoint, token endpoint, JWKS endpoint and issuer.
5. **Verify that no Access application matches `<mcp-host>`.** Check every self-hosted application, wildcards included. `/mcp`, `/authorize`, `/oauth/*`, `/callback` and `/.well-known/*` must reach the Worker without an Access challenge. Also make sure Bot Fight Mode, managed challenges and WAF rules don't challenge them: Claude and Gemini can't solve challenges.
6. **Custom Domain.** Don't add it in the dashboard. Set the GitHub secret `MCP_HOST` (bare `<mcp-host>`), and the deploy workflow adds `{ pattern = "<mcp-host>", custom_domain = true }` to `routes`.
7. **Other GitHub secrets**, all required once `MCP_HOST` is set: `MCP_PUBLIC_URL` (exactly `https://<mcp-host>/mcp`, lowercase, no trailing slash), `ACCESS_AUTHORIZATION_URL`, `ACCESS_TOKEN_URL`, `ACCESS_JWKS_URL` and `ACCESS_ISSUER` from step 4. The deploy checks their format first (see [Deployment](#deployment)).
8. **Worker secrets** (see [Worker secrets](#worker-secrets)): `ACCESS_CLIENT_ID` and `ACCESS_CLIENT_SECRET` from step 4.
9. **Deploy and verify.** Push to `main` (or re-run the workflow), then connect a client (see [Connecting (Stage 2: OAuth)](#connecting-stage-2-oauth)) and call `get_me`.

To turn Stage 2 off, delete the `MCP_HOST` GitHub secret and redeploy: the var becomes empty, no MCP route is added, and the Worker serves only the app.

### Worker secrets

The eval endpoint signs response JWTs with an RSA private key. Generate and store it:

```bash
# Generate RSA key pair (PKCS#8 format required by jose)
openssl genpkey -algorithm RSA -out private.pem -pkeyopt rsa_keygen_bits:4096

# Store as Worker secret
cd api
npx wrangler secret put EXTERNAL_EVAL_PRIVATE_KEY < private.pem
```

Stage 2 of the MCP server also needs the Access for SaaS application's credentials. Each command prompts for the value:

```bash
cd api
npx wrangler secret put ACCESS_CLIENT_ID
npx wrangler secret put ACCESS_CLIENT_SECRET
```

### Environment variables

Configured in `wrangler.toml` under `[vars]`. `CF_ACCESS_TEAM_DOMAIN` ships as a placeholder (`PROD_CF_TEAM_DOMAIN_PLACEHOLDER`) and is filled in at deploy time from a GitHub Actions secret so the production Cloudflare Access domain isn't committed to the repo:

| Variable | Description |
|---|---|
| `CF_ACCESS_TEAM_DOMAIN` | Cloudflare Access team domain (e.g., `yourteam.cloudflareaccess.com`) — injected at deploy time |
| `CF_ACCESS_AUDIENCE` | AUD tag from the main "Trips" CF Access application |
| `CF_ACCESS_INVITE_AUDIENCE` | AUD tag from the "Trips - Invites & Linking" CF Access application |
| `BOOTSTRAP_ADMIN_EMAIL` | Email that gets admin role on first login |
| `EXTERNAL_EVAL_KEY_ID` | Key ID for the eval JWKS (default: `eval-key-1`) |
| `WEB_APP_ORIGIN` | Production web app origin allowed by CORS (e.g., `https://trips.your-domain.com`) — passed as a var override at deploy time, not committed |
| `MCP_HOST` | Stage 2. Bare MCP hostname (`<mcp-host>`, no scheme, port or path). Empty turns Stage 2 off |
| `MCP_PUBLIC_URL` | Stage 2. Public MCP endpoint, `https://<mcp-host>/mcp`, used as the OAuth resource identifier. Must equal the URL entered in clients exactly |
| `ACCESS_AUTHORIZATION_URL` | Stage 2. Authorization endpoint of the Access for SaaS OIDC application |
| `ACCESS_TOKEN_URL` | Stage 2. Token endpoint of the Access for SaaS OIDC application |
| `ACCESS_JWKS_URL` | Stage 2. JWKS endpoint of the Access for SaaS OIDC application |
| `ACCESS_ISSUER` | Stage 2. Expected `iss` of the Access for SaaS ID token |
| `DEVICE_SESSIONS` | Device sessions switch. `on` enables it; empty (the committed default) leaves it off. Passed at deploy time from the secret of the same name, never committed as `on` |
| `DEVICE_SESSION_TTL_HOURS` | Session length in hours (default `24`, 1 to 168) |
| `DEVICE_IDLE_DAYS` | Days without activity before a device expires (default `30`, 1 to 365) |
| `DEVICE_MAX_AGE_DAYS` | Days after enrollment before a device expires (default `180`, 0 to 3650; `0` turns the limit off) |

The Stage 2 vars are committed as empty strings. The deploy workflow overrides them with `wrangler deploy --var NAME:value` from GitHub secrets of the same name. `DEVICE_SESSIONS` is committed as an empty string and overridden the same way, only when the secret is set. The three durations are committed defaults.

Secrets (set via `wrangler secret put`):

| Secret | Description |
|---|---|
| `EXTERNAL_EVAL_PRIVATE_KEY` | RSA private key (PEM) for signing eval response JWTs |
| `ACCESS_CLIENT_ID` | Stage 2. Client ID of the Access for SaaS OIDC application |
| `ACCESS_CLIENT_SECRET` | Stage 2. Client secret of the Access for SaaS OIDC application |

Bindings (declared in `wrangler.toml`):

| Binding | Type | Description |
|---|---|---|
| `DB` | D1 database | `trips-db`. The database id is injected at deploy time |
| `EVAL_RATE_LIMITER` | Rate limit (namespace `1001`) | 30 requests per 60 s per IP on the External Evaluation endpoints |
| `MCP_RATE_LIMITER` | Rate limit (namespace `1002`) | 120 requests per 60 s per user on `/api/mcp` and the Stage 2 `/mcp` |
| `OAUTH_KV` | KV namespace | OAuth provider storage: clients, grants, hashed tokens, consent and sign-in state. The namespace id is injected at deploy time |
| `OAUTH_RATE_LIMITER` | Rate limit (namespace `1003`) | 30 requests per 60 s per IP on `/authorize`, `/callback`, `/oauth/token` and `/oauth/register` on the MCP hostname |
| `SESSION_RATE_LIMITER` | Rate limit (namespace `1004`) | 30 requests per 60 s per IP on the exchange (`/api/device/session/exchange`) and on enrollment (`/api/auth/device`). Never on sign-out |
| `DEVICE_AUTH_RATE_LIMITER` | Rate limit (namespace `1005`) | 60 refused requests per 60 s per IP on the device entrance. A request with a valid session never counts; past the limit a refused request answers `429` |

`wrangler.toml` also sets the compatibility flag `global_fetch_strictly_public`. The OAuth library needs it to accept clients identified by a metadata document URL. With it, every outbound `fetch()` from the Worker goes to the public Internet, even for hostnames on the Worker's own zone.

Local only (set in `api/.dev.vars`, never in production):

| Variable | Description |
|---|---|
| `DEV_MODE` | When set, skips Cloudflare Access checks and identifies the user from the `X-Dev-User-Email` header. Used by the REST API and `/api/mcp` |

## Deployment

Deployment is automated via GitHub Actions on push to `main`:

- **API** (`.github/workflows/deploy-api.yml`) — triggers on changes to `api/`, deploys to Cloudflare Workers. It can also be run by hand (Actions tab, "Deploy API", on `main`), which is how the `DEVICE_SESSIONS` switch is applied
- **Web** (`.github/workflows/deploy-web.yml`) — triggers on changes to `web/`, deploys to Cloudflare Pages

GitHub Actions secrets required:

| Secret | Description |
|---|---|
| `CLOUDFLARE_API_TOKEN` | Cloudflare API token with Workers and D1 permissions |
| `CLOUDFLARE_ACCOUNT_ID` | Cloudflare account ID |
| `CLOUDFLARE_D1_DATABASE_ID` | D1 database ID (injected into `wrangler.toml` at deploy time) |
| `CLOUDFLARE_ROUTE_PATTERN` | Worker route pattern, e.g. `trips.your-domain.com/api/*` (injected into `wrangler.toml` at deploy time) |
| `CLOUDFLARE_ZONE_NAME` | Cloudflare zone name, e.g. `your-domain.com` (injected into `wrangler.toml` at deploy time) |
| `CF_ACCESS_TEAM_DOMAIN` | Cloudflare Access team domain (injected into `wrangler.toml` at deploy time) |
| `BOOTSTRAP_ADMIN_EMAIL` | Passed as a var override during API deploy |
| `CLOUDFLARE_KV_OAUTH_ID` | `OAUTH_KV` namespace ID (injected into `wrangler.toml` at deploy time). **Required**: the API deploy fails without it |
| `WEB_APP_ORIGIN` | Production web app origin, passed as a var override during API deploy for CORS |
| `MCP_HOST` | MCP Stage 2. Bare `<mcp-host>`. When set, the workflow attaches it as a Workers Custom Domain and passes it as a var. Leave unset to keep Stage 2 off |
| `MCP_PUBLIC_URL` | MCP Stage 2. Passed as a var |
| `ACCESS_AUTHORIZATION_URL`, `ACCESS_TOKEN_URL`, `ACCESS_JWKS_URL`, `ACCESS_ISSUER` | MCP Stage 2. Passed as vars |
| `DEVICE_SESSIONS` | Device sessions switch: empty or unset (off), or exactly `on`. Passed as a var only when set. See [Device sessions](#device-sessions) |

Stage 2 is all or nothing: when `MCP_HOST` is set, the workflow fails unless `MCP_PUBLIC_URL` and the four `ACCESS_*` secrets are set too. `ACCESS_CLIENT_ID` and `ACCESS_CLIENT_SECRET` are Worker secrets, not GitHub secrets (see [Worker secrets](#worker-secrets)).

The workflow's first step after `npm ci`, **Validate Deploy Secrets**, checks the format of every secret before anything edits `wrangler.toml`. Errors name the secret, never its value:

| Secret | Rule |
|---|---|
| `CLOUDFLARE_D1_DATABASE_ID` | Required. A UUID |
| `CLOUDFLARE_KV_OAUTH_ID` | Required. 32 lowercase hex characters |
| `CLOUDFLARE_ROUTE_PATTERN` | Required. `<host>/<path>` using only `a-z`, `0-9`, `.`, `-`, `_`, `/` and `*` |
| `CLOUDFLARE_ZONE_NAME`, `CF_ACCESS_TEAM_DOMAIN` | Required. Bare lowercase hostnames |
| `WEB_APP_ORIGIN` | `https://<host>` with no path or trailing slash. Unset only warns, but then CORS refuses the web app |
| `MCP_HOST` | Bare hostname: after lowercasing, only `a-z`, `0-9`, `.` and `-` |
| `MCP_PUBLIC_URL` | Exactly `https://<MCP_HOST in lowercase>/mcp`. Must be empty when `MCP_HOST` is empty |
| `ACCESS_AUTHORIZATION_URL`, `ACCESS_TOKEN_URL`, `ACCESS_JWKS_URL`, `ACCESS_ISSUER` | When set, start with `https://` and contain no whitespace, quotes or backslashes |
| `DEVICE_SESSIONS` | Empty, unset or exactly `on`. Anything else fails the deploy |

`MCP_HOST` is lowercased for both the route and the `MCP_HOST` var, so the secret may be in any case. Migrations run through `cloudflare/wrangler-action`. The deploy itself runs `npx wrangler deploy` directly, with `CLOUDFLARE_API_TOKEN` and `CLOUDFLARE_ACCOUNT_ID` from the environment and each value passed as a quoted `--var`.

Manual deploy:

```bash
cd api
npm run deploy
```

A manual deploy uses `wrangler.toml` as committed, so replace `PROD_DB_ID_PLACEHOLDER`, `PROD_ROUTE_PLACEHOLDER`, `PROD_ZONE_PLACEHOLDER`, `PROD_CF_TEAM_DOMAIN_PLACEHOLDER` and `OAUTH_KV_ID_PLACEHOLDER` first, and pass `--var WEB_APP_ORIGIN:<origin>`. If Stage 2 is on, also replace the `# MCP_ROUTE_PLACEHOLDER` line with `{ pattern = "<mcp-host>", custom_domain = true },` and pass the Stage 2 vars with `--var`, as the workflow does.

## Tech Stack

| Layer | Technology |
|---|---|
| Frontend | React 19, React Router 7, Tailwind CSS 4, Lucide icons, Vite |
| Backend | Hono, Zod + OpenAPI, Drizzle ORM |
| Database | Cloudflare D1 (SQLite) |
| Auth | JWT, Google OAuth, Cloudflare Access |
| Deployment | Cloudflare Workers |
