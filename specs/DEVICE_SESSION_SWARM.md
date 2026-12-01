# Device Session Swarm Plan

Orchestration plan for implementing `specs/DEVICE_SESSION_TDD.md` sections 5 to 13 (the device token feature of `specs/DEVICE_SESSION_FDD.md`) with the agents in `.claude/agents/device-*.md`. The orchestrator is the main Claude Code session. Subagents do not spawn subagents and do not commit. The orchestrator integrates, runs the gate checks, and commits locally. Nothing is pushed, no PR is opened, nothing is deployed and nothing is changed in Cloudflare or in the GitHub settings during the run.

Agents do every verification an agent can do, on this machine's iPhone Simulator, Android emulator and desktop Chrome. The user's part is what an agent may not do (ship a branch, change Cloudflare, set the switch) and the few checks no agent can do (see "Who verifies what").

Status: Phases 0 to 4 done (2026-12-01); Checkpoint A done (#52 merged, Bypass created); Checkpoint B (ship claude/device-web, set the switch, Part 2 and Part 3 of the checklist) open. Log in `specs/DEVICE_SESSION_SWARM_LOG.md`.

Already done and not in this plan: the hosting change (TDD 4, PRs #44 and #45) and the offline PWA (`specs/PWA_SWARM.md`, PRs #46 to #50). Not built here: binding the token to a key on the device (FDD 13).

## Where this starts from

The plan was written against `origin/main` at `9cb953f`. Two facts shape it.

**Nothing in the TDD has been run** (TDD 14.1). Phase 0 starts with a spike.

**The TDD's web half describes the offline app as it was designed, not as it was built.** The offline build changed `request()`, `startSession`, `endSession` and the link flow across three review rounds. Reading the merged code against TDD 7 and 10 gives the gaps below. Phase 0 closes each one in the TDD before a builder runs, because the same class of gap (a sign-out undone by a request in flight) cost three fix rounds at Gate 2 of the PWA run.

| # | Gap | Default the reconcile starts from |
|---|---|---|
| 1 | **Sign-out against an enrollment or exchange in flight.** `resolveIdentity` enrolls after an Access answer (TDD 10.3). A sign-out tapped at that moment ends nothing, and the reply then sets the cookies: a device that outlives the sign-out. | Enrollment runs only after `startSession`'s `stale()` check. Sign-out waits for a running enrollment or exchange, then calls `endDevice()`. |
| 2 | **Pending sign-out.** As built, step 1 of `startSession` asks `getMe` whether the Access session is alive. An answer from the device entrance says nothing about that, and `resolveIdentity` would enroll again. | Step 1 calls `endDevice()` first, then asks the Access entrance, and never enrolls. `SessionDeps` carries the two functions separately. |
| 3 | **The link flow.** `endForLink` wipes and sends the browser to the Access logout, then to the link page as the other email. The device cookie still belongs to the first user, so the app comes back as that user and the link is never offered. FDD 5.6 has no row for it. | `endForLink` ends the device. So does the dev-only branch of `logout`. |
| 4 | **A refused device is not "no access".** `startSession` wipes the store and shows "no access" for a `401` or `404` from `getMe`. | A refused exchange surfaces as `access_redirect`, as TDD 10.2 says, and a test pins that it never reaches the wipe. |
| 5 | **"Switched off" looks like "not found".** TDD 10.2 treats a `404` on the device entrance as the switch being off. A trip that does not exist also answers `404`. | The wrapper's refusal is marked (a response header), and only a marked `404` clears the flag. |
| 6 | **Which calls use which entrance.** The invite page, the link page and enrollment are not on the allow-list (TDD 7.1), but `request()` picks one entrance for every call. | The wrappers of those calls pass `mount: "access"`. A test in each package holds the same list of paths. |
| 7 | **What the entrance reaches.** `/auth/me/*` includes the signed-in half of linking (`/auth/me/link-token`, `/auth/me/link`), email changes and OAuth grants. `/admin/*` includes user merge and OAuth client secrets. FDD 6.1 says linking is not reachable. | The TDD's list stands, so the Account and Admin pages work in the installed app. FDD 6.1 is reworded. The security reviewer's design review says whether any of it should need a fresh Access sign-in. |
| 8 | **`request()` as built** has tickets, `quiet` reads and a stall limit (`specs/PWA_TDD.md` 5, 9, 11.7) that TDD 10.2 does not mention. | The exchange and the repeat keep all three. The `401` that leads to an exchange reports no outcome by itself. |
| 9 | **Same-origin check under `DEV_MODE`** names `http://localhost:5173` (TDD 7.4). The dev server ran on 5174 during the PWA build, and the Vite proxy does not rewrite `Origin`. | Under `DEV_MODE`, any `http://localhost:<port>`. |
| 10 | **The switch.** TDD 2 commits `DEVICE_SESSIONS` in `wrangler.toml`, so switching on or off is a commit. | The deploy workflow passes it with `--var` from a repository secret of the same name, as it does for the Stage 2 MCP variables. Unset means off. The three durations stay committed defaults. |
| 11 | **An app whose cookies do not stick** (FDD 12.3 and 12.4 are unproven on iOS) would enroll at every launch and fill the device list. | The flag is set only after the first device request succeeds. A refused one, or an enrollment answered "switched off", stops enrollment for 24 hours. |
| 12 | **One audit record per ending** (FDD 10 18). `db.batch` runs the audit insert even when the conditional `UPDATE` matched no row. | Spike item. The insert is made conditional on the update. |
| 13 | **Code that moved since the TDD.** The fetch wrapper now also answers `GET /api/*`. Audit labels are per type (PR #50). The invite page signs in through its own application (`web/src/lib/invite.ts`). | Kept as built. The TDD's snippets are corrected to match. |
| 14 | **Revoking an Access session no longer signs out an installed app.** Steps of `specs/PWA_DEVICE_CHECKLIST.md` assume it does. | The README says how a device is ended. The affected checklist steps are amended in Phase 3. |

## Who verifies what

| What | Where | Who |
|---|---|---|
| Unit and route behavior | The test suites | `device-qa`, the orchestrator at every line |
| The API by hand, the app in a desktop browser | `npm run dev` in both packages | The orchestrator's live checks |
| Every step of the device checklist: install, enrollment, a launch after the session ran out, sign-out, the device lists, the switch going off, a new build | A local replica of the deployed build on the iPhone Simulator, the Android emulator and desktop Chrome (Phase 4) | `device-verify` |
| What only Cloudflare can show without a sign-in: the Bypass application wins over "Trips", the entrance is off or on, nothing outside the allow-list answers | `<host>`, signed out, with `curl` | The orchestrator, after the user says a deploy or a setting is done |
| What needs a signed-in session on `<host>` or days on a real phone | `<host>` | The user. An Access login needs a one-time code that a person types, and the Simulator is not a phone. The checklist keeps this list as short as it can and gives the reason for each step. |

The replica is the one PR #48 used (`specs/PWA_DEVICE_RESULTS.md`, "How the run was done"): the production build served the way Pages serves it, the real Worker with its own local database, and a stand-in for Cloudflare Access in front of `/api/*`. Here the stand-in also lets `/api/device/*` through untouched, as the Bypass application will. It is built outside the repository and nothing of it is committed.

`<host>` is never written into a file. The orchestrator reads it from the environment variable `TRIPS_HOST`, or asks the user for it once.

## Agents

| Agent | Role | Invoked with |
|---|---|---|
| `device-spike` | Runs every unverified assumption of TDD 14 and FDD 12.6 as real code, writes `specs/DEVICE_SESSION_SPIKE_RESULTS.md` | once |
| `device-api` | The Worker: settings, table, audit, device service, the two entrances, routes | target: config, schema, audit, service, entrance, routes |
| `device-web` | The app: entrance selection and exchange, enrollment, sign-out, device lists | target: client, session, auth, lists |
| `device-qa` | The tests of TDD 12 in `api/` and `web/`, the acceptance mapping | mode: service, routes, mount, security, audit, client, session, acceptance |
| `device-security-reviewer` | Read-only security review of the design and at every gate (Fable, high effort) | design, or the phase name |
| `device-reviewer` | Read-only correctness and regression review of the design and at every gate, and of the checklist and the device results (Fable, high effort) | design, the phase name, checklist, or results |
| `device-verify` | Builds the local replica and runs the device checklist on the Simulator, the emulator and desktop Chrome | mode: replica, probe, iphone, android, desktop |
| `device-docs` | README, rollout notes, `specs/DEVICE_SESSION_CHECKLIST.md`, `specs/DEVICE_SESSION_DEVICE_RESULTS.md` | phase-3, or results |

Builders, QA, verification and docs run on Sonnet and the spike on Opus, as the user set the earlier agents. The `pwa-*`, `mcp-*` and `audit-*` agents are not used.

## Branching

Two local branches, one per unit the user ships. Both are inert in production until the switch is set.

| Branch | Holds | Ships as |
|---|---|---|
| `claude/device-api` | Setup commit, Phases 0 and 1 | The API with the feature switched off. Deploys the API and applies one migration. |
| `claude/device-web` | Phases 2 to 4 | The app client, the device lists, the docs and the device results. Deploys the web app. |

- `claude/device-api` starts from `origin/main` after a fetch. The local `main` is behind it. `claude/device-web` starts from the tip of `claude/device-api`.
- The orchestrator commits at every gate with a message naming the phase, and records the branch tip in the log. It never pushes, never opens a PR and never touches `main`.
- PRs here are squash-merged. When the user has merged `claude/device-api`, the orchestrator fetches and moves the next branch with `git rebase --onto origin/main <recorded tip of the merged branch> claude/device-web`. A plain `git rebase origin/main` would replay the merged commits onto their squashed copy. If the user changed the branch while shipping it, conflicts are resolved in favour of `origin/main`.
- A fix in `api/` that is found after `claude/device-api` has shipped goes on `claude/device-web`, which then deploys both.
- The working tree may hold a change from before this work: a deleted `.github/workflows/.deploy-api.yml.swp`. It stays out of every commit.

## Setup

1. `git fetch`, then create `claude/device-api` from `origin/main`.
2. Commit this plan and the eight agent definitions, if they are not on `main` already.
3. Record the base commit in the log. Reviewers diff against it or against the previous gate's commit, as their line says.
4. Record the baseline in the log: in `api/`, `npm test`, `npx tsc --noEmit`, `npx tsc --noEmit -p test/tsconfig.json` and `npm run check:audit`; in `web/`, `npm run build`, `npm test`, `npx tsc --noEmit -p test/tsconfig.json` and `npm run lint` with the count of lint errors that exist today. Later gates compare against these numbers.
5. Check the machine and record it in the log: `xcrun simctl list devices` shows an iOS runtime, `adb` and an Android system image with Google Play are present, Chrome is installed, and whether Appium with its XCUITest driver is available. What is missing and can be installed without touching the repository's package files is installed by `device-verify replica` in Phase 2. What cannot be is reported to the user now, not at Phase 4.
6. Read `TRIPS_HOST`. If it is not set, ask the user for the hostname once and keep it out of every file.

## Phases

Agents listed on one line run in parallel in a single message. Lines run in order. A phase ends at its gate.

A builder and a QA mode never share a line. The API tests bundle the whole Worker, so a test run beside a half-written module fails for no reason of its own.

### Phase 0: Spike and reconcile (`claude/device-api`)

1. `device-spike`
2. Orchestrator: amend `specs/DEVICE_SESSION_TDD.md` (sections 2, 6 to 10 and 12) and `specs/DEVICE_SESSION_FDD.md` (5.6, 6.1, 11) against the code on `main` and the spike results. Every gap in the table above gets a decision, written where a builder will read it, with a dated note. TDD 10.3 and 10.4 are rewritten as tables with one row per case, in the form of `specs/PWA_TDD.md` 10.1, so QA can write one test per row.
3. `device-security-reviewer design` | `device-reviewer design`
4. Amend for every finding rated medium or above. Re-run the reviewer that raised it on the amended sections.

Gate 0: every spike item has a verdict with evidence; every gap in the table has a decision in the TDD; TDD 10 names no function, field or flag of the offline app that the code on `main` does not have; both reviewers say go. Commit.

**Checkpoint 0 (user).** The orchestrator reports the amendments and the defaults it took in a few lines. It does not wait, with one exception: it stops if an amendment would change something the FDD promises (a lifetime, who can enroll, what the device entrance reaches, what a sign-out ends).

### Phase 1: API, switched off (`claude/device-api`)

1. `device-api config` | `device-api schema`
2. `device-api audit`
3. `device-api service`
4. `device-qa service`
5. `device-api entrance`
6. `device-api routes`
7. `device-qa routes`
8. `device-qa mount` | `device-qa security` | `device-qa audit`
9. Orchestrator live check with `npm run dev` in `api/`, the switch on locally, and `curl`:
   - Enrollment with the dev header, the client header and an `Origin` answers `201` with two `Set-Cookie` lines carrying `HttpOnly`, `SameSite=Strict` and the two paths, and a body with no secret in it.
   - `GET /api/device/auth/me` answers `200` with the session cookie, `403` without the client header, and `401` with the dev header alone. `GET /api/trips` with the session cookie alone answers `401`.
   - `/api/device/eval/keys`, `/api/device/auth/login`, `/api/device/auth/device`, `/api/device/docs` and `/api/session/exchange` answer `404`.
   - With `session_expires_at` set to the past through `wrangler d1 execute --local`, the device request answers `401`, the exchange answers `200` with two new cookies, and the request then answers `200`. After that the replaced device token is refused and the row is revoked with `reuse_detected`.
   - With `last_seen_at` moved back 31 days, the exchange answers `401` and the row is revoked with `idle`.
   - With the switch off, every `/api/device/*` path and the enrollment answer `404`.
   - Afterwards delete the rows the check created.
10. `device-security-reviewer phase-1` | `device-reviewer phase-1`
11. Fix every security finding rated medium or above and every other finding rated high or above, by re-invoking the owning agent with the finding text. Re-run the reviewer that raised the finding on the fix.

The service is tested (line 4) before anything is built on it. `routes` follows `entrance` because both edit `api/src/index.ts`. In line 8 each QA mode runs only its own test file and does not edit `api/test/helpers/device.ts`, which `device-qa routes` creates. If two test runs interfere, the modes are run one after the other.

*Amended 2026-11-30 (Phase 0, design correctness review M3):* the two existing-test changes and the full expected snapshot difference are listed in `specs/DEVICE_SESSION_TDD.md` 12 ("Allowed changes to existing tests"); Gate 1 checks against that list.

Gate 1: `npm test`, both type checks and `npm run check:audit` pass in `api/`; every test that existed at the baseline still passes unchanged, apart from the changes listed in TDD 12 ("Allowed changes to existing tests"); the OpenAPI snapshot changed exactly as that list says; with the switch off the test suite shows no route, cookie or row that a request can reach or create; `web/` is untouched; the live check passes; both reviewers say go. Commit.

**Checkpoint A (user).** Ship `claude/device-api` and let the deploy finish. It applies migration `0013` and leaves the feature off. Only then create the Access application "Trips - Device sessions" on `<host>/api/device/*` with a Bypass policy (FDD 8), and say so. These two steps are the user's whole part. The orchestrator does not wait here.

When the user says both are done, the orchestrator checks FDD 12 item 2 on `<host>` with `curl`, signed out: `/api/device/trips` and `/api/device/session/exchange` answer `404` from the Worker with no redirect, `/api/trips` still answers with the redirect to the Access login, and `/` still loads. *Amended 2026-11-30 (Phase 0 security review F7, N3):* also, with `curl --path-as-is`, `/api/device/../openapi.json`, `/api/device/%2e%2e/docs`, `/api//device/../openapi.json`, `/api/device\..\openapi.json`, `/api/Device/trips` and `/api/eval/../openapi.json` each answer an Access redirect or a `404`, never a `200`. The "Trips - Eval" application already shows that the longer path wins, so a failure here is a setup mistake to report, not a reason to stop the build.

### Phase 2: App client (`claude/device-web`)

1. `device-web client`
2. `device-qa client`
3. `device-web session`
4. `device-qa session`
5. `device-web auth`
6. Orchestrator live check in a browser, on `npm run dev` in `web/` and `api/` with the switch on locally:
   - Installed (`dev_force_installed`), first start: one enrollment, the enrolled flag set, `document.cookie` shows neither cookie, and every later request goes to `/api/device/` with the client header. A reload enrolls nothing.
   - With the session aged through `wrangler d1 execute --local`: a reload makes one exchange and repeats the refused request once. With a sync running, four refused requests still make one exchange.
   - With the row revoked the same way: the exchange is refused, the flag goes, and the app carries on through the Access entrance. Locally the dev header then answers and the app enrolls again. In production this is where the login appears.
   - Sign out: the logout call answers `204`, the row is revoked with `signed_out`, the flag is gone and the store is empty. Starting a link from the Account page revokes the row before the page leaves.
   - Tab (no `dev_force_installed`, clean storage): no request to `/api/auth/device`, and none to `/api/device/` except the logout call at sign-out.
   - With the API restarted switched off and the flag still set: the first request is refused as switched off, the flag goes, and the app works through the Access entrance.
   - Afterwards delete the rows, the cookies and the flag.
7. `device-verify replica`
8. `device-verify probe iphone` | `device-verify probe android`
9. `device-security-reviewer phase-2` | `device-reviewer phase-2`
10. Fix findings by the rule of Phase 1 line 11; re-review.

Line 7 builds the replica once, with one stack per device, and proves it with `curl` before any device uses it. Line 8 is the early answer to FDD 12 items 3 and 4, the one assumption that could change the design: in the installed app on each platform, the cookies set by the enrollment reply are kept across a restart of the app, and a launch with an aged session exchanges without a login. If either probe shows the cookies are not kept, the orchestrator stops and reports to the user with the evidence and the options. A probe that fails because of the harness is fixed and run again, and does not count.

The production sign-out path (the Access logout) cannot run under `npm run dev`. It runs against the stand-in in Phase 4.

Gate 2: in `web/`, `npm run build`, `npm test` and the test type check pass with no new lint error; every test that existed at the baseline still passes unchanged, apart from those the amended TDD 10.4 names; the production bundle contains no `dev_force_installed` and no `X-Dev-User-Email`; `api/` is unchanged since Gate 1 or its checks pass again; the live check passes; both probes pass; both reviewers say go. Commit.

### Phase 3: Device lists and docs (`claude/device-web`)

1. `device-web lists`
2. `device-qa acceptance`
3. Orchestrator live check in a browser: the Account page lists the installed app's device with "This device"; "Sign out" on another row removes it and that device's next request is refused; "Sign out" on this device's row runs the normal sign-out; the Admin page lists the device with its user; a tab that never installed lists nothing of its own; the Activity feed shows "Installed app" for a change made through a device.
4. `device-security-reviewer phase-3` | `device-reviewer phase-3` (both on the full diff of both branches against the base commit, with the list of findings deferred at earlier gates)
5. Fix every finding rated medium or above via the owning agent; re-review.
6. `device-docs phase-3`
7. Orchestrator: amend `specs/PWA_FDD.md` and `specs/PWA_TDD.md` with dated notes for the five changes of FDD 11, as built.

The checklist that line 6 writes has three parts: steps `device-verify` runs on the replica, signed-out checks the orchestrator runs on `<host>`, and steps only a person can do. A step is in the third part only if it needs a signed-in session on `<host>` or days on a real phone, and it says which.

Gate 3: every criterion of FDD 10 is mapped to a named test or to a numbered step of the checklist; both reviewers go with nothing medium or higher open; docs checked against the code; all the checks of Gates 1 and 2 pass on the final tree. Commit.

### Phase 4: Device verification (`claude/device-web`)

1. `device-reviewer checklist`: every step can be passed by a correct build and failed by a broken one, every manual criterion of FDD 10 and FDD 12 items 3 and 4 has a step on each device it applies to, and no step is left to a person that the replica could show. The orchestrator corrects the checklist before anything runs. Six of the PWA run's ten partial results came from steps no correct build could pass.
2. Orchestrator: rebuild the replica's web app and Worker from the Gate 3 commit, and build the second version the update step needs (the same tree plus a one-line comment, never committed).
3. `device-verify iphone` | `device-verify android` | `device-verify desktop`
4. `device-reviewer results`: every status against its evidence, and every failure or weak pass traced to the FDD, the TDD and the code as a product finding, a checklist correction or a harness limit.
5. Fix every product finding rated medium or above via the owning agent, with a test where a test can catch it. Then rebuild the replica and re-invoke `device-verify` for the failed steps and the steps the fix could affect, on every device they apply to.
6. `device-security-reviewer phase-4` | `device-reviewer phase-4` on the fixes, when there were any.
7. `device-docs results`

In line 3 each device has its own stack and its own evidence directory, and each agent writes its own results file there. The Simulator and the emulator are devices created for the run. What stands in for what follows the table in `specs/PWA_DEVICE_RESULTS.md`: the stack going offline for airplane mode, the stand-in revoking a session for Zero Trust, a row aged in the local database for a day or a month passing, the Worker restarted switched off for the switch.

Gate 4: every step of the first part of the checklist has a status with evidence on each device it applies to; no step failed for a product reason; every partial result is explained as a checklist correction or a harness limit and the reviewer agrees; the checks of Gates 1 and 2 pass on the final tree; `specs/DEVICE_SESSION_DEVICE_RESULTS.md` is written; nothing of the replica or the evidence is in the repository. Commit.

**Checkpoint B (user).** Finish Checkpoint A first, the Bypass application included. Ship `claude/device-web`. Nothing changes for anyone yet. Then set the switch and deploy the API again, and say so. By the default of gap 10 that is the repository secret `DEVICE_SESSIONS` set to `on`. The README has the steps as built. To back out, clear the switch and deploy: every installed app falls back to the Access session (TDD 13).

When the user says the switch is set, the orchestrator runs the second part of the checklist on `<host>` with `curl`, signed out: with the client header and the host's own `Origin`, the exchange address answers `401` without a cookie where it answered `404` before; without the client header it answers `403`; a path outside the allow-list still answers `404`; enrollment and `/api/trips` still answer with the redirect to the Access login.

What is left for the user is the third part of the checklist. It is expected to be three or four steps: open the installed app signed in and find it under "Signed-in devices"; open it the next day and see no login; on a real iPhone, open it again after 8 days without use (FDD 12 item 3: the Simulator cannot show a rule that depends on days passing on a phone).

## File ownership

Parallel agents in the same line must touch disjoint files.

| Owner | Files |
|---|---|
| spike | `specs/DEVICE_SESSION_SPIKE_RESULTS.md` |
| api config | `api/wrangler.toml`, `api/.dev.vars`, `api/.dev.vars.example`, the `Env` type in `api/src/db/index.ts`, `.github/workflows/deploy-api.yml` |
| api schema | `api/src/db/schema.ts`, `api/drizzle/0013_*.sql`, `api/drizzle/meta/` |
| api audit | `Channel` in `api/src/db/index.ts`, `api/src/services/audit.ts`, `api/src/schemas/audit.ts` |
| api service | `api/src/services/deviceSessions.ts` |
| api entrance | The default export of `api/src/index.ts`, `api/src/lib/mount.ts`, `api/src/lib/sessionCookies.ts`, `api/src/middleware/auth.ts`, `api/src/middleware/sameOrigin.ts`, `api/src/middleware/rateLimit.ts` |
| api routes | `api/src/routes/session.ts`, `api/src/schemas/device.ts`, the device handlers in `api/src/routes/auth.ts` and `api/src/routes/admin.ts`, the mount lines in `api/src/index.ts`, and (amended 2026-11-30, TDD 7.2) the step-up guards on the existing routes in `auth.ts`, `admin.ts`, `invites.ts` and the `userId` check in `participants.ts` |
| web client | `web/src/lib/deviceSession.ts`, `web/src/lib/api.ts`, `web/src/lib/offline/flags.ts` |
| web session | `web/src/lib/offline/session.ts` |
| web auth | `web/src/lib/auth.tsx`, and `web/src/lib/offline/OfflineProvider.tsx` where the amended TDD says so |
| web lists | `web/src/lib/types.ts`, the list wrappers in `web/src/lib/api.ts`, `web/src/lib/auditText.ts`, `web/src/components/DevicesSection.tsx`, `web/src/pages/Account.tsx`, `web/src/pages/Admin.tsx`, and (amended 2026-11-30, step-up call sites) `web/src/pages/TripDetail.tsx` |
| qa | `api/test/helpers/device.ts`, the four `device` and `services.deviceSessions` test files, added cases in the audit tests and `openapi.test.ts` with its snapshot, `web/test/deviceSession.test.ts`, added cases in `web/test/api.test.ts`, `session.test.ts`, `flags.test.ts` and `auditText.test.ts` |
| docs | `README.md`, `specs/DEVICE_SESSION_CHECKLIST.md`, `specs/DEVICE_SESSION_DEVICE_RESULTS.md`, the affected steps of `specs/PWA_DEVICE_CHECKLIST.md` |
| verify | Nothing in the repository. The replica, the tools it installs and the evidence live in the directory outside the repository that the orchestrator names in the brief. |
| orchestrator | `specs/DEVICE_SESSION_SWARM_LOG.md`, dated amendments to the specs |

When an agent reports that it needs a change outside its ownership, the orchestrator makes that change itself if it is under ten lines, or re-invokes the owner.

## Decisions already made (do not reopen)

- Only the installed app gets a long session. Tabs keep the Access session. (user, 2026-11-28)
- A device token is exchanged for sessions of standard length, 24 hours. (user, 2026-11-28)
- The token expires after 30 days without activity, sliding, and 180 days after enrollment at the latest. (user, 2026-11-28)
- The app's files are public and Access covers the API. Done. (user, 2026-11-28)
- This is a feature of its own, built after the offline PWA. (user, 2026-11-28)
- Both secrets are `HttpOnly` cookies with `SameSite=Strict` and a path. Only SHA-256 hashes are stored. (FDD 6.3)
- Each entrance takes one kind of credential, and neither is a fallback for the other. (FDD 6.1)
- No new package and no new secret. (TDD 2)
- No DOM test environment in `web/`, and no tests in the deploy workflows. (`specs/PWA_TDD.md` 13, 15)

Defaults that stand until the user says otherwise (FDD 13): the Admin page gets the device list for all users, and the token is not bound to a key on the device.

## Orchestrator rules

- Brief every agent with: its target or mode, the phase, which spec sections to read, the paths it owns, and the relevant lines from earlier reports (the exported signatures of `deviceSessions.ts` for `entrance` and `routes`; those of `deviceSession.ts` for `session` and `auth`). Agents start with no memory of this session.
- After every line run the checks of Setup step 4 for the package that changed. Do not trust a report that omits verbatim output.
- Invoke `device-api service`, `device-api entrance`, `device-web client`, `device-web session` and `device-web auth` at high effort, and `device-qa security` and `device-qa mount` at medium. The definitions default lower. These are the places where a mistake signs someone in who should not be. Invoke `device-verify replica` at high effort too: every device result rests on the stand-in behaving as Access does.
- A check goes to the user only when no agent can do it: it needs a signed-in session on `<host>`, days on a real phone, or an action this plan keeps from agents. Say which when asking. A missing tool is not such a reason: install it outside the repository or find another way to observe the same thing, and ask only after that has failed.
- On `<host>` the orchestrator sends signed-out `GET` and `POST` requests with `curl` and nothing else. It never types into the Access login, never sends a cookie or a token there, and never runs a load of requests against it. No subagent touches `<host>` at all.
- Never let two agents edit the same file concurrently. If a line would violate ownership, serialize it.
- Parallel agents check their own work with `npx tsc` and their own test file. Only the orchestrator runs `npm run build` in `web/` and the full suites while a line is in progress. No agent runs `npm install` with a save: no package is added.
- Do not skip a gate. If a gate fails, re-invoke the owning agent with the exact failure output. After two failed attempts on the same item, stop and report to the user with the failing output and the options.
- When a builder shows that the TDD is wrong, amend the TDD in place with a dated note, log it, and tell the agents that depend on the changed section. Do not let code and spec drift apart silently.
- Amend specs with the Edit tool, one passage at a time, never with a script that rewrites a file. Run `git diff --stat specs/` before every commit. A script emptied `specs/PWA_TDD.md` during the PWA run.
- Before each reviewer line in Phases 2 and 3, run a production `npm run build` in `web/` so `dist/` is the bundle that would ship. The two reviewers are read-only and run in parallel. Tell each the commit to diff against: the previous gate's commit, or the base commit for Phase 3.
- A gate needs a go from both reviewers. Log every finding below the fix threshold as a follow-up, and hand the full list to both reviewers in Phase 3.
- Live checks use the browser tools when they are available, and Chrome driven over its DevTools protocol when they are not. If port 5173 is taken, use the port Vite picks and say so in the log. Always remove the device rows, cookies and flags a check created, and never the user's other local data.
- The replica never uses the developer's local database, simulators or emulators: it has its own database directory and devices created for the run, and at the end only those are deleted. The evidence stays until the user has read the results.
- No cookie value, token or hash goes into the log, a report, a commit message or a spec. Tests create their own random values.
- Do not push, open PRs, deploy, or change anything in Cloudflare or in the repository's settings. The orchestrator never sets the switch.
- No hard-coded config anywhere: no hostname, team domain, audience, id, key or token in source. The switch and the durations are Worker variables. Every URL the web app uses is relative.
- Keep a running `specs/DEVICE_SESSION_SWARM_LOG.md` with one line per agent invocation: phase, agent, target, outcome, follow-ups. After each line of a phase, the last log row says what comes next, so a run that is cut off can be resumed from the log. Commit it with each gate.
