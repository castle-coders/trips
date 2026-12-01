# Device Session Spike Results

Phase 0, line 1 of `specs/DEVICE_SESSION_SWARM.md`. Each item of the spike was run as throwaway code against `claude/device-api` at `fbeb7ad`. The code was removed afterwards. Nothing under `api/src/`, `api/wrangler.toml` or `api/.dev.vars` was changed.

Versions in `api/node_modules`: hono 4.12.8, drizzle-orm 0.45.1, @cloudflare/vitest-pool-workers 0.23.0, wrangler 4.76.0, miniflare 4.20260317.1. Vite 8.0.1 in `web/`. Desktop Chrome (headless, fresh profile) for the browser side of item 6.

The section references are to `specs/DEVICE_SESSION_TDD.md` as it stood when this file was written, including the Phase 0 amendments of 2026-11-30 that appeared in the working tree during the run.

## How the spike was run

- **Items 1 and 2.** `api/test/spike/d1.test.ts`, run with the normal test config (`npx vitest run test/spike/d1.test.ts`). The test created `device_sessions` with the DDL of TDD 5 and declared the table in Drizzle inside the test. It used the real `auditInsert` from `api/src/services/audit.ts`. The audit entity type was `user`, standing in for `device_session`, which is not an `EntityType` yet.
- **Items 3, 4 and 7.** `api/test/spike/index.spike.ts` was a copy of `api/src/index.ts` with imports pointing back to `api/src/`. The last `if` of the default export was replaced by the TDD 7.1 block, verbatim except for two points: `deviceSessionConfig(bindings)` became `DEVICE_SESSIONS === "on"`, and the wrapper's `404` carried `X-Trips-Device: off`. The copy also had spike-only echo and cookie routes. These were echo routes at `/spike/echo` and `/session/logout`, plus `/session/exchange` and `/session/clear`, which set and clear the two cookies the way TDD 8.1 describes. Tests sent requests to `spike.fetch(req, env, ctx)` with an env override, as `test/grants.test.ts` does.
- **Item 5.** A second vitest config with a copy of `wrangler.toml` under `api/test/spike/` (adding `DEVICE_SESSIONS = ""` and a fourth ratelimit binding). A one-line probe also ran under the normal config.
- **Item 6.** `wrangler dev` ran the spike copy (`npx wrangler dev test/spike/index.spike.ts --var DEVICE_SESSIONS:on --persist-to <scratchpad>/d1state --port 8787`) from `api/`, so it read `api/wrangler.toml` and `api/.dev.vars` as `npm run dev` does. `npm run dev -- --strictPort --port 5173` ran in `web/`. The probes used `curl` against both ports. Headless Chrome was driven over the DevTools protocol (port 9333) from a page on `http://localhost:5173`. All servers were stopped at the end. The developer's `.wrangler/state` was not used.

The names `prod_route_placeholder` and `example.test` below are the placeholders from `api/wrangler.toml` and the test harness, not real hosts. Cookie values were random UUIDs made in the run. They appear below as `<value>`.

---

## 1. Conditional update on D1

**Verdict: confirmed.** Through Drizzle, `.update(...).where(...).returning({ id })` resolves to an array: `[{ id }]` when the row matched and `[]` when it did not. Two rotations started together with `Promise.all` always left exactly one winner. That held in 50 rounds of two and in one round of ten. The losing call does not throw. It sees `[]`.

**Evidence.**

Drizzle emits the statement as written in TDD 6.2:

```
update "device_sessions" set "last_seen_at" = ? where ("device_sessions"."id" = ? and "device_sessions"."token_hash" = ? and "device_sessions"."revoked_at" is null) returning "id"
```

Run output:

```
[item1] matched -> [{"id":"<device id>"}]
[item1] not matched -> []
[item1] race results: [[{"id":"<device id>"}],[]]
[item1] run() result keys: [ 'success', 'meta', 'results' ] meta.changes 1 0
[item1] batch returning -> [{"id":"<device id>"}] []
✓ two concurrent rotations (Promise.all) leave exactly one winner, x50
✓ ten concurrent rotations: exactly one winner
```

How Drizzle does it (`node_modules/drizzle-orm/sqlite-core/query-builders/update.js`): `_prepare` passes `this.config.returning ? "all" : "run"`, and `execute()` is `return this.config.returning ? this.all() : this.run();`. With `RETURNING`, the result is the mapped rows. Without it, the result is the raw `D1Result`, where `meta.changes` is `1` or `0`. Inside `db.batch`, the entry for a `.returning()` update is the same row array (`d1/session.js`: `batchResults.map((result, i) => preparedQueries[i].mapResult(result, true))`).

`SET prev_token_hash = token_hash` is written `prevTokenHash: sql\`${deviceSessions.tokenHash}\``. The stored `prev_token_hash` was the old `token_hash`, and the winner's rotation stood after every race.

**Limit.** This ran on the local D1 simulator in workerd. It serializes the two statements as production D1 does, but production D1 was not touched. The `WHERE` on the hash is what makes the race safe, and it does not depend on timing.

**Consequence for the TDD.** 6.2 stands. Add one line: "Drizzle returns `[]` for a non-matching `UPDATE ... RETURNING`; `conflict` is `rows.length === 0`." Item 14.1 (D1 part) and FDD 12.6 can be marked verified locally.

---

## 2. One audit record per ending

**Verdict: confirmed, with a working form.** `db.batch([conditionalUpdate, auditInsert(...)])` writes the audit row whether or not the update matched. The fix is to make the insert an `INSERT ... SELECT <the same values> WHERE changes() > 0` in the same batch. It held in 30 rounds of two revocations racing with the same `now`. In each round exactly one audit row was written, and its `metadata.reason` equalled the stored `revoked_reason`. An `EXISTS` on the new state (`revoked_at = :now AND revoked_reason = :reason`) is **not** safe: two revocations in the same millisecond with the same reason both wrote a row.

**Evidence.**

```
[item2] plain batch, two sequential revocations -> audit rows: 2
[item2] plain race update results: [[{"id":"<device id>"}],[]] audit rows: 2
[item2] conditional SQL: insert into "audit_events" ("seq", "id", "created_at", ..., "metadata") select null, ?, ?, ..., ? where changes() > 0 params: 19
[item2] changes() form: batch results [[{"id":"<device id>"}],1] [[],0]
[item2] stored row (selected cols): {"action":"revoke","channel":"web","metadata":{"reason":"user"},"before":{...},"label":"Mac, Chrome"}
[item2] changes() race x30: one audit row each round; audit reason == stored revoked_reason
[item2] EXISTS-on-new-state with equal now+reason -> audit rows: 2
✓ changes() without RETURNING on the update: also works
✓ invariant form: EXISTS(revoked) AND NOT EXISTS(prior revoke event) holds under the race
✓ changes() after an earlier INSERT and a 0-change UPDATE: no audit row
```

The last case puts an `INSERT` that changes one row before a revoke `UPDATE` that changes none. `changes()` reads the immediately preceding statement, so the audit row is not written.

How `auditInsert` builds its statement: `buildInsert(db, row)` is `db.insert(auditEvents).values(row)`, with `id` and `createdAt` made inside `auditInsert` and the JSON columns encoded by Drizzle. The spike's conditional form reused that row and passed each value as a bound parameter carrying its column. The JSON columns (`before`, `metadata`) came back decoded correctly. `seq` gets `null` (autoincrement), because Drizzle's insert-select lists every insertable column (`dialect.js` `buildInsertQuery`: `insertOrder` covers all columns, and the select must supply them in order).

Drizzle constraint found on the way: **`db.run(sql\`... ${param}\`)` cannot be a batch item on D1.** `SQLiteRaw._prepare()` returns itself, and it has no `stmt`, so `d1/session.js` `batch()` fails at `preparedQuery.stmt.bind(...)`. The run gave `TypeError: Cannot read properties of undefined (reading 'bind')`. The conditional insert must therefore be a query builder: `db.insert(auditEvents).select(sql\`select ... where changes() > 0\`)`.

Two forms that hold:

1. `WHERE changes() > 0`. This is general, and it works with or without `RETURNING` on the update.
2. `WHERE EXISTS (device row revoked) AND NOT EXISTS (an audit row with entity_type 'device_session', this entity_id and action 'revoke')`. It rests on the invariant that a device is revoked once and `revoked_at` is never cleared. It does not depend on `changes()`. The `audit_events_entity_seq` index covers it.

`scripts/check-audit-append-only.sh` blocks only `UPDATE` and `DELETE` on `audit_events`, so either form is allowed.

**Limit.** `changes()` was proven on local D1 only. Two things are not proven here: that production D1 allows `changes()`, and that it runs nothing between a batch's statements. Form 2 is the fallback if either fails.

**Consequence for the TDD.**

- 6.4, last bullet ("batched with its audit statement"), and 9 need amending. Every revocation, including the system revocations inside exchange (6.2) and authenticate (6.3), is batched as `[conditional UPDATE, conditional audit INSERT]`. The insert comes from a new helper in `services/audit.ts`, for example `auditInsertIfChanged(db, input): AuditStatement`. It builds the same row as `auditInsert`, as `db.insert(auditEvents).select(sql\`select null, <params bound with their columns> where changes() > 0\`)`.
- Name form 2 as the fallback.
- State that `db.run(sql)` with parameters cannot be batched.
- The test for FDD 10 criterion 18 races two revocations with `Promise.all` and the same `now`.

---

## 3. Cookies through `hono/cookie`

**Verdict: confirmed, with three rules the TDD must state.** Two `setCookie` calls on one response give two `Set-Cookie` lines in the expected form. A test reads them with `res.headers.getSetCookie()`. `headers.get("set-cookie")` joins them with `", "` and must not be used.

**Evidence (harness origin `https://example.test`).**

```
[item3] https Set-Cookie lines:
  "__Secure-trips_session=<value>; Max-Age=86400; Path=/api/device; HttpOnly; Secure; SameSite=Strict"
  "__Secure-trips_device=<value>; Max-Age=2678400; Path=/api/device/session; HttpOnly; Secure; SameSite=Strict"
[item3] headers.get('set-cookie') joins them: "__Secure-trips_session=...; SameSite=Strict, __Secure-trips_device=...; SameSite=Strict"
[item3] clear lines:
  "__Secure-trips_session=; Max-Age=0; Path=/api/device; HttpOnly; Secure; SameSite=Strict"
  "__Secure-trips_device=; Max-Age=0; Path=/api/device/session; HttpOnly; Secure; SameSite=Strict"
[item3] refusals: {
 "secureWithoutSecure": "__Secure- Cookie must have Secure attributes",
 "hostWithPath": "__Host- Cookie must have Path attributes with \"/\"",
 "maxAge400d": "ok",
 "maxAgeOver400d": "Cookies Max-Age SHOULD NOT be greater than 400 days (34560000 seconds) in duration.",
 "maxAgeFractional": "ok",
 "maxAgeInMs": "Cookies Max-Age SHOULD NOT be greater than 400 days (34560000 seconds) in duration.",
 "sameSiteLower": "ok",
 "pathWithSemicolon": "path must not contain \";\", \"\\r\", or \"\\n\""
}
[item3] deleteCookie __Secure- without secure -> 500
[item3] c.json keeps: 2 new Response keeps: 0
```

What Hono refuses (`node_modules/hono/dist/utils/cookie.js`):

- Line 76: `if (name.startsWith("__Secure-") && !opt.secure) { throw new Error("__Secure- Cookie must have Secure attributes"); }`
- Line 83: `__Host-` requires `path === "/"`. That rules it out here, as TDD 8.1 says.
- Line 96: `if (opt.maxAge > 3456e4) { throw ... 400 days ...}`. `Max-Age` is in **seconds** (`cookie += \`; Max-Age=${opt.maxAge | 0}\``, so fractions are truncated).
- `sameSite` is capitalized (`"strict"` becomes `Strict`).
- `setCookie` defaults `path` to `"/"` when none is given (`helper/cookie/index.js` line 57: `serialize(name, value, { path: "/", ...opt })`).
- `deleteCookie(c, name, opt)` is `setCookie(c, name, "", { ...opt, maxAge: 0 })`. It must be given the same `path`, and `secure: true` for a `__Secure-` name, or it throws and the route answers `500`.

Reading: `getCookie(c, "__Secure-trips_session")` returns the right value even when a `trips_session=` cookie is also present. `parse` compares whole names (`utils/cookie.js` line 40).

Headers set by `setCookie` are kept by `c.json(...)` and `c.body(...)`, a `401` included. They are lost if the handler returns a `new Response(...)` it built itself.

**Consequence for the TDD.**

- **8.1, the `Max-Age` row is wrong as written.** `sessionTtlMs` and `idleMs + sessionTtlMs` are milliseconds. Hono takes seconds and throws over 400 days. 24 hours in ms (86 400 000) is already over the limit, so a literal implementation fails every enrollment with a `500`. The table should say `Math.floor(sessionTtlMs / 1000)` and `Math.floor((idleMs + sessionTtlMs) / 1000)`. 2 also needs a rule: `deviceSessionConfig` clamps or refuses `DEVICE_IDLE_DAYS` so that `idle + ttl` stays at or below 400 days (34 560 000 s), or `setSessionCookies` would throw.
- **8.1, `clearSessionCookies`:** state that it passes the same `path` and `secure` as setting, and `httpOnly`/`sameSite` for symmetry, and that handlers return through `c.json`/`c.body` so the lines are not dropped.
- **12:** tests read cookies with `getSetCookie()`.

---

## 4. The fetch wrapper

**Verdict: confirmed.** The TDD 7.1 rewrite keeps the method, the body (a string and a `ReadableStream`) and `content-type` for `POST` and `PUT`. It strips the prefix, sets `x-trips-mount: device` on the device entrance, and removes a client's own `x-trips-mount` in any casing. A real route works through it: `POST /api/device/trips` gave `201` with the posted name. Placed after the two existing branches, it leaves them alone:

- `GET /api/*` and `GET /api/%2A` still answer `302` to `/` with the feature on and off. `POST /api/*` is `404`.
- On the MCP hostname, `/api/device/session/logout` goes to the OAuth provider. It answered `404` with no marker, the same status the unchanged `src/index.ts` gives. `/.well-known/oauth-protected-resource/mcp` gave `200`.

**Evidence.**

```
[item4] device POST echo: {"method":"POST","url":"https://example.test/session/logout","path":"/session/logout","mount":"device","contentType":"application/json","body":"{\"hello\":\"world\",\"n\":1}"}
✓ streamed body (ReadableStream) survives the double Request rebuild   (PUT, "part1-part2")
[item4] client x-trips-mount on /api/spike/echo -> mount seen by app: null   (x-trips-mount, X-Trips-Mount, X-TRIPS-MOUNT)
[item4] POST /api/device/trips -> 201 {"name":"Spike trip"}
[item4] POST /api/* -> 404
[item4] MCP host /api/device/session/logout -> 404 null
[item4] same request, unchanged index.ts -> 404 ; metadata via spike copy -> 200
[item4] /api/session/exchange on the Access entrance without requireMount -> 200
```

Paths that are refused (`404`) with the feature on:

- the eight in TDD 12: `/eval/evaluate`, `/auth/invite/x`, `/auth/link/x`, `/auth/login`, `/auth/device`, `/mcp`, `/docs`, `/openapi.json`;
- `/api/device/%74rips` and `/api/device/TRIPS`;
- `/api/device/trips%2F..%2F..%2Feval` and `/api/device/auth/me%2F..%2Flink`;
- `/api/device/auth/users/`.

Dot segments, encoded ones included (`/api/device/trips/%2e%2e/auth/invite/x`), are resolved by the URL parser before the wrapper sees them, so they become `/api/device/auth/invite/x` and get `404`. `/api/devicex` stays on the Access entrance. With the feature off, `/api/device`, `/api/device/` and every allow-listed path give `404`.

**Gap 5 (marker header).**

- The wrapper's `404` carried `X-Trips-Device: off`. A route's own `404` (an unknown trip through the device entrance) carried no marker.
- The wrapper's `404` is returned before the Hono app, so the CORS middleware never runs for it. Its headers were only `content-type` and `x-trips-device`.
- In desktop Chrome, a same-origin `fetch` from `http://localhost:5173` through the Vite proxy read the header. The result was `{"status":404,"type":"basic","marker":"off"}`, and the header was in `[...r.headers.keys()]`. A `basic` (same-origin) response exposes its headers to the script without `Access-Control-Expose-Headers`. Only `Set-Cookie` stays hidden: `r.headers.get("set-cookie")` was `null` in the same run.
- Production serves the app and the API from one origin, so no change to `exposeHeaders` is needed. The amended 7.1 (two values, `off` and `not-allowed`, plus `Cache-Control: no-store`) is compatible. The spike used `off` for both branches.

**Consequence for the TDD.**

- 7.1 as amended stands. Its claims (the two branches first and untouched, a `POST` keeps method and body, no CORS exposure needed) are now verified.
- 7.2 stands, with evidence: without `requireMount("device")`, `/api/session/exchange` reaches the session routes on the Access entrance (`200` in the spike). The guard is required, not only a second lock.
- 12 (`device.mount.test.ts`) can add the encoded-path cases above.

---

## 5. The switch in tests and in local dev

**Verdict: answered, and it contradicts two lines of the amended TDD 2 and 12.**

1. **The test pool reads `api/.dev.vars`.** It resolves the file next to the wrangler config, not the working directory. Under `api/vitest.config.mts` the run prints `Using secrets defined in .dev.vars` and `env.DEV_MODE` is `"true"`. With a wrangler config copied into `api/test/spike/`, the line is absent and `DEV_MODE` is unset. Source: wrangler `getVarsForDev` (`wrangler-dist/cli.js` 284786), `const devVarsPath = path3__namespace.resolve(configDir, ".dev.vars");`, used only when no `envFiles` are given. The pool reaches it through `wrangler.unstable_getMiniflareWorkerOptions(...)` (`vitest-pool-workers/dist/pool/index.mjs` 60258).
2. **`api/.dev.vars` is committed, not gitignored.** `git ls-files api/.dev.vars` lists it. `api/.gitignore` ignores only `.dev.vars.local`, and `.dev.vars.example` says the file "is committed and sets DEV_MODE=true". Anything put in it applies to every developer's `wrangler dev` **and to every test file**.
3. **On and off per test.** The following were tried:
   - `miniflare: { bindings: { DEVICE_SESSIONS: "on" } }` in the vitest config overrides a `[vars]` value of `""`. The run printed `DEVICE_SESSIONS="on"` against `""` without it. The pool merges with the vitest config last: `options.miniflare = mergeWorkerOptions(workerOptionsWithoutModuleRules, options.miniflare)`. This applies to every file.
   - Per request: `worker.fetch(req, { ...env, DEVICE_SESSIONS: "on" }, ctx)`, as `test/grants.test.ts` does for `MCP_HOST`. All of item 4 ran this way.
   - Mutating the imported `env` object reaches `exports.default` (what `asUser` uses). Setting `env.MCP_HOST` and `env.MCP_PUBLIC_URL` turned a `404` into a `200` from the OAuth metadata route. Each test file has its own Miniflare instance (`test/setup.ts`), so such a change stays within the file, but it must be restored in `afterEach`.
   - Under the normal config, without any of these, `env.DEVICE_SESSIONS` is `undefined` and `env.SESSION_RATE_LIMITER` is `undefined`.
4. **A fourth ratelimit binding works in the pool.** `[[unsafe.bindings]] name = "SESSION_RATE_LIMITER", type = "ratelimit", namespace_id = "1004", simple = { limit = 30, period = 60 }` gave `30 true then false,false; other key: true`. It needs the entry in `wrangler.toml` (the pool reads only that file's bindings) and a line in `test/env.d.ts`. `test/helpers/ratelimit.ts` (`awaitFreshRateWindow`) applies as for the other limiters.
5. **`wrangler dev`.** `--var DEVICE_SESSIONS:on` turns it on. The binding table lists `env.DEVICE_SESSIONS ("(hidden)")`, and `/api/device/*` was served. The same command without `--var` answered `404` with the marker. A gitignored file also works, through the route `.dev.vars.example` documents: `npx wrangler dev --env-file .dev.vars --env-file .dev.vars.local`. Plain `wrangler dev` reads only `.dev.vars`.

**Consequence for the TDD.**

- **2, amendment for gap 10:** "For local development the switch is set in the gitignored `api/.dev.vars`" is wrong. Replace it with: set it with `npm run dev -- --var DEVICE_SESSIONS:on`, or in `.dev.vars.local` loaded with `--env-file .dev.vars --env-file .dev.vars.local`. Never in `api/.dev.vars`, which is committed and also feeds the test pool. Document it in `.dev.vars.example`.
- **12, first paragraph:** "`asUser(email)` ... which is how tests enroll" does not work as written. `asUser` goes through `exports.default` with the pool's env, where the switch is unset, so enrollment answers `404`. Choose one:
  - (a) `test/helpers/device.ts` sends every device test request through `worker.fetch(req, { ...env, DEVICE_SESSIONS: "on" }, ctx)`, enrollment included, and the "switched off" cases pass `DEVICE_SESSIONS: ""`. This keeps the other 1145 tests on today's env. Recommended.
  - (b) `miniflare.bindings.DEVICE_SESSIONS = "on"` in `vitest.config.mts` for every file, and the off cases override per request.
- 2 and 12: the `SESSION_RATE_LIMITER` binding is in `wrangler.toml` (namespace `1004`) and in `test/env.d.ts`.

---

## 6. Local dev through the Vite proxy

**Verdict: works. The `Origin` the Worker sees is not `http://localhost:5173`.** `wrangler dev` rewrites the request URL **and** every request header that contains the incoming host, `Origin` included. The incoming host is `localhost:5173`, because the Vite proxy keeps `Host` (no `changeOrigin`). The Worker sees:

- the request URL `http://prod_route_placeholder/...`, which is the host of the first route in `wrangler.toml`, lowercased;
- for a `POST` from the page, `Origin: http://prod_route_placeholder`.

The `Origin` therefore **equals the request URL's origin**. The first rule of TDD 7.4 already accepts the page, from whatever port Vite chose. A foreign `Origin` is passed through unchanged and stays foreign.

**Evidence (`curl`).**

| Sent to | `Origin` sent | `Origin` the Worker saw |
|---|---|---|
| `:5173` (Vite) | `http://localhost:5173` | `http://prod_route_placeholder` |
| `:5173` | `https://localhost:5173` | `https://prod_route_placeholder` |
| `:5173` | `http://localhost:5174` | `http://localhost:5174` |
| `:5173` | `http://evil.example` | `http://evil.example` |
| `:5173` | `null` | `null` |
| `:8787` (direct) | `http://localhost:8787` | `http://prod_route_placeholder` |
| `:8787` | `http://localhost:5173` | `http://localhost:5173` |

In every case the Worker's `c.req.url` was `http://prod_route_placeholder/<path>`, with `Host: prod_route_placeholder`.

Source: `node_modules/wrangler/templates/startDevWorker/ProxyWorker.ts`, `rewriteUrlRelatedHeaders(headers, outerUrl, innerUrl)` (line 138). For every header whose value `includes(from.host)`, it does `value.replaceAll(from.origin, to.origin).replaceAll(from.host, to.host)`. On the way back it rewrites only a `Domain=` attribute in `Set-Cookie`. The cookies here have no `Domain`, so they pass through unchanged.

`Set-Cookie` through the proxy: `POST http://localhost:5173/api/device/session/exchange` answered `200` with both lines as in item 3, but over `http:`, so `trips_session` and `trips_device`, without `Secure`. The Worker's URL is `http:`, so TDD 8.1 picks the plain names locally, as intended.

**Browser side (desktop Chrome, headless, on `http://localhost:5173`, same-origin `fetch`).**

| Step | Observed |
|---|---|
| `POST /api/device/session/exchange` | `200`. Cookie store: `trips_session`, path `/api/device`, `httpOnly`, not `secure`, `SameSite=Strict`, max age 86 400 s. `trips_device`, path `/api/device/session`, same flags, 2 678 400 s. `document.cookie` was `""`. `r.headers.get("set-cookie")` was `null`. |
| `POST /api/device/session/logout` | Both cookies sent. The Worker saw `Origin: http://prod_route_placeholder`. |
| `GET /api/device/spike/echo` | Session cookie sent, device cookie not sent. A same-origin `GET` carries no `Origin`. |
| `POST /api/spike/echo` (Access entrance) | Neither cookie sent. |
| `GET /api/device/eval/evaluate` | `404`, `type: "basic"`, `X-Trips-Device` readable (gap 5). |
| `POST /api/device/session/clear` | `204`. Cookie store empty afterwards. |

Not observed: Safari, the iOS Simulator and the Android emulator. FDD 12.3 and 12.4 stay with the orchestrator's live check and `device-verify`.

Ports used: 8787 (`wrangler dev`), 5173 (Vite), 9333 (Chrome DevTools). All three were stopped and free at the end. D1 persistence was in the scratchpad.

**Consequence for the TDD.**

- **7.4, amendment for gap 9:** the stated reason ("its proxy does not rewrite `Origin`") is wrong for this setup. Vite does not rewrite it, but `wrangler dev` does, and through the proxy the page's `Origin` equals the request URL's origin on any Vite port. No `DEV_MODE` exception is needed for `npm run dev`. Recommendation: drop the `DEV_MODE` rule, which removes a dev-only branch from a security check. If it is kept for a page that calls `:8787` directly, say so as its only purpose.
- **Caveat for `device-verify`'s replica.** The rule holds only while whatever sits in front of `wrangler dev` keeps `Host` equal to the page's host, as Vite does. A stand-in Access proxy that sets `Host` to the upstream (`changeOrigin`) leaves `Origin: http://localhost:<port>`, and the first rule then refuses every write. The replica keeps `Host`, or the check needs the dev rule after all. This belongs in the replica notes of `specs/DEVICE_SESSION_SWARM.md`.
- 4.3 ("cookie paths then mean the same thing locally and in production") is confirmed. 8.1's `http:` row is what local dev produces.
- Note for anyone reading `c.req.url` in dev: the host is `prod_route_placeholder`, not `localhost`. Nothing should compare it with `WEB_APP_ORIGIN` or a localhost literal.

---

## 7. Request origin in tests

**Verdict: confirmed.** The harness origin `https://example.test` reaches the Worker unchanged through `exports.default.fetch`. With TDD 8.1's scheme rule, a route there produces the production names and attributes: `__Secure-trips_session` and `__Secure-trips_device`, with `Secure`, `HttpOnly`, `SameSite=Strict` and the two paths (lines in item 3).

**Evidence.**

```
[item7] URLs parsed during exports.default.fetch: ["https://example.test/api/spike-probe-0"]
```

This was recorded inside the Worker's own `new URL(request.url)`. The test and the main module share the isolate. The device echo through the rewrite reported `"url":"https://example.test/session/logout"`, so the rebuilt `Request` keeps the scheme. Over `http://localhost:8787/...` the same route produced `trips_session=<value>; Max-Age=86400; Path=/api/device; HttpOnly; SameSite=Strict`.

**Consequence for the TDD.** 8.1's third bullet stands. 12: the device helper's `Origin` must be `TEST_ORIGIN` (`https://example.test`) so it equals the request URL's origin. The helper's cookie jar has to handle `__Secure-` names, and it reads `getSetCookie()`.

---

## Other findings that contradict or tighten the TDD

1. **`Max-Age` units** (item 3). 8.1 gives milliseconds, and Hono throws above 34 560 000 s. Without the fix every enrollment and exchange answers `500`. 2 needs a bound on `DEVICE_IDLE_DAYS`.
2. **`api/.dev.vars` is committed** (item 5). The amended 2 calls it gitignored and puts the switch there.
3. **`asUser` cannot enroll** while the switch is unset in the pool's env (item 5). 12 needs the helper described there.
4. **The gap 9 rationale** (item 6). `wrangler dev` rewrites `Origin` to the Worker's own origin, so the `DEV_MODE` exception is unnecessary through the Vite proxy. A replica proxy that changes `Host` would break the first rule.
5. **`db.run(sql)` with parameters is not batchable** on D1 through Drizzle 0.45 (item 2). Any audited statement written as raw SQL must go through a query builder (`db.insert(...).select(sql...)`, `db.update(...)`).
6. **Hono drops `Set-Cookie` on a hand-built `Response`** (item 3). Session routes return through `c.json`/`c.body`. That matters for the `401` that clears cookies in 8.2.
7. **`requireMount("device")` on `/session/*` is required, not a second lock** (item 4). Without it the Access entrance reaches the session routes.
8. **The wrapper's `404` skips the CORS middleware** (item 4). That is harmless for the same-origin app, and the TDD needs no `exposeHeaders` change. Recorded so nobody adds one.

## Unresolved

| What | Why open | What would resolve it |
|---|---|---|
| `changes()` and statement order inside `db.batch` on **production** D1 (item 2) | Only the local simulator was available. No deploy was allowed. | One run on a scratch remote D1 database: `wrangler d1 execute <scratch-db> --remote --command "<UPDATE ...>; <INSERT ... SELECT ... WHERE changes() > 0>"` twice, or the `device.routes` race test against a preview deploy. If it fails, use form 2 of item 2. |
| Conditional `UPDATE ... RETURNING` race on production D1 (item 1) | As above. The `WHERE` makes it safe whatever the timing, so the risk is low. | Same run. |
| Cookies through the proxy on Safari, iOS and Android (item 6) | Only desktop Chrome was driven. | The orchestrator's live check and `device-verify` (FDD 12.3, 12.4). |
| Whether the `device-verify` replica's stand-in proxy keeps `Host` (item 6) | The replica is built later and outside the repository. | Check the replica's proxy setting, or a `POST` to `/api/device/session/logout` through it with an echo. |
