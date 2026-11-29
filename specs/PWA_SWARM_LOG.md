# PWA Swarm Log

Log for `specs/PWA_SWARM.md`. One line per agent invocation.

Base commit: `d366376` (`main` before the setup commit).

Baseline at the base commit:
- `api/`: `npm test` 38 files / 965 tests passed; `npx tsc --noEmit` clean.
- `web/`: `npm run build` OK; `npm run lint` 3 errors (`ItineraryTimeline.tsx:54` no-useless-escape, `auth.tsx:154` react-refresh/only-export-components, `AcceptInvite.tsx:29` no-explicit-any). No test runner yet.

Branch tips at gates:

| Gate | Branch | Tip |
|---|---|---|

Deferred findings (below the fix threshold, handed to both reviewers in Phase 4):

| Phase | Reviewer | Severity | Finding |
|---|---|---|---|
| 0 | pwa-reviewer | medium | No automated test covers the web side of the hosting change (opaque-redirect classification, start-only rule, guard). Checked once by hand in a browser at Gate 0. `api.test.ts` covers the classification from Phase 1, `session.test.ts` the guard from Phase 2 |
| 0 | both | low, for the user | Invite page after the Access change. `/invite/:token` will be public, and the automatic sign-in sends a signed-out visitor to the "Trips" login and back, as the page load does today. A visitor who is not yet a user is turned away there, as today. Neither spec says whether the public page should instead hand such a visitor to `/api/auth/invite/<token>` (the Worker's accept page under the Invites application). Not built: it is new behaviour. Raise at Checkpoint A |
| 0 | pwa-security-reviewer | low | Google Fonts still load on the public page until Phase 1 removes them |
| 0 | pwa-security-reviewer | info | The dead `DevLogin` form and the key name `dev_user_email` ship in the production bundle (`devLogin` in `auth.tsx` is not behind `import.meta.env.DEV`). Unreachable; the dev header itself is absent |
| 0 | pwa-security-reviewer | info | No `frame-ancestors` header on the public shell. Add to `_headers` in Phase 1 |
| 0 | pwa-security-reviewer | info | Operator checks before the Access change: the Worker route and the Access path use the same `/api/` prefix; the API deploy is live first; the Access cookie is not `SameSite=None` |
| 0 | pwa-reviewer | note | README's Access table still shows "Trips" on the whole hostname. For `pwa-docs` in Phase 4 |

| Phase | Agent | Target | Outcome | Follow-ups |
|---|---|---|---|---|
| setup | orchestrator | setup | Branch `claude/pwa-hosting` from `d366376`; specs, plan and eight agent definitions committed; baseline recorded | |
| 0 | pwa-hosting | web | done: `signIn.ts`, `ApiError` (kinds `access_redirect`, `http`) in `api.ts`, start-only automatic sign-in in `auth.tsx` behind a 5 minute `sessionStorage` guard, proxy `rewrite` removed; `tsc -b` clean, lint 3 errors as baseline (`auth.tsx` line moved 154 to 186) | Guard is `sessionStorage` per DS TDD 4.3 and is not cleared on success; both replaced by `claimAutoSignIn`/`clearAutoSignIn` in Phase 2. Sign-in path not exercised in a browser |
| 0 | pwa-hosting | api | done: plain `GET /login` (302, `no-store`) and exported `safeNext` in `api/src/routes/auth.ts`; 38 files / 965 tests, tsc clean, OpenAPI snapshot unchanged | Deviation kept: `/api` exact (and `/api?`, `/api#`) also rejected. Paths a browser normalises into the API (`/api\x`, `/./api/x`, `/x/../api/x`) still pass: for the security reviewer. Test helpers follow redirects, so tests need `redirect: "manual"`. Hono leaves non-ASCII and spaces raw in `Location` |
| 0 | orchestrator | line 1 checks | API 38 files / 965 tests, tsc clean; web build OK, lint 3 errors as baseline | |
| 0 | orchestrator | line 3 live checks | PASS through the dev proxy: `next=/trips/x` gives 302 to `/trips/x` with `no-store`; `next=//example.com` and `next=/api/trips` give 302 to `/`; `GET /api/auth/me` with the dev header gives 200 (401 without) | Port 5173 is held by an unrelated project's dev server on this machine, so the web dev server for this run is on 5174 |
| 0 | pwa-qa | login | done: `api/test/auth.login.test.ts`, 95 tests and 5 todo; suite 39 files / 1060 passed; both tsc checks clean; `/auth/login` absent from the OpenAPI document | QA recommends rejecting paths a browser normalises into `/api/` (`/api\x`, `/./api/x`, `/x/../api/x`, backslash and encoded-dot variants), held as `it.todo`. Suggested fix: resolve with `new URL` and test the pathname. Not tested: non-GET methods, a real browser following the redirect |
| 0 | pwa-reviewer | phase-0 | NO-GO on one high: the `sessionStorage` sign-in stamp was never cleared after a successful sign-in, so sign-out and return within 5 minutes left "Authenticating..." with no way forward (and would have failed Checkpoint A's own check). Everything else passed: messages unchanged, kinds, callers, start-only, never for 401, never in dev, inert under whole-host Access | Fixed by orchestrator (under ten lines): `clearAutoSignIn()` on a successful `getMe`, and a stamp from the future no longer blocks. Deferred: see table |
| 0 | pwa-security-reviewer | phase-0 | NO-GO on one low it required at this gate: `safeNext` accepted paths that a browser or Cloudflare normalises into `/api/` (`/api\x`, `/./api/x`, `/x/../api/x`, `/%61pi/x`, `/api ` with a trailing space). No way off the origin found (8.3M fuzzed inputs). Bundle clean: no dev header, hostnames, audiences or source maps | Fixed by orchestrator with the reviewer's rule set: the path may hold no backslash, `//`, `%`, or dot segment, and may not be `/api` or under it. DS TDD 4.2 amended. Also fixed from its low findings: unused Google sign-in script removed from `index.html`. Deferred: see table |
| 0 | orchestrator | browser check | PASS on the production build under `vite preview` with a stub API. Access redirect on `/auth/me`: one navigation to `/api/auth/login?next=%2Ftrips%2Fx%3Fa%3D1`, back on the same path and query, no second attempt on return or on reload. After a signed-in start the stamp is cleared and the next lost session navigates again. `401`: no navigation | Not run: `refreshUser` from the Account page under a redirect. A real Access login is Checkpoint A |
| 0 | pwa-qa | login (second pass) | done: tests follow the tightened `safeNext`; todos are real tests; an exhaustive 813,000-input property test finds no path into `/api` or off the origin; non-GET methods do not redirect; suite 39 files / 1124 passed, 0 todo; both tsc checks clean; OpenAPI snapshot unchanged | Deferred, low: a non-ASCII `next` is sent as raw UTF-8 in `Location` (workerd warns; `signIn()` never sends one, since `location.pathname` is percent-encoded and then refused). `trimEnd()` strips more whitespace than a browser does (stricter, harmless) |
| 0 | pwa-security-reviewer | phase-0 re-review | GO. Tightened `safeNext` re-fuzzed with 12.4M inputs, none off the origin or into `/api`; clearing the stamp on success does not reopen a loop; bundle clean | Non-ASCII `next` rated informational: could restrict the whole value to printable ASCII later |
| 0 | pwa-reviewer | phase-0 re-review | NO-GO on a change the orchestrator added after the first review: skipping the automatic sign-in on `/invite/*` left a signed-out invitee on a false "Invalid Invite / Unauthorized" page once Access is narrowed. Stamp fix, clock fix, script removal and tightened `safeNext` all passed; no real app path is refused (ids and tokens are UUIDs) | Orchestrator's error. Skip and its two spec amendments removed, back to the behaviour both reviewers had already passed |
| 0 | pwa-reviewer | phase-0 confirm | GO. Skip removed, stamp and clock fixes kept, no spec line mentions invite | |
| 0 | orchestrator | Gate 0 | PASS: API 39 files / 1124 tests, both tsc checks clean, OpenAPI snapshot unchanged; web builds, lint 3 errors as baseline; page error messages unchanged (three `throw` sites, same strings); three live checks pass; browser check passes; both reviewers GO. Committed | For the user at Checkpoint A: the invite page question and the three operator checks in the deferred table |
| A | user | Checkpoint A | PR #44 merged (`88b7e8d`), both deploys succeeded, Access narrowed to `<host>/api/*`. Reported: login lands on `https://<host>/api/*` with a 404 | |
| A | orchestrator | fix | Checked live: `/` is public (200); `/api/auth/me` and `/api/auth/login` answer 302 to Access with `redirect_url` kept, so the app's own sign-in returns correctly. The 404 is Access falling back to the application's domain as written when it has no return page. Fix on `claude/pwa-login-landing`: the Worker answers `GET /api/*` with 302 to `/`; 10 tests added; API 39 files / 1134 pass, both tsc checks clean; DS TDD 4.1 amended | Not reproduced with a signed-in session (none available here). Which step led there (sign-out then login, or another) is to be confirmed by the user |
