# PWA Swarm Plan

Orchestration plan for implementing `specs/PWA_TDD.md`, and the hosting change it depends on (`specs/DEVICE_SESSION_TDD.md` section 4), with the agents in `.claude/agents/pwa-*.md`. The orchestrator is the main Claude Code session. Subagents do not spawn subagents and do not commit. The orchestrator integrates, runs the gate checks, and commits locally. Nothing is pushed, no PR is opened and nothing is deployed during the run. The user ships each branch and reports back at the checkpoints.

Status: Gates 0 to 4 passed. Waiting at Checkpoint C. Log in `specs/PWA_SWARM_LOG.md`.

Not in this plan: device sessions (`specs/DEVICE_SESSION_TDD.md` sections 5 to 13). No device table, no `/api/device` entrance, no `requireMount`.

## Agents

| Agent | Role | Invoked with |
|---|---|---|
| `pwa-hosting` | The hosting change: login address, `signIn()`, `ApiError` for the Access redirect, dev proxy | target: api, web |
| `pwa-shell` | Dependencies, Vite and TypeScript config, service worker, registration, font, headers, icons | target: build, icons |
| `pwa-core` | Plain modules: API client and connection state, environment and flags, store, offline set, sync and facade, session | target: client, env-flags, offline-set, store, sync, session |
| `pwa-ui` | React: screens, auth wiring, provider, banner and route gates, Dashboard, trip page, Account, install | target: screens, auth, provider, app, dashboard, trip, account, install |
| `pwa-qa` | Test harness for `web/`, the tests in TDD 13, the acceptance mapping | mode: login, harness, api, connection, offline-set, store, sync, session, acceptance |
| `pwa-security-reviewer` | Read-only security gate review (runs on Fable, high effort) | phase name |
| `pwa-reviewer` | Read-only correctness and regression gate review (runs on Fable, high effort) | phase name |
| `pwa-docs` | README sections, rollout notes, the device checklist | phase name |

The `mcp-*` and `audit-*` agents are not used.

## Branching

Three local branches, one per unit the user can ship. Each starts from the one before it.

| Branch | Holds | Ships as |
|---|---|---|
| `claude/pwa-hosting` | Setup commit, Phase 0 | The hosting change. Deploys API and web. |
| `claude/pwa-shell` | Phase 1 | The installable shell. Web only. |
| `claude/pwa-offline` | Phases 2, 3 and 4 | Offline storage and reading, install card, docs. Web only. |

- The orchestrator commits at every gate with a message naming the phase. It never pushes, never opens a PR and never touches `main`.
- At each gate the orchestrator records the branch tip in the log.
- PRs here are squash-merged, so `main` never contains a branch's own commits. When the user has merged a branch, the orchestrator fetches and moves the next branch with `git rebase --onto origin/main <recorded tip of the merged branch> <next branch>`. A plain `git rebase origin/main` would replay the merged commits onto their squashed copy. If the user changed the branch while shipping it, conflicts are resolved in favour of `origin/main`.
- The working tree has two unrelated changes from before this work (`.claude/agents/mcp-security-reviewer.md` modified, `.github/workflows/.deploy-api.yml.swp` deleted). They stay out of every commit.

## Setup

1. Create `claude/pwa-hosting` from `main`.
2. Commit the four specs (`PWA_FDD`, `PWA_TDD`, `DEVICE_SESSION_FDD`, `DEVICE_SESSION_TDD`), this plan and the eight agent definitions.
3. Record the base commit (`main` before the setup commit) in the log. Reviewers diff against it or against the previous gate's commit, as their line says.
4. Record the baseline in the log: `npm test` and `npx tsc --noEmit` in `api/`; `npm run build` and `npm run lint` in `web/`, with the count of lint errors that exist today. Later gates compare against these numbers.

## Phases

Agents listed on one line run in parallel in a single message. Lines run in order. A phase ends at its gate.

### Phase 0: Hosting change (`claude/pwa-hosting`)

1. `pwa-hosting api` | `pwa-hosting web`
2. `pwa-qa login`
3. Orchestrator, with both dev servers running: `GET /api/auth/login?next=/trips/x` answers `302` to `/trips/x`; `next=//example.com` and `next=/api/trips` answer `302` to `/`; `GET http://localhost:5173/api/auth/me` with the dev header still answers `200` now that the proxy keeps the `/api` prefix.
4. `pwa-security-reviewer phase-0` | `pwa-reviewer phase-0`
5. Fix findings rated high or critical by re-invoking the owning agent with the finding text. Re-run the reviewer that raised the finding on the fix.

Gate 0: API tests green and `tsc` clean; OpenAPI snapshot unchanged; `web/` builds with no new lint errors; error messages shown by pages are unchanged; the three checks in line 3 pass; both reviewers say go. Commit.

**Checkpoint A (user).** Ship `claude/pwa-hosting` and let both deploy workflows finish. Only then change the "Trips" Access application from `<host>` to `<host>/api/*` (`specs/DEVICE_SESSION_TDD.md` 4.1). Check `specs/DEVICE_SESSION_FDD.md` 12 items 1 and 5: a signed-out browser loads the app, goes to the Access login and returns to the page it asked for, and sign-out still works. The orchestrator does not wait here. Phase 1 does not depend on the answer.

### Phase 1: Installable shell (`claude/pwa-shell`)

1. `pwa-shell build` | `pwa-core client`
2. `pwa-shell icons`
3. `pwa-ui screens`
4. `pwa-qa harness`
5. `pwa-qa api` | `pwa-qa connection`
6. Orchestrator live check, on the production build (`npm run build && npm run preview`) in a browser: the worker activates and controls the page; with the preview server stopped, a navigation to `/trips/x` renders the app and shows the offline screen, not "Authenticating..."; fetches to `/api/auth/me` and `/cdn-cgi/access/logout` are rejected, not answered by the worker; Cache Storage holds the precache and nothing from `/api/`; the body's computed font family starts with "Inter Variable". Afterwards unregister the worker and clear its caches.
7. `pwa-security-reviewer phase-1` | `pwa-reviewer phase-1`
8. Fix high or critical findings; re-review.

`icons` runs alone because it installs `sharp` temporarily: that must not race the `build` target's `npm install`, nor change `node_modules` under another agent's `tsc` and lint. `screens` needs `useConnection` from `client`.

The live check uses the production build, not `build:offline-dev`. In a dev build a failed `GET /auth/me` clears the dev email and shows the dev login (`auth.tsx`, kept by TDD 10.2 for a tab), so the offline screen can never appear there. The production build has no dev login, so with the preview server running and no Access in front of the local API the page stays on "Authenticating...". That is expected: only the state with the server stopped is checked.

Gate 1: `npm run build`, `npm test` and `npx tsc --noEmit -p test/tsconfig.json` pass in `web/`; no new lint errors; `dist/` has `sw.js` and a manifest with the fields of FDD 5.1; `dist/index.html` has no Google Fonts link and no Google Identity script; the precache list is the build's own files and nothing else; `sharp` is in neither `package.json` nor the lockfile; the four icons exist with the sizes in TDD 4.1 and the orchestrator has looked at them; the live check passes; both reviewers say go. Commit.

**Checkpoint B (user).** Finish checkpoint A first, the Access change included: the shell assumes the app's files are public. Then ship `claude/pwa-shell`. On an iPhone, an Android phone and desktop Chrome, go through `specs/PWA_FDD.md` section 11, items 1 to 5, and acceptance criteria 1, 14 and 18. The orchestrator stops here and waits for the report on checkpoints A and B. A failed item, sign-in inside the installed app on iOS above all, changes the design, so Phases 2 to 4 do not start before the user says to go on.

### Phase 2: Store, sync and session (`claude/pwa-offline`)

1. `pwa-core env-flags` | `pwa-core offline-set`
2. `pwa-core store`
3. `pwa-core sync`
4. `pwa-core session`
5. `pwa-qa offline-set` | `pwa-qa store` | `pwa-qa sync` | `pwa-qa session`
6. `pwa-ui auth`
7. `pwa-ui provider`
8. Orchestrator live check on `npm run dev` with the API running: with `dev_force_installed` set, after one start the `trips-offline` database holds the owner and one bundle per upcoming trip of the dev user; with the flag removed and storage cleared, `indexedDB.databases()` does not list `trips-offline` after a start.
9. `pwa-security-reviewer phase-2` | `pwa-reviewer phase-2`
10. Fix high or critical findings; re-review.

`session` follows `sync` because its wipes go "by the rule in 8.4", which is the facade in `offline/index.ts` that `sync` writes.

In line 5 each QA mode runs only its own test file (`npx vitest run test/<file>`) and does not edit `test/helpers.ts` or `test/setup.ts`. A mode that needs a new shared helper keeps it in its own file and names it in its report. The orchestrator moves shared helpers afterwards and runs the whole suite.

Gate 2: build, tests and both type checks pass; no new lint errors; the lint rule that keeps pages away from `offline/store` and `offline/sync` is in place and a deliberate violation fails it; the live check passes; both reviewers say go. Commit.

### Phase 3: Offline reading (`claude/pwa-offline`)

1. `pwa-ui app` | `pwa-ui dashboard` | `pwa-ui trip` | `pwa-ui account`
2. Orchestrator live check on `npm run dev` with `dev_force_installed`: load the Dashboard and one trip, stop the API, reload. The banner says offline with a time, the Dashboard lists the saved trips, a trip that was never opened shows its itinerary, and no write control, History button, Activity section or invite control is visible. Start the API: within 30 seconds the banner goes and the controls return.
   - Tab, dev: remove the flag, stop the API, reload. The dev login appears with its "is the API running" line (TDD 10.2 keeps it for a tab) and no saved trip is shown.
   - Tab, production build (`npm run build && npm run preview`): stop the preview server and reload. The offline screen appears with Retry and no trips.
   - Installed, with the real worker (`npm run build:offline-dev && npm run preview`, port 4173): this origin has its own storage, so first sign in through the dev login with the API running, set `dev_force_installed`, reload and wait for the sync. Then stop the preview server and the API and cold start: the worker serves the shell, the banner says offline and the saved trips are listed.
   - Afterwards unregister the worker and clear storage on both ports.
3. `pwa-security-reviewer phase-3` | `pwa-reviewer phase-3`
4. Fix high or critical findings; re-review.

Gate 3: build, tests and type checks pass; no new lint errors; with a connection, editing a trip, editing an itinerary item, the participant controls and the Activity section behave as on `main`; the live check passes; both reviewers say go. Commit.

### Phase 4: Install, hardening, docs (`claude/pwa-offline`)

1. `pwa-ui install`
2. `pwa-qa acceptance`
3. `pwa-security-reviewer phase-4` | `pwa-reviewer phase-4` (both on the full diff of all three branches against the base commit recorded in Setup, with the list of findings deferred at earlier gates)
4. Fix every finding rated medium or above via the owning agent; re-review.
5. `pwa-docs phase-4`

Gate 4: every criterion of FDD 10 is mapped to a named test or to a numbered step in the device checklist; the production bundle contains no `dev_force_installed` and no `X-Dev-User-Email`; both reviewers go with nothing medium or higher open; docs verified against the code. Commit.

**Checkpoint C (user).** Ship `claude/pwa-offline` (Phases 2 to 4 go out together, FDD 9). Work through `specs/PWA_DEVICE_CHECKLIST.md` on the three devices.

## File ownership

Parallel agents in the same line must touch disjoint files. Paths are under `web/` unless they start with `api/`.

| Owner | Files |
|---|---|
| hosting api | The `/login` handler and `safeNext` in `api/src/routes/auth.ts` |
| hosting web | `src/lib/signIn.ts`, the error classes in `src/lib/api.ts`, `src/lib/auth.tsx`, the proxy block in `vite.config.ts` |
| shell build | `package.json`, `package-lock.json`, `vite.config.ts`, `tsconfig.json`, `tsconfig.app.json`, `tsconfig.sw.json`, `tsconfig.node.json`, `index.html`, `public/_headers`, `src/sw.ts`, `src/lib/offline/registerSw.ts`, `src/main.tsx`, `src/index.css`, `src/vite-env.d.ts` |
| shell icons | `public/icons/`, `scripts/make-icons.mjs` |
| core client | `src/lib/api.ts`, `src/lib/offline/connection.ts` |
| core env-flags | `src/lib/offline/env.ts`, `src/lib/offline/flags.ts` |
| core offline-set | `src/lib/offline/offlineSet.ts` |
| core store | `src/lib/offline/store.ts` |
| core sync | `src/lib/offline/sync.ts`, `src/lib/offline/index.ts`, `eslint.config.js` |
| core session | `src/lib/offline/session.ts` |
| ui screens | `src/components/ConnectionScreens.tsx`, `ProtectedRoute` in `src/App.tsx` |
| ui auth | `src/lib/auth.tsx` |
| ui provider | `src/lib/offline/OfflineProvider.tsx`, the provider tree in `src/App.tsx` |
| ui app | `src/App.tsx`, `src/components/OfflineBanner.tsx`, `src/components/ConnectionScreens.tsx`, `src/pages/AcceptInvite.tsx` |
| ui dashboard | `src/pages/Dashboard.tsx`, `src/components/TripCard.tsx` |
| ui trip | `src/pages/TripDetail.tsx` |
| ui account | `src/pages/Account.tsx` |
| ui install | `src/lib/offline/install.ts`, `src/components/InstallCard.tsx`, `src/components/OfflineSection.tsx`, `src/main.tsx`, and the placement lines in `Dashboard.tsx` and `Account.tsx` |
| qa | `api/test/auth.login.test.ts`, `vitest.config.ts`, `test/**`, a `test/**` block in `eslint.config.js` if lint needs one |
| docs | `README.md`, `specs/PWA_DEVICE_CHECKLIST.md` |
| orchestrator | `specs/PWA_SWARM_LOG.md`, dated amendments to the specs |

When an agent reports that it needs a change outside its ownership, the orchestrator makes that change itself if it is under ten lines, or re-invokes the owner.

## Decisions already made (do not reopen)

- Trips and identity are stored only by the installed app, always, with no prompt and no switch. A browser tab stores nothing and never reads the store. (user, 2026-11-28)
- Grace period 3 days, maximum age 30 days, cap 50 trips. An admin's device keeps every trip that has not ended. (user, 2026-11-28)
- Icons are the existing logo on a square canvas. (user, 2026-11-28)
- Sign-out keeps the full navigation to the Access logout. (user, 2026-11-28)
- Sign-in is renewed as the app is opened, at most once in 5 minutes, and never while it is being read. (user, 2026-11-28)
- The app's files are public and Access covers the API. The hosting change ships first. (user, 2026-11-28)
- Device sessions are a separate feature and are not built here. (user, 2026-11-28)
- A wipe clears both object stores in one transaction. It does not delete the database. (TDD 7.4)
- Registration is our own five lines, not `virtual:pwa-register`. No page is ever reloaded by the worker. (TDD 2, 4.5)
- No service worker under `vite dev`. No DOM test environment. No tests in the deploy workflow. (TDD 4.7, 13, 15)
- Vitest 4, the major `api/` uses. (TDD 2)

## Orchestrator rules

- Brief every agent with: its target or mode, the phase, which spec sections to read, the paths it owns, and the relevant lines from earlier agent reports (for example the exported signatures of `store.ts` for `sync` and `session`, or the context fields `pwa-ui auth` added for `provider` and `app`). Agents start with no memory of this session.
- After every line, run `npm run build` and `npm run lint` in `web/` yourself, and from `pwa-qa harness` onwards also `npm test` and `npx tsc --noEmit -p test/tsconfig.json`, and in Phase 0 also `npm test` and `npx tsc --noEmit` in `api/`. Do not trust a report that omits verbatim output.
- Agents running in parallel check their own work with `npx tsc -b` and their own test file. Only the orchestrator runs `npm run build` while a line is in progress, because parallel builds overwrite each other's `dist/`. Only `pwa-shell build` runs `npm install` with a save.
- Invoke `pwa-ui trip` at high effort. The agent's default is medium, and the trip page carries read-only mode and the write-through, where a mistake shows a Viewer what they should not see.
- Never let two agents edit the same file concurrently. If a line would violate ownership, serialize it.
- Do not skip a gate. If a gate fails, re-invoke the owning agent with the exact failure output. After two failed attempts on the same item, stop and report to the user with the failing output and the options.
- When a builder shows that the TDD is wrong, amend the TDD in place with a dated note, log it, and tell the agents that depend on the changed section. Do not let code and spec drift apart silently.
- Before each reviewer line, run a production `npm run build` in `web/` so `dist/` is the bundle that would ship. The two reviewers are read-only and run in parallel. Neither builds. Tell each the commit to diff against: the previous gate's commit, or the base commit for Phase 4.
- A gate needs a go from both reviewers. Log every finding below the fix threshold as a follow-up, and hand the full list to both reviewers in Phase 4.
- Live checks use the browser tools when they are available. When they are not, write the steps into the log and ask the user to run them. Always unregister the service worker and clear its caches afterwards.
- Do not push, open PRs, deploy, or change anything in Cloudflare.
- No hard-coded config anywhere: no hostname, team domain, id, key or token in source. Every URL the web app uses is relative.
- Keep a running `specs/PWA_SWARM_LOG.md` with one line per agent invocation: phase, agent, target, outcome, follow-ups. Commit it with each gate.
