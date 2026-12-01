# Functional Design Document: Offline PWA

Status: Draft, 2026-11-28. Tracks issue #38, "PWA with offline storage of current and upcoming trips". Decisions 2026-11-28: trips are kept only in the installed app, which always keeps them and never asks; a browser tab keeps nothing and suggests installing where the app can be installed; the 3-day grace period, 30-day maximum age and 50-trip cap stand; an admin's device keeps every trip that has not ended; the install icon is the existing logo on a square canvas; sign-in is renewed when the app is opened, never while it is being read. Staying signed in on the installed app is a feature of its own, `specs/DEVICE_SESSION_FDD.md`. The app's files are served outside Cloudflare Access: that hosting change (`specs/DEVICE_SESSION_FDD.md` 5.1) is made before this build, and this document assumes it.

This feature has no PRD. This document carries the requirements and the functional design: what the app does once it is installed and when it has no connection, and the decisions that shape the build. Module-level detail (function signatures, test files) is in `specs/PWA_TDD.md`.

Code facts below were checked against the repository on 2026-11-28 (`main` at `d366376`).

## 1. Overview

People need their itinerary most when the connection is worst: on a plane, abroad without data, in a station underground. Today the web app shows nothing without a connection. The page does not load, and a tab that was already open loses everything on reload.

This feature makes the web app an installable Progressive Web App. The installed app keeps a copy of the user's current and upcoming trips. With no connection it still opens and shows those trips: header, participants and the full itinerary timeline. A browser tab keeps nothing: offline storage starts when the user installs the app. Offline is read-only. Edits need a connection.

All of the work is in `web/`. The API does not change.

Terms used below:

- **Offline set**: the trips that are kept on the device (5.2).
- **Offline store**: the on-device database that holds them (6.3).
- **Saved copy**: a trip as it was at the last successful sync.
- **Live**: data fetched from the API just now.

## 2. Goals

- The web app can be installed on iOS, Android and desktop Chromium browsers, and opens in its own window with its own icon.
- The installed app opens with no connection.
- Every trip in the offline set can be read offline in the installed app, including trips that were never opened on the device.
- The user can always tell live data from a saved copy, and how old the saved copy is.
- Nothing is kept on a device until its user installs the app. The installed app keeps trips without asking. A browser tab keeps no trips and no identity, and suggests installing where that is possible (5.6).
- Saved data belongs to one user, is removed at sign-out, and outlives that user's access only by a bounded time (7).
- With a connection, the app behaves as it does today.

## 3. Non-Goals

- Offline trips in a browser tab. A tab keeps no trip data, and without a connection it shows an offline screen (5.5).
- Editing offline. There is no write queue and no conflict resolution. Every write control is hidden while the app shows saved copies.
- Past trips offline, beyond a short grace period after the end date (5.2).
- Offline use of Activity history, invites, Account or Admin.
- Syncing while the app is closed. Periodic Background Sync exists only in Chromium and not on iOS. A saved copy is as fresh as the last time the app was open with a connection.
- Push notifications.
- Offline maps and attachments. Map links and provider links still need a connection.
- API changes. Sync uses the existing endpoints. A single bundle endpoint could replace the per-trip requests later.
- App store packaging.

## 4. Background and Constraints

### 4.1 The web app today

- React 19 SPA built with Vite 8. `BrowserRouter` with the routes `/`, `/trips/:tripId`, `/account`, `/admin` and `/invite/:token` (`web/src/App.tsx`).
- There is no service worker and no web app manifest. `web/public/` holds `favicon.png`, `favicon.svg` and `icons.svg`.
- Each page fetches its own data on mount through `request()` in `web/src/lib/api.ts`. There is no client cache. Failures surface as an `Error` with a message, so callers have no typed way to tell a network failure from an expired session or a `404`.
- `AuthProvider` (`web/src/lib/auth.tsx`) calls `GET /auth/me` at start. If the call fails, `user` stays null and `ProtectedRoute` shows "Authenticating..." indefinitely.
- The Dashboard splits trips into Upcoming and Past with `endDate < today`, where today is the UTC date. A trip with no end date is Upcoming.
- The trip page derives the user's trip role from the participant list, and its edit controls from that role and the global role.
- `index.html` loads the Inter font from Google Fonts and the Google Identity Services script. Nothing in `web/src` uses that script.
- The footer shows the build's git short hash.
- `web/` has no test runner.

### 4.2 Hosting and authentication

The SPA (Cloudflare Pages project `trips-web`) and the API (Worker on `<host>/api/*`) share one hostname. Today the "Trips" Cloudflare Access application covers all of it. This feature is built after the hosting change of `specs/DEVICE_SESSION_FDD.md` 5.1, which narrows that application to `/api/*`. From then on the app's files are public and only the API asks for a session. A request to the API without a valid `CF_Authorization` cookie is redirected to the Access login on the team domain.

| Fact | Consequence for this feature |
|---|---|
| The app's files are public. | A page load never meets the Access login. The service worker installs and updates without a session, and no Access page can reach a cache by way of a navigation. |
| Sign-in is a navigation to `/api/auth/login?next=<path>`, which is behind Access and returns the browser to `next`. | The app decides when to go there (5.7). The service worker leaves `/api/*` alone, so that navigation reaches Access. |
| A launch should run the newest build. | Navigations go to the network first and fall back to the saved shell (6.2). |
| `CF_Authorization` is HttpOnly and can expire while the device is offline. | The app cannot check offline whether the session is still valid. Saved copies are shown regardless (7). |
| `request()` uses `redirect: "manual"` and treats an opaque redirect as "Unauthorized". | The app can already tell "Access wants a login" from "no network". The design depends on keeping the two apart (5.4). |
| Sign-out navigates to `/cdn-cgi/access/logout`. The account-link flow fetches that URL and then navigates to `/api/auth/link/{token}`, a page rendered by the Worker. | The service worker leaves `/cdn-cgi/*` and `/api/*` alone, navigations included. |

### 4.3 What the app reads

| Data | Endpoint | Kept offline |
|---|---|---|
| Trip list | `GET /trips` | Yes. It returns full trip rows and defines the offline set. |
| Trip | `GET /trips/{id}` | Yes. Same shape as a row from the list. |
| Participants | `GET /trips/{id}/participants` | Yes. |
| Itineraries | `GET /trips/{id}/itineraries` | Yes, as projected by the API for the caller's role. |
| Invites | `GET /trips/{id}/invites` | No. Rows carry the invite token. |
| Activity and item history | `GET /trips/{id}/audit...` | No. |
| User directory | `GET /auth/users` | No. |
| Current user | `GET /auth/me` | Identity only: id, name, email, role, avatar URL. |

Expenses and documents have no UI in the web app today, so they are not kept. `GET /trips/upcoming` is not used: it returns at most 3 trips, only those with both dates set, and none of the data the trip page needs.

### 4.4 Platform constraints

| Platform fact | Effect |
|---|---|
| iOS has no install prompt API. | Install is manual: Share, then Add to Home Screen. The app can only show instructions. |
| An installed iOS app has its own storage, separate from Safari. | The installed app saves its copy on its first launch, which needs a connection, and the user may have to sign in again (11.1). |
| On Chromium the installed app and browser tabs share storage, the session cookie and the service worker. | A tab never reads or fills the store, but it wipes it on sign-out and when a different user signs in (5.7). |
| Safari deletes a site's script-writable storage after 7 days of browser use without the user interacting with the site. Installed home screen apps are counted by their own use. | Saving only in the installed app keeps trips out of the storage Safari clears. |
| Browsers may evict storage under pressure unless it is marked persistent. | The installed app requests persistent storage after the first sync. |
| `navigator.onLine` is true on a connection that goes nowhere. | Offline is decided by a request failing, not by this flag alone (5.4). |
| A standalone window has no reload button and no address bar. | Retry and Sync controls are part of the design (5.6). |

## 5. Functional Design

### 5.1 Install

| Manifest field | Value |
|---|---|
| `name`, `short_name` | Trips |
| `id`, `start_url`, `scope` | `/` |
| `display` | `standalone` |
| `background_color`, `theme_color` | `#fafafa`, the page background in `web/src/index.css` |
| `icons` | 192 and 512 px, plus a 512 px maskable icon. A 180 px `apple-touch-icon` is linked from `index.html`. |

The install icons are the existing logo, `web/public/favicon.png` (366 by 276 px, transparent background), centered on a square canvas. The 192 and 512 px icons keep the transparent background. The maskable icon and the `apple-touch-icon` get a solid `#fafafa` background, because Android crops the first and iOS fills transparency with black, and the maskable one keeps the logo inside the central 80 percent. The icons are generated once and committed under `web/public/icons/`. `favicon.svg` is left over from the Vite template and nothing references it.

Install is offered in two places in a browser tab: as a card on the Dashboard (5.6), and permanently in the Offline section of the Account page. (*As built, 2026-11-29:* the browser hands the app one install prompt at a time. Once it has been used or dismissed, the section stays and points to the browser's own install menu until the browser offers a prompt again.) What is offered depends on the platform:

- Chromium browsers: an "Install app" button, shown when the browser fires `beforeinstallprompt`. The browser's own install menu also works.
- iOS Safari: the two steps, Share then Add to Home Screen.
- Already running installed: nothing.
- A browser that cannot install: nothing.

Installing is what turns offline on (5.6), so both places say that the installed app keeps trips on the device.

### 5.2 The offline set

A trip is in the offline set when both are true:

1. `GET /trips` returns it for the signed-in user.
2. It has no end date, or its end date is no more than 3 days before today, by the device's local date.

This is the Dashboard's Upcoming tab plus the trips that ended in the last 3 days. The grace period keeps the trip available on the journey home. It also absorbs a time zone gap: the Dashboard compares against the UTC date, so for a traveler west of UTC a trip moves to Past during its final afternoon.

For each trip the store keeps one bundle: the trip row, the participant list and the itinerary list, exactly as the API returned them to this user. For a Viewer that is the viewer projection, without confirmation or ticket numbers.

An admin sees every trip, so an admin's device keeps every trip that passes rule 2. To bound the work, the set is capped at 50 trips: dated trips first, by start date, then undated ones.

### 5.3 Sync

Sync copies the offline set from the API into the store. It runs only in the installed app (5.6), and only while it is open.

| Trigger | Scope |
|---|---|
| App start, after `GET /auth/me` succeeds | Full |
| The connection returns (5.4) | Full |
| The app returns to the foreground and the last full sync is older than 15 minutes | Full |
| "Sync now" on the Account page | Full |
| A trip page loads live | That trip, from the responses the page already has |
| A write on a trip page succeeds | That trip |

A full sync:

1. `GET /trips`. If it fails, stop. The store is left as it is.
2. Work out the offline set from the response (5.2).
3. Delete every saved bundle that is not in the set. This is how a deleted trip, a trip the user was removed from, and a trip past its grace period leave the device.
4. For each trip in the set, fetch participants and itineraries. The trip row comes from step 1. When both succeed, replace the bundle in one transaction. When either fails on the network, keep the previous bundle. On `403` or `404`, delete the bundle.
5. Record the time of the sync and whether every trip succeeded.

Rules:

- A bundle is replaced whole or not at all, so a page never shows a new trip row with old itineraries. It also means a role change takes full effect: after a downgrade to Viewer the saved copy holds only the viewer projection.
- An Access redirect at any step stops the sync and leaves the store untouched (5.4). Step 3 runs only on a real `200` from the API.
- One sync runs at a time per device, across windows.
- Cost is 1 + 2N requests for N trips, at most 4 at a time. `/trips/*` has no REST rate limit.

### 5.4 Connection states

The app is in one of three states. The state is app-wide, not per page.

| State | Entered when | Pages read from | Write controls |
|---|---|---|---|
| `live` | The last API call got an answer | The API, as today | Shown by role, as today |
| `offline` | A read failed on the network, timed out after 5 seconds or returned `5xx`, or the browser reports no connection | The offline store | Hidden |
| `signin_needed` | The API answered with an Access redirect | The offline store | Hidden |

- In `live`, nothing changes from today except that the installed app's trip page writes what it loaded through to the store.
- A browser tab has the same three states but no store to read. Outside `live` its pages say a connection is needed (5.5).
  - *Amended 2026-11-30 (device checklist)*. A tab page that already shows live data when the connection drops keeps it, read-only: nothing is written to storage, and the data is replaced only by the next live answer. A page opened while the state is not `live` says a connection is needed. The device checklist found the code and TDD 10.2 and 11.7 already working this way.
- While not `live`, pages read from the store at once, with no further waiting. The app probes `GET /auth/me` when the browser reports a connection, when the app returns to the foreground, and every 30 seconds while it is visible. A successful probe returns the app to `live`, reloads the current page's data and starts a full sync.
- A `403` or `404` for a trip is an answer, not a connection failure. The page shows it and the saved bundle is deleted.
- A write that fails on the network leaves the form open with its contents and an error. Nothing is queued.

### 5.5 What each screen shows without live data

This table is for the installed app. A browser tab has no saved copies: outside `live`, every page shows a line saying a connection is needed, and the Dashboard adds that the installed app keeps trips for offline use.

*Amended 2026-11-30 (device checklist)*. That holds for a page opened while the state is not `live`: the Dashboard says "A connection is needed to load your trips." and a trip page says "A connection is needed to open this trip." A page that already shows live data when the connection drops keeps it, read-only, with no write controls, until the next live answer (TDD 10.2, 11.7).

| Screen | Behavior in `offline` and `signin_needed` |
|---|---|
| Dashboard | Upcoming lists the saved trips in the usual order. Past lists the saved trips that ended in the last 3 days, with a line saying older trips need a connection. "+ New Trip" is hidden. Sign out still works (5.7). |
| Trip page, trip saved | Header, participant list and itinerary timeline from the saved copy, including confirmation numbers and costs when the user's role allowed them. Participants render as they do for a member who cannot manage them. Hidden: Edit Trip, Delete Trip, participant and invite controls, pending invites, "+ Add Item", item edit and delete, History buttons and the Activity section. |
| Trip page, trip not saved | "This trip isn't saved on this device. Connect to open it." and the link back to the Dashboard. |
| Account | The Offline section (5.6) works. The rest says a connection is needed. |
| Admin, Invite | A line saying a connection is needed. |

`ItineraryTimeline` already takes its edit, delete and history handlers as optional props, and the trip page already has a read-only rendering for members who cannot edit. Read-only mode reuses both. Cost display keeps following the user's role.

### 5.6 Where trips are saved, status and controls

**Where trips are saved.** Only in the installed app. The app counts as installed when it runs in its own window (`display-mode: standalone`, or `navigator.standalone` on iOS).

- **The installed app saves trips, always.** It never asks and has no switch. Its first start with a connection saves the identity, runs a full sync and requests persistent storage.
- **A browser tab saves nothing:** no trips and no identity. It does not sync and does not read the store. With a connection it behaves as it does today.
- **Chromium shares one store** between the installed app and the browser (4.4). A tab still never reads or fills it, but it wipes it on sign-out and when a different user signs in (5.7).

**The install suggestion.** In a browser tab that can install the app, the Dashboard shows a card above the trip list, in `live` only:

| Platform | Card |
|---|---|
| Chromium, install available | "Open your trips without a connection. Install Trips and it keeps your current and upcoming trips on this device." with "Install app" and "Not now" |
| iOS Safari | The same text, then "Tap Share, then Add to Home Screen." with "Got it" |
| Cannot install | No card |

The card does not block the Dashboard. Dismissing it is remembered in that browser. Install stays available on the Account page.

**The banner.** A banner sits at the top of every page whenever the app is not `live`. There is no banner in `live`.

| Where | State | Banner | Action |
|---|---|---|---|
| Installed app | `offline`, trips saved | "Offline. Showing trips saved {time}." | Retry |
| Installed app | `offline`, nothing saved | "Offline. No trips are saved on this device." | Retry |
| Installed app | `signin_needed` | "Signed out. Showing trips saved {time}." | Sign in |
| Browser tab | `offline` | "Offline. Trips are saved only in the installed app." | Retry |
| Browser tab | `signin_needed` | "Signed out." | Sign in |

Other surfaces:

- **Trip cards.** In the installed app, in `live`, a card whose bundle is saved carries a small "Available offline" mark, so a user can check before boarding.
- **Trip page.** When it shows a saved copy, "Saved {time}" appears under the date range.
- **Account page, Offline section, in a browser tab.** Install (5.1), with the line "The installed app keeps your current and upcoming trips on this device."
- **Account page, Offline section, in the installed app.** Works in every state. It holds:
  - The number of saved trips, the time of the last sync, and whether the browser granted persistent storage.
  - "Sync now", in `live` only.
  - A line saying that signing out removes the saved trips.

### 5.7 Sign-in, session expiry, sign-out and switching users

*Amended 2026-12-01 (device sessions, `specs/DEVICE_SESSION_FDD.md` 11, as built).* With device sessions switched on, the installed app holds a device of its own and stays signed in while it is used. This section changes in five ways:
- **Sign-out** also ends the device. The call that ends it is the connectivity check. Saved trips are still wiped first.
- **A tab where a different user signs in** also ends the shared device (Android, desktop).
- **The start** asks the device entrance first, then the Access entrance, and enrolls at the end when installed.
- **A session that runs out while the app is open** is renewed without a login.
- **A pending sign-out** ends the device first at the next start with a connection.

With the switch off, this section stands as written. Details: `specs/DEVICE_SESSION_TDD.md` 10.

The store has one owner: the user from the last successful `GET /auth/me`. That identity (id, name, email, role, avatar URL) is saved with the store so the app can start without a connection. Only the installed app writes them.

At start:

| `GET /auth/me` result | What happens |
|---|---|
| `200`, same user as the store's owner, or the store is empty | `live`. The installed app saves the identity and runs a full sync. A browser tab saves nothing. |
| `200`, a different user | The store is wiped before anything renders, in a browser tab too. Then as above. |
| Network failure or timeout, in the installed app with a saved identity | `offline`. The app runs as the saved user. |
| Network failure or timeout, in a browser tab, or in an installed app that has never started with a connection | `offline` (except after an explicit sign-out, below). An offline screen with Retry (*as built, 2026-11-29:* without the banner, which is shown only with a user on screen). No trips are shown. |
| Access redirect | One automatic sign-in attempt (see Session expiry). If that is not allowed or the user backs out: `signin_needed`. The installed app shows saved trips if there are any. Otherwise, and in a browser tab, a sign-in screen. |
| `401` or `404` from the API | The Access session is valid but the app no longer knows this user. The store is wiped and the app says the account has no access. |

*Amended 2026-11-30 (device checklist)*. **After an explicit sign-out, an unreachable start shows "Signed out", not the offline screen.** When a sign-out is recorded on the device (pending, or the automatic sign-in record holds `signed_out`) and nothing is saved, a start with no connection, in a tab too, shows "Signed out" ("You have signed out of Trips.") with Sign in and Retry. It stays after Retry while there is no connection, and Sign in says "Could not sign in yet. Check your connection and try again." Without a recorded sign-out the offline screen shows as in the table. This was a Gate 3 decision (`specs/PWA_SWARM_LOG.md`) that the FDD had not recorded.

**Session expiry.** The app's files load without a session, so the app always starts. It learns that the session has expired when the API answers with an Access redirect. Sign-in is then renewed as the app is opened and never while it is being read:

| Situation | What happens |
|---|---|
| The app is opened, or comes back to the foreground after at least 15 minutes, with a connection and an expired session | The session check is answered with an Access redirect. The app goes to the sign-in address once. Access shows its login and returns to the same page. If the identity provider still knows the user, this is a brief redirect. |
| The user backs out of the login, or an automatic attempt was made in the last 5 minutes | No further attempt. The banner says "Signed out" and offers "Sign in". Saved trips stay readable. |
| The session expires while the app is in use | The app never goes to the login on its own. The banner offers "Sign in". |

*Amended 2026-11-30 (device checklist)*. **Any back-out is honoured.** After an automatic attempt, a return from the Access login to the same window never signs in by itself again, however long the user stayed on the login (for example 6 minutes waiting for a one-time PIN), whether the login was an automatic attempt or a tap on "Sign in". A fresh launch, which is a new window, keeps the 5-minute rule. Android's system Back does not return to the app: Chrome skips the page that went to the login, so Back closes the installed app, and opening it again within 5 minutes shows the banner and the saved trips. The control at the top of the login returns to the app.

*Amended 2026-11-30.* The invite page (`/invite/<token>`) never goes to the sign-in address on its own. That login admits only existing users, and an invitee may not be one yet. The invite page signs in through the "Invites & Linking" application, which admits anyone, and the app's own login works once the invite is accepted (TDD 10.4).

"Sign in" checks the session once more and, if the answer is still an Access redirect, goes to `/api/auth/login?next=<this page>`. The check keeps the installed app's window from navigating into a browser error page when the connection has just dropped. Nobody is thrown onto a login page in the middle of reading an itinerary at a check-in desk. Opening the app there with a connection and an expired session does mean seeing the login first, and backing out of it shows the saved trips. How often that happens depends on the session length. For the installed app that is the subject of `specs/DEVICE_SESSION_FDD.md`.

**Sign-out.**

1. Wipe the store and the saved identity.
2. Navigate to `/cdn-cgi/access/logout`.

Without a connection, step 1 happens at once. The app shows a signed-out screen and remembers that sign-out is pending. The next launch with a connection completes step 2 before anything else. The account-link flow on the Account page also ends the Access session, and it performs the same wipe. A browser tab runs step 1 as well: on Chromium it shares the store and the session with the installed app (4.4), so signing out in the tab must not leave trips behind in the app.

**Maximum age.** If the last successful sync is more than 30 days old at start, the store is wiped.

### 5.8 App updates

- The service worker updates itself with no prompt.
- Navigations go to the network first, so a launch with a connection always runs the newest build. The service worker update only changes what the next offline launch uses. The footer hash identifies the running build in both cases.
- The store is a cache of server data. A change to its layout is handled by discarding it and syncing again at the next `live` start, never by migration code.

## 6. Design Approach

### 6.1 Components

| Component | Location | Responsibility |
|---|---|---|
| Manifest and icons | `web/vite.config.ts`, `web/public/icons/`, `web/index.html` | 5.1. |
| Service worker | `web/src/sw.ts`, built by `vite-plugin-pwa` | Precaches the build output and applies the navigation rule (6.2). Holds no trip data and no logic about users. |
| Offline store | `web/src/lib/offline/` | Reads, replaces and deletes bundles, keeps sync metadata and the owner identity, wipes (6.3). |
| Sync | `web/src/lib/offline/` | Offline set selection and the steps in 5.3. Pure enough to unit test. |
| Connection state | `web/src/lib/offline/`, a React context | The three states in 5.4, the probe, and the banner's data. |
| API client | `web/src/lib/api.ts` | Typed failures (network, Access redirect, HTTP status) and the read timeout. |
| Auth | `web/src/lib/auth.tsx` | Saved identity at start, wipe on user switch, wipe on sign-out (5.7). |
| Pages | `Dashboard.tsx`, `TripDetail.tsx`, `TripCard.tsx`, `Account.tsx`, `App.tsx` | Read fallback, read-only mode, banner, saved marks, the install card, Offline section. |

### 6.2 Service worker rules

| Request | Handling |
|---|---|
| Navigation, except under `/api/` and `/cdn-cgi/` | Network first with a 3 second timeout. Whatever the network answers is passed through unchanged and is never cached. On failure or timeout, the precached `index.html`. |
| Build output: `index.html`, `/assets/*`, icons, manifest, fonts | Precached per build, served cache first. |
| `/api/*` | Not handled. Straight to the network. Never written to Cache Storage. |
| `/cdn-cgi/*` | Not handled. |
| Other origins | Not handled. |

The worker is hand-written (`injectManifest`) because of the first row. The plugin's generated worker answers navigations from the precached `index.html` first, so a launch would run the old build until the worker itself had updated, and the plugin makes up for that by reloading the page. Network first gives the newest build at every launch with a connection and never reloads (5.8).

The worker is registered in a browser tab as well as in the installed app. On Chromium the two share one registration in any case, and the worker holds only the build's static files, never trip data.

Installing the worker needs no session: the build files are public.

### 6.3 Offline store

One IndexedDB database:

| Object store | Key | Value |
|---|---|---|
| `meta` | name | Owner identity, time and result of the last sync, layout version |
| `trips` | trip id | `{ trip, participants, itineraries, syncedAt }` |

Four small values live in `localStorage`, because they must be readable before the database opens: whether the install card was dismissed, "sign-out pending", the time of the last automatic sign-in attempt, and a copy of the store owner's user id. The copy lets a browser tab notice a different user without opening the database (5.6).

A bundle is tens of kilobytes, so 50 trips stay far below any browser quota. A wipe clears both object stores in one transaction. It does not delete the database, because that is blocked while another window has it open.

### 6.4 Dependencies

| Package | Why |
|---|---|
| `vite-plugin-pwa` 2.x (dev) | Builds the service worker and manifest and generates the precache list. Its peer range includes Vite 8 (checked on npm, 2026-11-28). It brings `workbox-build` and `workbox-window` 7.4. |
| `idb` 8.x | Promise wrapper for IndexedDB, about 1 kB. |
| `@fontsource-variable/inter` | Serves Inter from the app's own origin so it is precached. Replaces the Google Fonts link. |

### 6.5 Build, hosting and testing

- `index.html`: add the manifest link, `theme-color` and `apple-touch-icon`. Remove the Google Fonts links and the unused Google Identity Services script.
- `web/public/_headers` (Cloudflare Pages): `Cache-Control: no-cache` for `/sw.js`.
- `.github/workflows/deploy-web.yml` is unchanged. The build still emits `web/dist`.
- The service worker is off under `vite dev` by default. The dev login exists only when `import.meta.env.DEV` is true, so a production build cannot sign in against a local API. The worker is exercised locally with a development-flavored build served by `vite preview` (TDD 4.7).
- `web/` gets a test runner for the first time. Offline set selection, sync and the store are plain modules and get unit tests (Vitest with `fake-indexeddb`). Install, service worker and Access behavior are checked by hand on devices (10).

## 7. Security and Privacy

- **Installing is the consent.** Trips and identity are stored only by the installed app. A browser tab stores neither, so a shared or borrowed browser keeps nothing. The installed app saves trips for whoever signs in to it, without asking. The app's own install card and control say so, but a user who installs from the browser's menu or the iOS share sheet sees no such line.
- **Data at rest.** Saved copies are plain IndexedDB records in the browser profile, protected only by the operating system account and device encryption. For Editors and Owners they include confirmation numbers, ticket numbers, addresses and license plates. They are not encrypted by the app, because any key would sit beside the data.
- **No widening.** The store holds only what the API returned to this user, and bundles are replaced whole. Offline rendering applies the same role rules as live rendering.
- **Never stored.** Invite rows and tokens, account-link tokens, audit events, the user directory, admin data, OAuth grants and clients. Nothing from `/api/` is written to Cache Storage.
- **One user per store.** A different user triggers a wipe before anything renders, whether they sign in in the installed app or in a browser tab that shares its store. Sign-out wipes, with or without a connection. An API answer that rejects the identity wipes.
- **Offline viewing is not gated by the session.** Its validity cannot be checked offline. Whoever holds the unlocked device can read the saved trips until sign-out, as with any travel app that stays signed in.
- **Revocation is delayed, and bounded.** Removal from a trip or a downgrade to Viewer takes effect on a device at its next successful sync. Until then the old copy stays readable there. The 30-day maximum age is the upper bound for a device that never syncs again.
- **Retention.** Trips leave the store 3 days after they end. Sign-out removes everything on demand.
- **Session length.** This feature does not change the Access session. Every browser keeps the standard duration. Keeping the installed app signed in for longer is a separate feature, `specs/DEVICE_SESSION_FDD.md`. Here as there, the API checks its own user table and the trip role on every request, so removing a user or a membership takes effect at once, and sign-out ends the session and wipes the device.
- **Service worker.** It serves only static build output, which is public. It never stores a navigation response and never touches `/api/*` or `/cdn-cgi/*`.
- **Rendering.** Saved values are untrusted user content, rendered as text exactly as live values are.
- **No configuration in source.** The manifest and the service worker use relative URLs. No hostname, team domain or key is written into the web build.

## 8. Configuration and Operator Changes

- No new Worker vars, secrets, bindings or migrations. No API deploy.
- **Prerequisite: the hosting change.** The "Trips" Access application covers `<host>/api/*` only, and `/api/auth/login` exists (`specs/DEVICE_SESSION_FDD.md` 5.1, `specs/DEVICE_SESSION_TDD.md` 4). This feature adds no Access change of its own.
- **Access session durations** are not changed by this feature. `specs/DEVICE_SESSION_FDD.md` keeps the installed app signed in by other means.

## 9. Delivery Plan

The hosting change comes first and is not part of this plan (8).

1. **Verify.** Settle the items in section 11 on real devices before the design is locked.
2. **Installable shell.** Manifest, icons, service worker with precache and the navigation rule, `_headers`, self-hosted font. The app opens offline and says it is offline. This can ship alone.
3. **Store and sync.** Typed API failures, the store, sync and saved identity in the installed app, wipe on sign-out and on user switch. Trips are saved in the installed app, but nothing reads them yet.
4. **Offline reading.** Connection states, read fallback on the Dashboard and trip page, read-only mode, banner, saved marks. Steps 3 and 4 are released together, so the installed app never saves trips it cannot show.
5. **Install and docs.** The install card on the Dashboard, install and status in the Account page's Offline section. README section on install, offline behavior and the operator notes in section 8.

## 10. Acceptance Criteria

A marks a criterion that can be covered by an automated test, M one that is checked by hand on a device.

1. (M) Chrome on Android and on desktop offers to install the app. iOS Add to Home Screen produces a standalone app. The name and icon are correct on each.
2. (M) In the installed app, after one start with a connection, a cold start in airplane mode opens the Dashboard and lists the Upcoming trips. No Access login and no browser error page appears.
3. (M) In airplane mode, a trip in the offline set that was never opened on the device shows its header, participants and full itinerary.
4. (A) A trip that ended more than 3 days ago is not in the store. A trip that ended yesterday is.
5. (M) While the app shows saved copies, no write control is visible on the Dashboard or the trip page, and the Activity section, History buttons and invite controls are absent.
6. (A) For a Viewer, the saved itineraries contain no confirmation number and no ticket number.
7. (A) The store never contains invite rows or tokens, audit events or the user directory. Cache Storage contains no response from `/api/`.
8. (A) After a full sync, a trip the user was removed from is gone from the store. After a downgrade to Viewer, the saved bundle has no confirmation numbers.
9. (A) A failed fetch for one trip leaves that trip's previous bundle intact and does not affect the other trips.
10. (M) Sign-out with a connection deletes the store, and an offline launch afterwards shows no trips. Sign-out without a connection deletes the store at once, and the Access session is ended on the next launch with a connection.
11. (A) When `GET /auth/me` returns a user other than the store's owner, the store is wiped before any saved trip is rendered.
12. (M) With the app open and the Access session expired, saved trips stay readable and the banner offers Sign in. Sign in shows the Access login and returns to the same page. No redirect loop occurs.
13. (M) On a connection that accepts requests but never answers, a cold start shows saved trips within 10 seconds.
14. (M) After a new deploy, the next launch with a connection runs the new build, shown by the footer hash. Once that launch has finished loading, an offline launch runs it too.
15. (M) Regression, with a connection: editing a trip and an itinerary item works as before. Sign-in reaches `/api/auth/login`, sign-out reaches `/cdn-cgi/access/logout` and the account-link flow reaches `/api/auth/link/{token}`. None is answered with the app shell.
16. (A) A store whose last successful sync is more than 30 days old is wiped at start.
17. (A) A browser tab never writes a trip or an identity to the store, never reads one from it and never syncs, whether or not the app is installed from that browser.
18. (M) A cold start of a browser tab in airplane mode shows the offline screen with Retry. It shows no saved trips and no browser error page.
    - *Amended 2026-11-30 (device checklist)*. After an explicit sign-out the same start shows "Signed out" with Sign in and Retry instead of "You're offline" (5.7).
19. (M) On Chromium with the app installed, signing out in a browser tab empties the store, and so does signing in there as a different user.
20. (M) In a browser tab that can install the app, the Dashboard shows the install card until it is dismissed. In the installed app it does not appear.
21. (M) The installed app shows no question and no switch. Its first start with a connection saves the offline set with no action by the user.
22. (M) Opening the installed app with a connection and an expired session leads to the Access login without a tap. After sign-in the app opens on the page it was on.
23. (A) An automatic sign-in attempt is made only at start or on return to the foreground after 15 minutes, never from a probe or a page load, and at most once in 5 minutes.
24. (M) Backing out of the Access login returns to the app with the "Signed out" banner and the saved trips. The app does not go back to the login by itself.
    - *Amended 2026-11-30 (device checklist)*. This holds however long the user stayed on the login, not only for a back-out within 5 minutes. A fresh launch more than 5 minutes later makes one automatic attempt. Android's system Back closes the installed app and does not count as a return to it (5.7).

## 11. To Verify Before Build

Each of these depends on browser or Cloudflare behavior that the repository cannot settle.

1. **Access login inside an installed iOS app.** Whether the Safari session carries into the app at install or the user signs in again. If they sign in, the login round trip returns to the standalone window. Either way, the session survives closing and reopening the app.
2. **Sign-in from the installed app.** A navigation to `/api/auth/login?next=` from a page the service worker controls reaches Access, and the return lands on `next` inside the app window.
3. **Pages headers.** Cloudflare Pages applies `_headers` to `/sw.js` and serves it with revalidation.
4. **Persistent storage.** Whether `navigator.storage.persist()` is granted for the installed app on iOS and Android.
5. **Pages and `index.html`.** Cloudflare Pages redirects `/index.html` to `/`. The service worker precaches `index.html` by that name, so confirm that the saved shell is usable for the offline fallback after the redirect.

## 12. Decisions

Settled on 2026-11-28.

| Question | Decision | Where |
|---|---|---|
| Where are trips kept? | Only in the installed app: always, with no prompt and no switch. A browser tab keeps nothing, and suggests installing the app where that is possible. | 5.6 |
| Grace period, maximum age, trip cap | 3 days, 30 days, 50 trips. | 5.2, 5.7 |
| What does an admin's device keep? | Every trip that has not ended, like the admin's Upcoming tab. | 5.2 |
| Install icon | The existing logo on a square canvas. | 5.1 |
| Sign-out in the installed app | The full navigation to the Access logout stays, although the window ends on a Cloudflare page. | 5.7 |
| Hosting | The app's files are public and Cloudflare Access covers the API only. Done before this build. | 4.2, `specs/DEVICE_SESSION_FDD.md` 5.1 |
| When is sign-in renewed? | As the app is opened, automatically. Never while it is being read. | 5.7 |
| A shorter session for Admin and account linking | Not adopted. It needs a further Access application and an API change, and Access renews an expired application session without a login whenever the global session is still valid. | TDD 15 |
| Session length for the installed app | A feature of its own: a device token exchanged for sessions of standard length, expiring after 30 days without activity. Browser tabs keep the Access session. | `specs/DEVICE_SESSION_FDD.md` |

## 13. References

- Issue #38, "PWA".
- `specs/PWA_TDD.md`, the technical design for this document.
- `specs/FRONTEND_PRD.md` (views and design guidelines), `specs/PRD.md` section 4 (authentication).
- `README.md`, "Authentication & Access Control" and "Deployment" (Access applications, Pages and Worker routing).
- `web/src/lib/api.ts` (`request()`), `web/src/lib/auth.tsx` (`AuthProvider`, `logout`), `web/src/pages/Dashboard.tsx` (`isPastTrip`), `web/src/pages/TripDetail.tsx` (`load`, role derivation), `web/src/pages/Account.tsx` (account-link flow).
- `api/src/routes/trips.ts`, `api/src/services/itineraries.ts` (viewer projection), `api/src/index.ts` (routing, no REST rate limit on `/trips/*`).
- MDN: Web app manifests, Service Worker API, StorageManager `persist()`.
- WebKit: storage eviction policy for script-writable storage.
- `vite-plugin-pwa` documentation, `injectManifest` strategy.
