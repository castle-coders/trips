# Technical Design Document: Offline PWA

Companion to `specs/PWA_FDD.md`. The FDD states what the app does. This document states how it will be built. Tracks issue #38.

Code facts below were checked against the repository on 2026-11-28 (`main` at `d366376`). Facts marked **(spike)** were checked the same day by building a scratch copy of `web/` with the dependencies in section 2 (Node 25.2.1, npm 11.6.2) and loading the build in Chrome. Nothing from the spike is in the repository.

This document assumes the hosting change of `specs/DEVICE_SESSION_TDD.md` section 4 is already deployed: the app's files are public, `GET /api/auth/login` exists, `web/src/lib/signIn.ts` exports `signIn()`, and the dev proxy keeps the `/api` prefix. The spike was run before that change was decided.

## 1. Summary

`vite-plugin-pwa` in `injectManifest` mode builds the web app manifest and a hand-written service worker, `web/src/sw.ts`. The worker precaches the build output, answers navigations from the network first with a 3 second timeout, falls back to the precached `index.html`, and never handles `/api/*` or `/cdn-cgi/*`.

Trip data lives in one IndexedDB database that only the installed app writes. Whether the app is installed is worked out once at start (`INSTALLED`, 6.1). Pages and providers reach the database only through one facade, `offline` (8.4). In a browser tab that facade does nothing except wipe.

`request()` in `web/src/lib/api.ts` throws a typed `ApiError` and reports each outcome to a small connection store with the three states from FDD 5.4. The start logic in `AuthProvider` moves into a plain function, `startSession()`, which decides between live, offline with the saved identity, and sign-in needed, and performs every wipe. The Dashboard and the trip page keep their own state: each load effect gains a second branch that reads from `offline` when the app is not live.

The plain modules (`offlineSet`, `store`, `sync`, `connection`, `session`, the `api` classification) are unit tested with Vitest in Node on `fake-indexeddb`. Install, the worker and Access behavior are checked by hand on devices.

Two points amend the FDD. The FDD is updated to match.

1. A wipe clears both object stores in one transaction. It does not delete the database (7.4).
2. A `localStorage` value mirrors the store owner's user id, so a browser tab can notice a user switch without opening the store (6.2).

## 2. Dependencies

Added to `web/package.json`:

| Package | Range | Kind | Why |
|---|---|---|---|
| `vite-plugin-pwa` | `^2.0.0` | dev | Builds the manifest and the worker, generates the precache list. Peer range includes Vite 8. |
| `workbox-precaching` | `^7.4.1` | dev | `precache`, `matchPrecache`, `getCacheKeyForURL`. Bundled into `sw.js`. |
| `workbox-core` | `^7.4.1` | dev | `clientsClaim`. Bundled into `sw.js`. |
| `idb` | `^8.0.4` | runtime | Promise wrapper for IndexedDB. |
| `@fontsource-variable/inter` | `^5.3.0` | runtime | Inter served from the app's origin, so it is precached. |
| `vitest` | `^4.1.12` | dev | Test runner. Same major as `api/`. Vitest 5 declares an engine range that excludes Node 25, which is in use locally. |
| `fake-indexeddb` | `^6.2.8` | dev | IndexedDB for tests in Node. |

Not added:

- `workbox-window` and the plugin's `virtual:pwa-register`. The helper reloads the page when a new worker takes over (`window.location.reload()` on `activated` or `controlling`, read in the 2.0.0 package). This design never reloads, so registration is five lines of our own (4.5).
- A DOM test environment (`jsdom`, `happy-dom`) and `@testing-library/react`. No test renders a component (13).
- `sharp`. The icon script runs once with a temporary install (4.1).

New scripts: `"test": "vitest run"` and `"build:offline-dev": "NODE_ENV=development vite build"` (4.7).

### 2.1 What the spike confirmed

- `tsc -b && vite build` passes with the three TypeScript projects in 4.3. Plugin 2.0.0 on Vite 8.0.1 emits `dist/sw.js` (14 kB) and `dist/manifest.webmanifest`, and injects the manifest link into `dist/index.html`. The spike set `useCredentials`, which adds `crossorigin="use-credentials"` to that link. The config in 4.2 no longer sets it. The plugin's worker build prints a deprecation warning about `inlineDynamicImports`. It is harmless.
- With the config in 4.2 the precache list has 16 entries: `index.html`, one JS and one CSS file, seven Inter `woff2` files (218 kB together), `favicon.png`, the four icons and the manifest.
- In Chrome the worker in 4.4 activates and controls the page on the first load. With the server stopped, a navigation to `/trips/abc` renders the app shell. Fetches to `/api/auth/me` and `/cdn-cgi/access/logout` are rejected, so the worker did not answer them. Cache Storage holds the precache and nothing else.
- `NODE_ENV=development vite build` produces a build in which `import.meta.env.DEV` is true, and `vite preview` serves it with the `/api` proxy and the SPA fallback (4.7).
- Vitest 4.1.12 with `fake-indexeddb` 6.2.8 and `idb` 8.0.4 runs in the Node environment. An owner-guarded write and a clear-both-stores wipe, each in one transaction, behave as section 7 describes.
- `navigator.locks` exists in Node 25, so tests inject the lock instead of relying on its absence (8.2).

The spike did not cover Cloudflare Access, iOS, Android, install prompts or the icon script. Those stay on the list in FDD 11.

## 3. Module Layout

```
web/
  index.html                 - Google Fonts links, - Google Identity script;
                             + theme-color, + apple-touch-icon
  package.json               dependencies and scripts from section 2
  vite.config.ts             + VitePWA, + __SW_ENABLED__
  vitest.config.ts           node environment, test/setup.ts              (new)
  tsconfig.json              + reference to tsconfig.sw.json
  tsconfig.app.json          + exclude src/sw.ts
  tsconfig.sw.json           WebWorker lib, includes src/sw.ts            (new)
  tsconfig.node.json         + vitest.config.ts
  eslint.config.js           + import restriction for pages and components (8.4)
  public/
    _headers                 no-cache for /sw.js                          (new)
    icons/                   icon-192.png, icon-512.png,
                             icon-maskable-512.png, apple-touch-icon.png  (new)
  scripts/
    make-icons.mjs           one-off icon generator                       (new)
  src/
    sw.ts                    service worker                               (new)
    main.tsx                 font import, initInstallCapture(), registerServiceWorker()
    index.css                --font-sans starts with "Inter Variable"
    vite-env.d.ts            + __SW_ENABLED__
    App.tsx                  OfflineProvider, OfflineBanner, route gates
    lib/
      api.ts                 ApiError, read timeout, outcome reporting
      auth.tsx               startSession/endSession wiring, status, single-flight refresh
      offline/                                                            (new)
        env.ts               INSTALLED
        flags.ts             the four localStorage values
        store.ts             IndexedDB: owner, bundles, sync record, wipe
        offlineSet.ts        which trips are kept
        sync.ts              fullSync, saveLoadedTrip
        index.ts             createOffline(installed), the offline facade
        connection.ts        the three states, reportOutcome, useConnection
        session.ts           startSession, endSession, claimAutoSignIn
        install.ts           beforeinstallprompt capture, platform, useInstallOption
        registerSw.ts        registerServiceWorker
        OfflineProvider.tsx  sync triggers, probe, status, useOffline
    components/
      OfflineBanner.tsx                                                   (new)
      ConnectionScreens.tsx  OfflineScreen, SignInScreen, SignedOutScreen,
                             NoAccessScreen, NeedsConnection              (new)
      InstallCard.tsx                                                     (new)
      OfflineSection.tsx     Account page section                         (new)
      TripCard.tsx           + "Available offline" mark
    pages/
      Dashboard.tsx          read fallback, Links, install card, saved marks
      TripDetail.tsx         read fallback, read-only mode, write-through
      Account.tsx            Offline section, offline rendering, wipe in link flow
      AcceptInvite.tsx       NeedsConnection when not live; its own sign-in (10.4)
  test/                                                                   (new)
    setup.ts, tsconfig.json, helpers.ts
    api.test.ts, offlineSet.test.ts, store.test.ts, sync.test.ts,
    facade.test.ts, connection.test.ts, session.test.ts
```

Nothing under `api/` changes.

## 4. Build and Service Worker

### 4.1 Icons

The source is `web/public/favicon.png` (366 by 276 px, 117 kB, transparent). Four files are committed under `web/public/icons/`:

| File | Canvas | Background | Logo width |
|---|---|---|---|
| `icon-192.png` | 192 | transparent | 154 px |
| `icon-512.png` | 512 | transparent | 410 px |
| `icon-maskable-512.png` | 512 | `#fafafa` | 320 px |
| `apple-touch-icon.png` | 180 | `#fafafa` | 144 px |

The logo is centered and keeps its aspect ratio. In the maskable icon 320 px puts the logo's whole bounding box inside the safe circle (diameter 80 percent of the canvas, 410 px: the box diagonal is 401 px). 410 px is a 1.12 times upscale of the source. If a larger original of the logo exists, use it.

`web/scripts/make-icons.mjs` produces them with `sharp`: resize the source to the logo width, composite it with `gravity: "center"` on a created canvas of the given size and background, write PNG. It is run once:

```bash
cd web
npm install --no-save sharp
node scripts/make-icons.mjs
```

`--no-save` keeps `sharp` out of `package.json` and the lockfile. The script was not run in the spike.

### 4.2 Vite config

`web/vite.config.ts` becomes a function of `command` and gains the plugin **(spike)**:

```ts
export default defineConfig(({ command }) => ({
  plugins: [
    react(),
    tailwindcss(),
    VitePWA({
      strategies: 'injectManifest',
      srcDir: 'src',
      filename: 'sw.ts',
      injectRegister: false,
      includeAssets: ['favicon.png', 'icons/apple-touch-icon.png'],
      manifest: {
        name: 'Trips',
        short_name: 'Trips',
        id: '/',
        start_url: '/',
        scope: '/',
        display: 'standalone',
        background_color: '#fafafa',
        theme_color: '#fafafa',
        icons: [
          { src: '/icons/icon-192.png', sizes: '192x192', type: 'image/png' },
          { src: '/icons/icon-512.png', sizes: '512x512', type: 'image/png' },
          { src: '/icons/icon-maskable-512.png', sizes: '512x512', type: 'image/png', purpose: 'maskable' },
        ],
      },
      injectManifest: {
        globPatterns: ['**/*.{js,css,html,woff2}'],
      },
    }),
  ],
  define: {
    __APP_VERSION__: JSON.stringify(getGitShortHash()),
    __SW_ENABLED__: JSON.stringify(command === 'build'),
  },
  server: { /* unchanged */ },
}))
```

- The manifest link is injected by the plugin, not written in `index.html`. It needs no `crossorigin` attribute, because the manifest is public.
- `globPatterns` leaves out `png` and `webmanifest` on purpose. The plugin adds the manifest and its icons to the precache itself, and listing them again produces duplicate entries **(spike)**. `includeAssets` adds the two public files the manifest does not name. `favicon.png` is the logo in the Dashboard and trip page headers, so it must be available offline.
- `favicon.svg` and `icons.svg` are not precached. Nothing references them.
- `devOptions` is left off. There is no worker under `vite dev` (4.7).
- No hostname, team domain or key appears in the config. Every URL is relative.

### 4.3 TypeScript projects

`src/sw.ts` needs the `WebWorker` library and the app needs `DOM`. They get separate projects **(spike)**:

- `tsconfig.sw.json`: the compiler options of `tsconfig.app.json` with `"lib": ["ES2023", "WebWorker"]`, `"types": []`, no `jsx`, and `"include": ["src/sw.ts"]`.
- `tsconfig.app.json`: add `"exclude": ["src/sw.ts"]`.
- `tsconfig.json`: add `{ "path": "./tsconfig.sw.json" }` to `references`, so `tsc -b` in `npm run build` checks the worker.
- `tsconfig.node.json`: add `vitest.config.ts` to `include`.
- `test/tsconfig.json`: includes `../src` (without `sw.ts`) and `.`, with `"types": ["vite/client", "node"]`. Checked with `npx tsc --noEmit -p test/tsconfig.json`, as `api/` does.

`erasableSyntaxOnly` is on, so classes declare their fields explicitly. Constructor parameter properties do not compile (this matters for `ApiError`, section 5).

### 4.4 Service worker

`web/src/sw.ts`, complete **(spike)**:

```ts
/// <reference lib="webworker" />
import { cleanupOutdatedCaches, getCacheKeyForURL, matchPrecache, precache } from "workbox-precaching";
import { clientsClaim } from "workbox-core";

declare const self: ServiceWorkerGlobalScope;

const NAV_TIMEOUT_MS = 3000;
const SHELL_URL = "/index.html";

self.skipWaiting();
clientsClaim();
cleanupOutdatedCaches();
precache(self.__WB_MANIFEST);

self.addEventListener("fetch", (event) => {
  const request = event.request;
  if (request.method !== "GET") return;
  const url = new URL(request.url);
  if (url.origin !== self.location.origin) return;
  if (url.pathname.startsWith("/api/") || url.pathname.startsWith("/cdn-cgi/")) return;
  if (request.mode === "navigate") {
    event.respondWith(handleNavigation(request));
    return;
  }
  if (getCacheKeyForURL(url.href)) event.respondWith(handleAsset(request));
});

async function handleNavigation(request: Request): Promise<Response> {
  try {
    return await Promise.race([fetch(request), rejectAfter(NAV_TIMEOUT_MS)]);
  } catch {
    return (await matchPrecache(SHELL_URL)) ?? Response.error();
  }
}

async function handleAsset(request: Request): Promise<Response> {
  return (await matchPrecache(request.url)) ?? fetch(request);
}

function rejectAfter(ms: number): Promise<never> {
  return new Promise((_, reject) => setTimeout(() => reject(new Error("timeout")), ms));
}
```

Why it is written this way:

- **`precache`, not `precacheAndRoute`.** The route that `precacheAndRoute` registers treats `/` as `index.html` and would answer the start URL from the cache first. A launch would then run the old build until the worker had updated, which FDD 5.8 rules out. With `precache` there is one fetch listener, ours, and it alone decides.
- **`getCacheKeyForURL` is synchronous.** `respondWith` must be called before the listener returns, so the listener needs a synchronous answer to "is this a precached file".
- **The navigation request is passed to `fetch` unchanged**, and the response is returned as it arrived and is never put in a cache. Navigation requests carry redirect mode `manual`, so a redirect comes back as an opaque redirect and the browser follows it.
- **A timed-out navigation is not aborted.** The shell is served and the network response is dropped when it arrives.
- **`skipWaiting` and `clientsClaim`.** A new worker takes over by itself and no page is reloaded (FDD 5.8). `web/src` has no dynamic `import()`, so an open page never asks for a file the new worker has dropped. If code splitting is introduced, this needs a second look.
- **Install needs no session.** The build files are public, so `precache` succeeds in a signed-out browser too.

### 4.5 Registration

`web/src/lib/offline/registerSw.ts`, called at the end of `main.tsx` **(spike)**:

```ts
export function registerServiceWorker(): void {
  if (!__SW_ENABLED__ || !("serviceWorker" in navigator)) return;
  window.addEventListener("load", () => {
    navigator.serviceWorker.register("/sw.js", { scope: "/" }).catch(() => {});
  });
}
```

*Amended 2026-11-29 (after Checkpoint B).* The registration passes `updateViaCache: "none"`. On the deployed site `/sw.js` is served with `Cache-Control: max-age=14400`, not the `no-cache` of `_headers`: the zone's Browser Cache TTL replaces it. Browsers already skip the HTTP cache for the worker script by default, and the edge revalidates it on every request, so updates do arrive. The option makes that explicit, so the code does not depend on the header. Operator option: set Browser Cache TTL to "Respect Existing Headers" or add a Cache Rule for `/sw.js`.

It runs in a browser tab and in the installed app alike (FDD 6.2). `__SW_ENABLED__` is false under `vite dev`, where no `/sw.js` exists.

### 4.6 `index.html`, font and headers

- `index.html`: remove the three Google Fonts lines. (The unused `accounts.google.com/gsi/client` script was removed with the hosting change, 2026-11-28, so the public page loads no third-party script.) Add `<meta name="theme-color" content="#fafafa" />` and `<link rel="apple-touch-icon" href="/icons/apple-touch-icon.png" />`.
- `main.tsx`: `import "@fontsource-variable/inter";` before `./index.css`.
- `index.css`: `--font-sans: "Inter Variable", system-ui, -apple-system, sans-serif;`. The package's family name is `Inter Variable`. With the old name the font is bundled but never used **(spike)**.
- `web/public/_headers`:

```
/*
  X-Frame-Options: DENY
  Content-Security-Policy: frame-ancestors 'none'

/sw.js
  Cache-Control: no-cache
```

  *Amended 2026-11-28 (PWA swarm, Gate 1).* The `/*` rule was added: the app's files are public, so without it any site could frame the app. It applies to Pages' static responses only. The Access login is a top-level navigation and is not affected. No wider policy (`script-src`) is set here.

- `.github/workflows/deploy-web.yml` is unchanged.

### 4.7 Running it locally

| Goal | How |
|---|---|
| Store, sync and offline reading, no worker | `npm run dev`, then `localStorage.setItem("dev_force_installed", "1")` and reload (6.1). Stop the API to go offline: the proxy answers with a `5xx` (`502` under `vite preview`), which a read treats as unreachable. |
| The real worker | `npm run build:offline-dev && npm run preview` (port 4173). The build has `import.meta.env.DEV` true, so the dev login works against the local API **(spike)**. Stop the preview server to see the shell fallback. |
| A clean slate | DevTools, Application: unregister the worker, clear storage. |

An Access redirect cannot be produced locally. Its classification is unit tested (13) and its behavior is checked against production (FDD 11).

## 5. API Client

*Amended 2026-12-01 (device sessions, as built).* `request()` gains `mount`, `noExchange`, `fallback` and `stepUp` options. Their table is in `specs/DEVICE_SESSION_TDD.md` 10.2. The rows below still apply on both entrances, with two exceptions:
- **A step-up call:** an Access redirect on it reports no outcome. It is a deliberate exception to "a redirect on a write reports `signin`".
- **A gate `401` on the device entrance:** it reports nothing. The exchange and the repeat report instead.

`web/src/lib/api.ts`. The hosting change introduces `ApiError` with the kinds it needs, `access_redirect` and `http`. This section is the class in full:

```ts
export type ApiFailure = "network" | "timeout" | "access_redirect" | "http";

export class ApiError extends Error {
  readonly kind: ApiFailure;
  readonly status: number | undefined;
  constructor(kind: ApiFailure, message: string, status?: number) {
    super(message);
    this.name = "ApiError";
    this.kind = kind;
    this.status = status;
  }
}

export const READ_TIMEOUT_MS = 5000;

/** Network failure, read timeout, or a 5xx answer. */
export function isUnreachable(e: unknown): boolean;
export function isAccessRedirect(e: unknown): boolean;
/** Either of the above: request() has already moved the connection state. */
export function isConnectionChange(e: unknown): boolean;
```

`request()` keeps its signature. A read is a request with no `method` or `GET`. Reads get a 5 second timeout from an `AbortController` and `setTimeout`, cleared in `finally`. Writes have no timeout, as today.

| Result of `fetch` | Thrown | Message | Reported to 9 |
|---|---|---|---|
| Rejects | `network` | "No connection" | Read: `unreachable`. Write: nothing. |
| Read passes 5 seconds | `timeout` | "No connection" | `unreachable` |
| `opaqueredirect` or status `0` | `access_redirect` | "Unauthorized", as today | `signin` |
| `401` | `http`, 401 | "Unauthorized", as today | `answer` |
| `5xx` | `http`, status | `body.error` or "Request failed: N", as today | Read: `unreachable`. Write: nothing. |
| Other non-2xx | `http`, status | as today | `answer` |
| `2xx`, `204` | none | | `answer` |

Messages for the existing cases are unchanged, so every page that prints `err.message` behaves as before. `ApiError` extends `Error`, so existing `catch` blocks still work.

A failed write never moves the app to `offline`. The form shows the error (FDD 5.4), and the next read or probe decides the state. An Access redirect on a write does move the app to `signin_needed`, because it is a definite answer about the session.

*Amended 2026-11-29 (PWA swarm, Phase 2).* Two changes after the Gate 1 review, decided by the orchestrator on the reviewer's findings while the user's answer was open. Both are small to undo.

- **The 5 seconds are a stall limit, not a deadline for the whole response.** The timer runs until the response headers arrive and then starts again for the body. A read that is making progress gets up to 5 seconds for each part. A read that stalls in either part still throws `timeout`. Before, a read on a slow connection that needed 6 seconds in all failed with "No connection" and no retry.
- **An old failure does not override a newer answer.** `request()` takes a ticket from `beginRequest()` (section 9) when it starts and passes it with `unreachable`. The connection store ignores an `unreachable` whose request started before the latest `answer` was reported. Before, three answers followed by one slow request's timeout left the app `offline` on a working connection.

*Amended 2026-11-28 (PWA swarm, Phase 1).* Three cases the table did not have, as built:

- The read timeout covers the body too. A read whose `2xx` body stalls past 5 seconds throws `timeout`.
- A `2xx` body that fails to read: a `SyntaxError` (the server answered, not with JSON) is rethrown as before and reports `answer`. Any other failure (the stream dropped) is treated as the "Rejects" row.
- A caller's own `init.signal` is honoured. When the caller aborts, the original rejection is rethrown and nothing is reported. No call site passes one today.

`isConnectionChange(e)` is true for a write's network failure or `5xx`, which report nothing. Pages decide on `useConnection()`, not on that helper, for write errors.

`api.ts` imports `reportOutcome` from `offline/connection.ts`. `connection.ts` imports nothing from `api.ts`, so there is no cycle.

## 6. Environment and Flags

### 6.1 `INSTALLED`

`web/src/lib/offline/env.ts`:

```ts
/** True when the app runs in its own window. Worked out once per page load. */
export const INSTALLED: boolean = detectInstalled();
```

`detectInstalled()` returns true when `matchMedia("(display-mode: standalone)").matches`, or `navigator.standalone === true` (iOS). It does not test for `fullscreen` or for "not `browser`": a tab in browser fullscreen would then count as installed and start storing trips.

Under `import.meta.env.DEV` only, `localStorage.dev_force_installed === "1"` also returns true. The branch is removed from production builds.

*Amended 2026-11-29 (PWA swarm, Gate 4).* `INSTALLED` stays a constant, so a page that changes display mode without a reload would keep the wrong value. Desktop Chrome and Edge do exactly that at install: they move the tab into the new app window. `initInstallCapture()` therefore listens for a change of `(display-mode: standalone)` and reloads the page once when the new value differs from `INSTALLED` (`shouldReloadForDisplayMode` in `install.ts`). It happens only on a change event, never at load, so it cannot loop and the dev override is unaffected. It does not happen while the window is in fullscreen: an installed app's window in fullscreen reports `display-mode: fullscreen`, the same fact that keeps `detectInstalled()` from testing for it, and reloading there would run the app as a tab. This is the one place the app reloads itself.

Only `index.ts`, `OfflineProvider.tsx`, `auth.tsx` and `install.ts` read `INSTALLED`. Plain modules take `installed` as a parameter, so tests choose it.

### 6.2 Flags

*Amended 2026-12-01 (device sessions, as built).* Five more `localStorage` keys belong to device sessions, with accessors in the same file: `device_enrolled`, `device_user`, `device_enroll_after`, `device_end_pending` and `device_exchanged_at` (`specs/DEVICE_SESSION_TDD.md` 10.1, 10.4a).

`web/src/lib/offline/flags.ts` wraps five `localStorage` keys (four in the table below, and `offline_wipe_pending` from 7.5) and one `sessionStorage` key, `offline_login_attempt`. `offline_signout_pending` holds `"1"` or the time of the last trip to the logout (10.1), and `offline_auto_signin_at` holds a time or `signed_out`. Every access is in `try`/`catch`: with storage blocked, reads return the default and writes do nothing.

| Key | Value | Written | Read |
|---|---|---|---|
| `offline_owner_id` | The store owner's user id | `store.setOwner`. Removed by `store.wipe`. | A browser tab, at start and at sign-out (10) |
| `offline_install_card_dismissed` | `"1"` | `InstallCard` | `InstallCard` |
| `offline_signout_pending` | `"1"` | `endSession` | `startSession` |
| `offline_auto_signin_at` | ISO time of the last automatic sign-in attempt | `claimAutoSignIn`. Removed by `clearAutoSignIn`. | `claimAutoSignIn` (10.4) |
| `offline_login_attempt` (`sessionStorage`, per window) | `"1"` | Set immediately before every navigation to a login (10.4). Cleared by a `live` start. | The sign-in decision (10.2, 10.4) |

The shell release kept this guard under the key `auto_signin_at` (milliseconds). `clearAutoSignIn` also removes that old key, so it does not stay behind in `localStorage`.

`offline_owner_id` exists so that a tab never opens IndexedDB unless there is something to wipe. On Chromium the tab and the installed app share `localStorage`, so the tab compares this value with the signed-in user. On iOS the tab never sees the key. The store is the authority: the installed app reads the owner from the store and rewrites the mirror at every start.

## 7. Offline Store

`web/src/lib/offline/store.ts`. One database, `trips-offline`, version 1, opened through `idb`.

### 7.1 Schema and types

| Object store | Key | Value |
|---|---|---|
| `meta` | `"owner"` | `OwnerRecord` |
| `meta` | `"sync"` | `SyncRecord` |
| `trips` | `id` (key path) | `TripBundle` |

```ts
export interface Identity { id: string; name: string; email: string; role: string; avatarUrl: string | null }
export interface OwnerRecord { identity: Identity; savedAt: string }
/** `at`: the last full sync whose GET /trips returned 200. `complete`: every trip in it succeeded. */
export interface SyncRecord { at: string; complete: boolean }
export interface TripBundle {
  id: string;
  trip: Trip;
  participants: Participant[];
  itineraries: Itinerary[];
  syncedAt: string;
}
export interface StoreStatus { owner: OwnerRecord | null; sync: SyncRecord | null; tripCount: number }
```

`Identity` is cut from `MeResponse` by `identityOf(me)`. The `emails` list is not kept.

The `upgrade` callback deletes every existing object store and creates the two above. A change of layout is a bump of `DB_VERSION`: the old contents are dropped and the next sync refills them (FDD 5.8). There is no migration code.

The open connection is memoized. `blocking` and `terminated` close it and clear the memo, so another window can upgrade.

### 7.2 Functions

```ts
export function getOwner(): Promise<OwnerRecord | null>;
export function setOwner(identity: Identity, now: Date): Promise<void>;
export function listBundles(): Promise<TripBundle[]>;
export function listBundleIds(): Promise<string[]>;
export function getBundle(tripId: string): Promise<TripBundle | undefined>;
export function putBundle(ownerId: string, bundle: TripBundle): Promise<boolean>;
export function deleteBundle(ownerId: string, tripId: string): Promise<boolean>;
/** Deletes every bundle whose id is not in keepIds. */
export function retainBundles(ownerId: string, keepIds: string[]): Promise<boolean>;
export function recordSync(ownerId: string, record: SyncRecord): Promise<boolean>;
export function getStatus(): Promise<StoreStatus>;
export function wipe(): Promise<void>;
```

`setOwner` runs one transaction over both stores. If an owner with a different id is present it clears `trips` and `"sync"` first, then writes the owner and the `offline_owner_id` mirror. `startSession` wipes before it gets there. This is the second line of defense.

### 7.3 Owner guard

`putBundle`, `deleteBundle`, `retainBundles` and `recordSync` each open one `readwrite` transaction over `meta` and `trips`, read `"owner"`, and continue only when `owner.identity.id === ownerId`. Otherwise they change nothing and return `false`.

This is what keeps one user per store across windows. On Chromium a tab can wipe the store while the installed app is in the middle of a sync that started as the previous user. Every remaining write of that sync finds no matching owner and is dropped.

### 7.4 Wipe

`wipe()` opens one `readwrite` transaction over both stores, calls `clear()` on each, and then removes `offline_owner_id`.

The FDD said a wipe deletes the database. `indexedDB.deleteDatabase` is blocked for as long as another window holds a connection, and it cannot be made atomic with that window's writes. Clearing both stores in one transaction leaves no record behind and cannot be blocked, so that is what is built.

### 7.5 Amendments from the Gate 2 reviews (2026-11-29)

- **`setOwner` clears unless the owner is the same.** It clears `trips` and `"sync"` whenever the existing owner record is missing or has a different id. Before, bundles left without an owner were adopted by the next user.
- **`wipe()` tries harder and reports.** On a failure it closes the connection (`closeStore()`), tries once more on a new one, and then falls back to `indexedDB.deleteDatabase(DB_NAME)`. It resolves `true` when the store is known to be empty and `false` otherwise. It does not reject. The mirror is removed only on `true`.
- **`recordSync` writes the mirror again**, so a mirror lost to a race or to blocked storage comes back.
- **A fifth flag, `offline_wipe_pending`.** Set when a wipe that had to happen returned `false`. While it is set the store is treated as unreadable: `startSession` returns no saved identity, the facade's reads answer as the tab column does, and every start tries the wipe again first and clears the flag when it succeeds.

## 8. Offline Set and Sync

### 8.1 Selection

`web/src/lib/offline/offlineSet.ts`, no imports besides types:

```ts
export const GRACE_DAYS = 3;
export const MAX_TRIPS = 50;

/** "YYYY-MM-DD" from the device's local calendar. */
export function localDateString(d: Date): string;
/** localDateString of `now` minus GRACE_DAYS calendar days. */
export function graceCutoff(now: Date): string;
export function inOfflineSet(trip: Trip, now: Date): boolean;
export function selectOfflineSet(trips: Trip[], now: Date): Trip[];
```

- `inOfflineSet`: `!trip.endDate || trip.endDate >= graceCutoff(now)`. A trip that ended exactly 3 days ago is in.
- `selectOfflineSet`: filter with `inOfflineSet`, then trips with a `startDate` in ascending order, then trips without one in the order the API returned them, then the first `MAX_TRIPS`. Ascending order keeps current and nearest trips when the cap applies.

`localDateString` builds the string from `getFullYear`, `getMonth` and `getDate`. It does not use `toISOString`, which is UTC (the Dashboard's `isPastTrip` uses UTC and is left as it is, FDD 5.2).

### 8.2 Full sync

`web/src/lib/offline/sync.ts`:

```ts
export interface SyncApi {
  listTrips(): Promise<Trip[]>;
  listParticipants(tripId: string): Promise<Participant[]>;
  listItineraries(tripId: string): Promise<Itinerary[]>;
}
export interface SyncDeps {
  api: SyncApi;
  now: () => Date;
  /** Runs fn if no other sync holds the lock, otherwise resolves "busy". */
  withLock: <T>(fn: () => Promise<T>) => Promise<T | "busy">;
}
export type SyncResult =
  | { status: "ok"; saved: number; failed: number }
  | { status: "busy" }
  | { status: "owner_mismatch" }
  | { status: "unreachable" }
  | { status: "signin" }
  | { status: "error"; message: string };

export const SYNC_CONCURRENCY = 4;
export function fullSync(ownerId: string, deps?: SyncDeps): Promise<SyncResult>;
```

The default `api` is `trips.list`, `participants.list` and `itineraries.list` from `api.ts`. `SyncApi` has three methods and no others, so a sync cannot fetch invites, audit events or the user directory.

The default `withLock` uses `navigator.locks.request("trips-offline-sync", { ifAvailable: true }, ...)` and resolves `"busy"` when the lock is not granted. This is the one-sync-per-device rule across windows. Where `navigator.locks` is missing it falls back to a module-level flag, which covers one window.

Steps, inside the lock (numbers refer to FDD 5.3):

| Step | Action | On failure |
|---|---|---|
| 0 | `getOwner()`. Continue only if its id is `ownerId`. | `owner_mismatch` |
| 1 | `api.listTrips()` | Access redirect: `signin`. Unreachable: `unreachable`. Anything else: `error`. The store is untouched. |
| 2 | `selectOfflineSet(trips, now())` | |
| 3 | `retainBundles(ownerId, ids)` | `false`: `owner_mismatch` |
| 4 | For each trip, at most 4 at a time: `Promise.all([listParticipants, listItineraries])`, then `putBundle` with the trip row from step 1 | See below |
| 5 | `recordSync(ownerId, { at, complete: failed === 0 })` | |

Per trip in step 4:

- Both succeed: `putBundle`. A `false` return stops the run with `owner_mismatch`.
- `403` or `404`: `deleteBundle`.
- Access redirect: the run stops with `signin`. No further bundle is touched and step 5 is skipped. Bundles already replaced in this run stay, since they are valid answers.
- Network failure, timeout or `5xx`: the previous bundle stays and `failed` is incremented.

Stopping means setting a flag that the workers check before they take the next trip.

*Amended 2026-11-29 (Gate 2).* An unexpected throw inside a worker (for example the store failing during `deleteBundle`) also sets the stop flag, with `{ status: "error" }`, so the other workers do not run on after the lock is released. A `401` at step 1 or on a trip has no row of its own: step 1 gives `error`, a trip counts as failed. `OfflineProvider` runs `refreshUser()` after a sync that ends in `error`, and that session check is what wipes for a user who lost access.

### 8.3 Write-through

```ts
export function saveLoadedTrip(
  ownerId: string, trip: Trip, participants: Participant[], itineraries: Itinerary[], now: Date
): Promise<void>;
```

If `inOfflineSet(trip, now)` it calls `putBundle`, otherwise `deleteBundle`. It takes what the trip page already holds and makes no request. The cap is enforced by the next full sync, not here.

### 8.4 The `offline` facade

`web/src/lib/offline/index.ts`:

```ts
export interface Offline {
  readonly installed: boolean;
  listBundles(): Promise<TripBundle[]>;
  listBundleIds(): Promise<string[]>;
  getBundle(tripId: string): Promise<TripBundle | undefined>;
  saveLoadedTrip(ownerId: string, trip: Trip, participants: Participant[], itineraries: Itinerary[]): Promise<void>;
  deleteBundle(ownerId: string, tripId: string): Promise<void>;
  fullSync(ownerId: string): Promise<SyncResult | { status: "skipped" }>;
  status(): Promise<StoreStatus | null>;
  /** Installed: always wipes. Tab: wipes only when offline_owner_id is set. */
  wipe(): Promise<void>;
}
export function createOffline(installed: boolean): Offline;
export const offline: Offline = createOffline(INSTALLED);
```

| Method | Installed app | Browser tab |
|---|---|---|
| `listBundles`, `listBundleIds` | From the store | `[]`, store not opened |
| `getBundle` | From the store | `undefined`, store not opened |
| `saveLoadedTrip`, `deleteBundle` | To the store | Nothing |
| `fullSync` | 8.2 | `{ status: "skipped" }`, no request |
| `status` | `getStatus()` | `null` |
| `wipe` | `store.wipe()` | `store.wipe()` if `offline_owner_id` is set, else nothing |

This table is FDD criterion 17 in code. The tab column never calls `indexedDB.open` except inside `wipe`.

No facade method rejects. A failure inside the store (IndexedDB blocked, quota) is caught, logged with `console.warn`, and the method answers as the tab column does. The app then behaves as if nothing were saved.

*Amended 2026-11-29 (PWA swarm, Phase 2).* One exception: `fullSync` in the installed app answers `{ status: "error", message }` when the store fails, not `skipped`. `fullSync` (8.2) never rejects and reports its own failure, so `OfflineProvider` can tell "nothing to do" from "the store is not working".

*Amended 2026-11-29 (Gate 2).* The reads take the user they are for, and answer as the tab column does unless the store's owner has that id, checked in the same read transaction:

```ts
listBundles(ownerId: string): Promise<TripBundle[]>;
listBundleIds(ownerId: string): Promise<string[]>;
getBundle(ownerId: string, tripId: string): Promise<TripBundle | undefined>;
status(ownerId: string): Promise<StoreStatus | null>;
wipe(): Promise<boolean>;   // true when nothing is left, or when a tab had nothing to wipe
```

A page can then never be handed another user's bundles, whatever state a failed wipe left behind. In a tab, `wipe` also runs when `indexedDB.databases()` (where the browser has it) lists `trips-offline`, with the mirror as the fallback: the mirror alone was a single point of failure. `databases()` does not open the store.

The lint block also restricts `offline/session` and `offline/env`, the same paths written with a `.ts` extension, and the name `createOffline`.

Pages and components import `offline` and types only. `eslint.config.js` gains a block for `src/pages/**` and `src/components/**` with `no-restricted-imports` on the patterns `**/offline/store` and `**/offline/sync`.

## 9. Connection State

`web/src/lib/offline/connection.ts`, a plain store with no imports from the app:

```ts
export type ConnectionState = "live" | "offline" | "signin_needed";
export type Outcome = "answer" | "unreachable" | "signin";

export function getConnectionState(): ConnectionState;
export function reportOutcome(outcome: Outcome): void;
export function subscribeConnection(listener: () => void): () => void;
/** useSyncExternalStore over the two functions above. */
export function useConnection(): ConnectionState;
```

*Amended 2026-11-29.* Two additions to the signatures above:

```ts
/** A ticket for a request that is starting. Later tickets are larger. */
export function beginRequest(): number;
export function reportOutcome(outcome: Outcome, ticket?: number): void;
```

An `unreachable` reported with a ticket is ignored when that ticket was issued before the latest `answer` was reported. An `unreachable` with no ticket (the browser's `offline` event) always applies. `answer` and `signin` always apply.

*Corrected 2026-11-29 (Gate 2).* The rule above was too loose: any answer hid every failure that started before it, so one early answer followed by a dead connection left the app `live` with nothing to heal it. As built now: `request()` passes its ticket with `answer` too; the store keeps the largest ticket that has answered; an `unreachable` is ignored only when its ticket is smaller than that, meaning a request that started later has already answered. A wrong `offline` heals at the next probe. A wrong `live` does not, so the rule errs toward `offline`. A `signin` with a ticket raises the same record: it is a reply from the server too, and an older request's timeout must not replace `signin_needed` with `offline`.

The state is otherwise a function of the last outcome: `answer` gives `live`, `unreachable` gives `offline`, `signin` gives `signin_needed`. Listeners are called only when the state changes. The initial state is `offline` when `navigator.onLine === false`, otherwise `live`. `AuthProvider` shows its loading state until the first `GET /auth/me` has settled, so no page renders on the initial guess.

The browser events and the probe live in `OfflineProvider` (11.1), which keeps this module free of `window` and testable in Node.

## 10. Session

### 10.1 `startSession` and `endSession`

*Amended 2026-12-01 (device sessions, as built).* `SessionDeps` gains an optional `device` field. With it absent, everything below is unchanged. `AuthProvider` always passes it, through `offline/sessionDeps.ts`, with `getMe` set to `account.resolveIdentity`. With it present, `specs/DEVICE_SESSION_TDD.md` 10.4 and 10.4a apply:
- **Step 0.5** retries a device end that did not complete.
- **Step 1** ends the device first and asks the Access entrance only.
- **Step 4** has a tab end the shared device on a user switch, including when the store is unreadable.
- **Step 5** enrolls an installed app.
- **`endSession`** uses the device sign-out call as its connectivity check, in place of `getMe`. A tab whose sign-out call answers `5xx` now goes to `logout_redirect` with `device_end_pending` set. Before, a `5xx` check gave `signed_out`. When the device call gets no answer at all, the existing `getMe` check runs after it (`specs/DEVICE_SESSION_TDD.md` 10.4b H6), so a path that blocks only `/api/device/*` still reaches the Access logout.

`web/src/lib/offline/session.ts` holds the decisions of FDD 5.7 as plain functions. They touch the store and the flags. They never navigate.

```ts
export const MAX_AGE_DAYS = 30;

export type SessionStart =
  | { kind: "live"; user: MeResponse }
  | { kind: "offline"; user: Identity | null }
  | { kind: "signin_needed"; user: Identity | null }
  | { kind: "no_access" }
  | { kind: "signed_out" }
  | { kind: "logout_redirect" }
  | { kind: "error"; message: string };

export interface SessionDeps {
  installed: boolean;
  getMe: () => Promise<MeResponse>;
  now: () => Date;
}
export function startSession(deps: SessionDeps): Promise<SessionStart>;
export function endSession(deps: SessionDeps): Promise<"logout_redirect" | "signed_out">;
```

`startSession`:

1. **Pending sign-out.** If `offline_signout_pending` is set, call `getMe()`. Unreachable: return `signed_out`. Any other result, success included: clear the flag and return `logout_redirect`.
2. **Maximum age** (installed only). Read `getStatus()`. If `sync.at`, or `owner.savedAt` when there has been no sync, is more than `MAX_AGE_DAYS` old, `wipe()`.
3. **`getMe()`.**

| Result | Action | Returns |
|---|---|---|
| `200` | Step 4 | `live` with the response |
| Unreachable | | `offline` with the saved identity (installed) or `null` (tab, or nothing saved). *Amended 2026-11-30 (device checklist)*: `signed_out` instead when a sign-out is recorded (`offline_auto_signin_at` holds `signed_out`) and there is no saved identity, in a tab too (`session.ts`, `signOutRecorded`). The screen is "Signed out" with Sign in and Retry, and it stays after Retry while unreachable. |
| Access redirect | | `signin_needed`, same `user` rule |
| `401` or `404` | `wipe()`, by the rule in 8.4 | `no_access` |
| Anything else | | `error` |

4. **Owner check on `200`.**
   - Installed: read `getOwner()`. If it exists with a different id, `wipe()`. If there is no owner but bundles exist, `wipe()`. Then `setOwner(identityOf(me), now())`.
   - Tab: if `offline_owner_id` is set and differs from `me.id`, `wipe()`. Nothing is written.

The wipe in step 4 finishes before `startSession` resolves, and `AuthProvider` renders no page before that. This is "the store is wiped before anything renders".

`endSession`:

1. `wipe()`, by the rule in 8.4.
2. If the connection state is `offline`, set `offline_signout_pending` and return `signed_out` at once.
3. Otherwise call `getMe()` as a connectivity check. Unreachable: set `offline_signout_pending`, return `signed_out`. Any other result: return `logout_redirect`.

The check exists because `/cdn-cgi/access/logout` is not handled by the worker. Navigating there without a connection would leave a standalone window on a browser error page with no way back.

*Amended 2026-11-29 (Gate 2).* Both reviewers showed that sign-out could be undone by a session check already in flight: `endSession` wiped, the check's `GET /auth/me` answered `200` because the Access session was still alive, and step 4 wrote the owner back. Changes:

- **`endSession` sets `offline_signout_pending` first, in every case**, before the wipe, and raises a module-level epoch. The flag is read back after writing; if it could not be stored, `endSession` still wipes and returns as before.
- **`startSession` notes the epoch at entry.** After `getMe()` resolves and before step 4, if the epoch changed or the flag is now set, it wipes and returns `signed_out`. It does not call `setOwner` and does not return `live`.
- **Step 1 wipes first** and clears the flag only when the wipe returned `true`. An Access redirect in step 1 means the session has already ended (the normal case after an online sign-out, since the flag is now always set): wipe, clear the flag, and continue as `signin_needed` with `user: null`. There is no second trip to the logout. Unreachable still returns `signed_out` and keeps the flag. A `200` still returns `logout_redirect`.
- **After an explicit sign-out the app does not go to the login by itself.** `endSession` writes the value `signed_out` to `offline_auto_signin_at`. `claimAutoSignIn` answers `false` for that value. `clearAutoSignIn` (a `live` start) removes it. So the start after the logout shows "Signed out" with Sign in, and the user decides.
- **Step 2 also drops ended trips.** In the installed app it calls `retainBundles` with the saved bundles that pass `inOfflineSet(bundle.trip, now)`, with no request. Before, a device that stayed offline kept an ended trip for up to 30 days; FDD 7 says 3.
- **A wipe that had to happen and failed** sets `offline_wipe_pending` (7.5).

*Amended again 2026-11-29 (Gate 2 re-review).*

- **The pending sign-out is bounded by time, not by count.** The flag holds the time of the last trip to the logout, or `"1"` when none has been made. In step 1, when the session is still alive: with no attempt, or one more than `SIGNOUT_RETRY_MS` (60 seconds) old, record the time and return `logout_redirect`; with a more recent attempt, return `signed_out` and keep the flag. The flag is cleared only by an Access redirect, which is the proof that the session has ended. Before, a redirect that did not land (the app closed, the connection dropped) was given up on at the next start, and the start after that signed the user back in with no tap.
- **The flag does not wait for the wipe.** It is cleared on an Access redirect whether or not the wipe returned `true`. `offline_wipe_pending` already keeps the store unreadable and retries. Before, a device whose wipe never succeeded could not sign in again.
- **A sign-out in another window.** The stale check after `getMe()` is also true when `offline_auto_signin_at` holds `signed_out` now and did not at entry. The pending flag alone is cleared when the other window returns from the logout, which can be before this window's `getMe()` answers.
- **A tab user switch with no mirror.** On a `200` in a tab, when the mirror is missing and `indexedDB.databases()` lists `trips-offline`, wipe. The tab cannot know the owner without opening the store, so it costs the same user one resync in the rare case.
- **The start trim runs once per page load**, not at every probe.
- **In `AuthProvider`, sign-out starts `endSession` at the tap** and only then waits for a running check, so the flag, the epoch and the wipe do not wait up to a request timeout. The session layer already turns the check in flight into `signed_out`. The same gate is set when `startSession` returns `logout_redirect`, and a timer of 10 seconds releases it if the navigation never happens. The account-link flow wipes through the provider (`endForLink()`), behind the same gate and without the pending flag.
- **Which reasons may sign in** (`start`, `foreground`) is a function in `authDecision.ts` with a test, not a list in the component.

### 10.2 `AuthProvider`

`web/src/lib/auth.tsx`:

- `fetchMe(reason)` takes `reason: "start" | "foreground" | "probe" | "manual"`, default `"manual"`. It calls `startSession({ installed: INSTALLED, getMe: account.getMe, now: () => new Date() })` and maps the result:

| `kind` | `user` | `status` | Also |
|---|---|---|---|
| `live` | the response | `ready` | `clearAutoSignIn()` (which also clears the mark). The existing link-token block runs, unchanged |
| `signin_needed`, reason `start` or `foreground`, the window's `offline_login_attempt` mark not set, and `claimAutoSignIn(now)` is true | unchanged | unchanged | `signIn()` (10.4) |
| `offline`, or `signin_needed` otherwise | saved identity or `null` | `ready` | |
| `no_access` | `null` | `no_access` | |
| `signed_out` | `null` | `signed_out` | |
| `error` | `null` | `error` | |
| `logout_redirect` | unchanged | unchanged | `window.location.href = logoutUrl()`: the Access logout with `returnTo=<origin>/` (10.3) |

- *Amended 2026-11-29 (PWA swarm, Phase 2), from the Gate 1 review.* Two additions to the table above:
  - **A user already on screen is kept.** When `fetchMe` runs for a reason other than `start` and the result is `offline` or `signin_needed` with `user: null` (always the case in a tab), the current user stays. Without this a slow `GET /auth/me` after saving the profile, or a probe in a tab, would drop a signed-in user to the offline screen, and 11.3's "if trips are already on screen, keep them" could never apply. `no_access`, `signed_out`, `error` and a different user still replace it.
  - **Back from the login.** The row that calls `signIn()` leaves `status` unchanged, which at start is `loading`. A user who backs out of the Access login can get the page restored from the back/forward cache in that state. A `pageshow` listener with `event.persisted` runs `fetchMe("start")` again. The 5 minute guard then refuses a second attempt and the sign-in screen shows.
  - *Corrected 2026-11-29 (Gate 2).* The `pageshow` re-check passes `"start"` only while `status` is still `loading`. Otherwise it passes `"probe"`, so a page that comes back from the cache signed in keeps its user and never goes to the login by itself.
  - **Sign-out gate (Gate 2).** `logout` sets a ref before anything else, waits for a running `fetchMe`, and only then calls `endSession`. While the ref is set `fetchMe` does nothing. It is cleared only on the `signed_out` path. On `logout_redirect` the user is set to `null` and `status` to `loading` before the navigation, so a page restored from the cache does not show the signed-out user's page. The context exposes `signingOut: boolean` for the Sign out buttons.
  - **A `manual` call does not settle for an older answer (Gate 2).** When `refreshUser()` is called while a flight is running, it waits for that flight and then asks again, as `confirmLink` does. A profile save then shows the saved name.
  - **The decision is a pure function (Gate 2).** The mapping from a `SessionStart` result, the flight's flags, the current user, dev and installed to the next user, status and effect lives in `web/src/lib/offline/authDecision.ts`, so the rows of this table and the reason rule of 10.4 have tests.
- The context gains `status: "loading" | "ready" | "no_access" | "signed_out" | "error"`. `AuthUser` already has the shape of `Identity`.
- (From Gate 1 `SignInScreen` already does this check itself with `refreshUser()` and `getConnectionState()`. The `auth` target moves it into the context.) The context gains `signIn(): Promise<void>` for the "Sign in" buttons. It runs `fetchMe("manual")` and, only if the connection state is `signin_needed` afterwards, calls `signIn()` from `lib/signIn.ts`. The extra check matters in the installed app: `/api/auth/login` is not handled by the worker, so going there without a connection would leave the window on a browser error page.
- `fetchMe` is single-flight: a call made while one is running returns the running promise. `refreshUser` stays an alias of it. Retry, the probe and the Account page all use it. The mount effect passes `"start"`. Everything that exists today passes nothing, which is `"manual"`.
- `confirmLink` sets a user with a different id (the accounts were merged). After `setUser(merged)` it calls `fetchMe()`, so the owner check runs for the new id.
- **Dev mode.** The two existing `DEV_EMAIL_KEY` branches stay. Today any failed start in dev clears the dev email and shows the dev login with "is the API running" text. That stays for `no_access` and `error`, and for `offline` when `INSTALLED` is false. With `INSTALLED` true, `offline` follows the table above, so offline reading can be exercised locally (4.7).

### 10.3 Sign-out and the link flow

*Amended 2026-12-01 (device sessions, as built).* `endForLink` waits for a running enrollment or exchange and ends the device after the wipe. If nothing answered, it throws and the page does not navigate. The development branch of `logout`, and a failed dev login, also end the device. "Link another email" is a step-up call (`specs/DEVICE_SESSION_TDD.md` 7.2, 10.2): in the installed app it needs a fresh Access sign-in first.

```ts
const logout = async () => {
  if (import.meta.env.DEV) { await offline.wipe(); /* then as today */ return; }
  const result = await endSession(deps);
  // With returnTo, as built after Checkpoint A: `${CF_LOGOUT_URL}?returnTo=${encodeURIComponent(location.origin + "/")}`
  if (result === "logout_redirect") { window.location.href = logoutUrl(); return; }
  setUser(null);
  setStatus("signed_out");
};
```

The store is empty as soon as step 1 of `endSession` returns. The page stays as it is for the length of the connectivity check, at most 5 seconds, and then either navigates or shows `SignedOutScreen`.

`handleLinkEmail` in `Account.tsx` calls `await offline.wipe()` before it fetches the logout URL. The rest of that flow is unchanged.

### 10.4 Sign-in at launch

FDD 5.7 renews an expired session as the app is opened and never while it is being read. The app's files are public, so a launch never meets the Access login by itself. The app loads, `startSession` gets an Access redirect from `GET /auth/me`, and the app then decides whether to go to the sign-in address. In `session.ts`:

```ts
export const AUTO_SIGNIN_GAP_MS = 5 * 60_000;
export const FOREGROUND_AWAY_MS = 15 * 60_000;

/** True when an automatic sign-in may start now. Records the attempt. */
export function claimAutoSignIn(now: Date): boolean;
export function clearAutoSignIn(): void;
```

`claimAutoSignIn` returns `false` when `navigator.onLine === false`, or when `offline_auto_signin_at` is less than `AUTO_SIGNIN_GAP_MS` old. Otherwise it writes `now` to the flag and returns `true`. The caller then calls `signIn()` (`web/src/lib/signIn.ts`), which navigates to `/api/auth/login?next=<this page>`. The redirect that was just received shows there is a connection.

| `fetchMe` reason | Passed by | May go to sign-in? |
|---|---|---|
| `start` | The mount effect of `AuthProvider` | Yes |
| `foreground` | `OfflineProvider`, when the page becomes visible after at least `FOREGROUND_AWAY_MS` hidden (11.1) | Yes |
| `probe` | `OfflineProvider`: the 30 second timer, the `online` event, a shorter return to the foreground | No |
| `manual` | Retry, the Account page, `confirmLink` | No |

The 5 minute gap is what stops a loop. Two ways to come straight back to a `signin_needed` start are a user who closes the login and a login that fails. In each the second start finds a recent attempt, makes none, and shows the banner with the saved trips. The flag is in `localStorage` and not `sessionStorage`, because it is not known whether iOS keeps one browsing context across the trip to the login page.

A `live` start clears the flag, so the next expiry gets its automatic attempt.

*Amended 2026-11-30 (device checklist)*. **Any back-out is honoured.** The 5 minute gap alone recognised a back-out only when it came within 5 minutes, so a user who waited on the Access login for 6 minutes (a one-time PIN) and then backed out was sent straight back to it, by the `pageshow` re-check, by a mount of type `back_forward`, or by the foreground check. The guard now has two parts: the record in `localStorage` (unchanged, the 5 minute rule across windows and launches) and a per-window mark, `offline_login_attempt` in `sessionStorage` (accessors in `flags.ts`), with a second copy in a module variable so a return to the same document still sees it if storage was cleared. The mark is set immediately before every navigation to a login: the automatic attempt, a manual "Sign in" tap and the account-link flow (`endForLink` marks the window after the wipe) alike, so a back-out after any of them is honoured. While it is set, no automatic sign-in happens in that window for any reason (start or the 15 minute foreground return) and the user sees "Signed out" with Sign in. A `live` start (a successful sign-in) clears the mark and the 5 minute record. A new window starts without the mark, so the record alone decides there (FDD 10 22 unchanged). This amends the remark above that `sessionStorage` is not used: the record stays in `localStorage`, and the mark is an extra guard. If a platform restored `sessionStorage` across a relaunch of a killed app, the relaunch would show "Signed out" and not make its one attempt: fail-safe, but a departure from criterion 22, so the phone steps IP-49 and AN-48 check it. On desktop Chrome a restored session, "reopen closed window" or "duplicate tab" carries `sessionStorage`, so such a window shows "Signed out" instead of its one attempt (fail-safe); DT-53 records what was seen. Whether the mark survives Safari's tracking-prevention deletion (F9) is not established.

*Amended 2026-11-30 (invite fix).* **No automatic sign-in on the invite page.** `decideAuth` takes the page's `pathname` (`run` passes `location.pathname` when it decides) and reaches the sign-in row only when `pageAllowsAutoSignIn(pathname)` is true (`authDecision.ts`). It is false for `/invite/<token>`, matched case-insensitively as the router matches it, for every reason. `claimAutoSignIn` is not called there either, so no attempt is recorded. The sign-in address belongs to the main "Trips" Access application, whose External Evaluation admits only existing users. An invitee is often not one yet, so Access sent them no code there and they could never reach the invite. This was seen on the deployed host and reproduced on the local replica: the invitee signed in at the "Invites & Linking" login, the page's start then went to `/api/auth/login?next=/invite/<token>`, and the main login refused them. The invite page signs in through the "Invites & Linking" application instead:
- Where `/invite/*` is covered by that application, as on the deployed host, the invitee signs in before the page loads, and the page reads the invite and accepts it as before.
- Where `/invite/*` is public, the invite read (`GET /auth/invite/<token>`) gets an Access redirect. `AcceptInvite` then replaces the page with `inviteSignInPath(token)` (`/api/auth/invite/<token>`, `lib/invite.ts`), the Worker's own invite page under that application, where the invitee accepts. `inviteFailure(err)` sorts each failure of the read or the accept into one of three outcomes:
  - `sign-in`: an Access redirect, so go to the invite sign-in. The accept is covered too, for a session that ends while the page is open.
  - `needs-connection`: the Retry screen. It is `retryOnly`, so it never offers the main "Sign in".
  - `error`: show the message.
- The Worker's invite and link pages escape every value they show (trip and user names, emails) and send `HTML_PAGE_HEADERS`: a policy that runs no script, `frame-ancestors 'none'` and `no-store`. Their 2-second return to the app is a `<meta http-equiv="refresh">`, not a script. Before this change, a trip or user name was inserted raw into those pages.

After accepting, the app's next start is on `/`, and its automatic sign-in goes through the main application, which now knows the user.

## 11. Providers and Pages

### 11.1 `OfflineProvider`

`web/src/lib/offline/OfflineProvider.tsx`, mounted inside `AuthProvider`:

*Amended 2026-11-29 (PWA swarm, Phase 2).* The context, its type and `useOffline` live in a sibling file, `web/src/lib/offline/offlineContext.ts`, so the provider file exports a component only (the fast-refresh lint rule). Pages import `useOffline` from there. `useOffline()` throws outside the provider. Two things beyond the effects table, as built: the provider reads the store at mount and when the user changes, in any state, so the banner and saved marks are right on an offline start; and automatic syncs for one user start at least 25 seconds apart, so a failed sync and the probe that follows cannot spin.

*Corrected 2026-11-29 (Gate 2).* The gap dropped a trigger that arrived inside it, so a first sync that failed was never tried again. As built now: a trigger inside the gap arms one timer for the time that remains; a trigger during a running sync, and an `owner_mismatch` result, set a "run again" flag that is honoured the same way; `status.sync.complete === false` counts as stale when the page becomes visible; a sync that ends in `error` runs `refreshUser()`; the store is read again when the auth `status` changes and after the `refreshUser()` that follows `owner_mismatch`; a `storage` event for `offline_owner_id` runs `refreshUser("probe")`, so a window learns of a user switch in another window at once. The scheduling decisions are pure functions in `web/src/lib/offline/syncSchedule.ts`, with tests. *(Gate 2 re-review.)* Automatic reruns after a sync that was not complete are capped like the mismatch case: after two in a row nothing reruns until a foreground, a user change, a complete sync or "Sync now". Before, one trip whose endpoint always failed made every open app repeat the full sync every 25 seconds.

```ts
export interface OfflineContextValue {
  installed: boolean;
  status: StoreStatus | null;      // null in a tab
  savedTripIds: ReadonlySet<string>;
  persisted: boolean | null;       // navigator.storage.persisted(), null when unsupported
  syncing: boolean;
  syncNow: () => Promise<void>;
  /** Re-reads status and savedTripIds. Called after a write-through. */
  refresh: () => Promise<void>;
}
export function useOffline(): OfflineContextValue;
```

Effects:

| When | Does |
|---|---|
| `INSTALLED`, a user is set and the state is `live`: on mount, when `user.id` changes, when the state becomes `live` | `offline.fullSync(user.id)`, then `refresh()` |
| The page becomes visible, state `live`, `status.sync.at` older than 15 minutes | The same |
| First sync that returns `ok` | `navigator.storage.persist()` if `persisted` is false |
| Sync returns `owner_mismatch` | `refreshUser()` |
| State is not `live`: `online` event, page becomes visible, every 30 seconds while visible | `refreshUser("probe")`. Its `GET /auth/me` goes through `startSession`, so a different user on reconnect is handled like a start. |
| The page becomes visible after at least 15 minutes hidden, in any state | `refreshUser("foreground")` before anything else in this table. It is the session check that may reload to sign in (10.4). |
| `offline` event | `reportOutcome("unreachable")` |

The provider records the time at each `visibilitychange` to hidden, which is how it knows how long the page was away. In a tab only the last three rows are active.

### 11.2 `App.tsx`

Tree: `AuthProvider`, `OfflineProvider`, `BrowserRouter`, `DevLoginGate`, then `OfflineBanner`, `Routes`, `Footer`.

`OfflineBanner` renders the five rows of the table in FDD 5.6 from `useConnection()`, `INSTALLED` and `status`. `{time}` is `formatDateTime(status.sync.at)`. "Retry" calls `refreshUser()`. "Sign in" calls the context's `signIn()` (10.2). In the installed app in `signin_needed` with nothing saved it shows the tab wording, "Signed out."

`ProtectedRoute`, when there is no user:

| `status` | State | Renders |
|---|---|---|
| `no_access` | any | `NoAccessScreen`: the account has no access, with Sign out |
| `signed_out` | any | `SignedOutScreen`, with Retry |
| `ready`, `error` | `offline` | `OfflineScreen`, with Retry |
| `ready` | `signin_needed` | `SignInScreen`, with Sign in |
| `error` | `live` | A generic failure line, with Retry |
| otherwise | | "Authenticating...", as today |

This removes today's dead end, where a failed `GET /auth/me` leaves "Authenticating..." on screen forever.

*Amended 2026-11-29 (PWA swarm, Phase 3).* As built, the "otherwise" row is only reachable while `status` is `loading`, which `ProtectedRoute` shows as "Loading...". The two leftover combinations (`ready` with no user while `live`; `error` while `signin_needed`) render the generic failure line with Retry, so no state is without a control. `SignedOutScreen` offers Sign in as well as Retry. The screens for `no_access`, the failure line and `NeedsConnection` have wording the FDD does not give.

`AdminRoute` renders `NeedsConnection` when the state is not `live`. `AcceptInvite` does the same, with two differences (10.4, *amended 2026-11-30*). An Access redirect on its own invite read or accept sends it to the invite sign-in. Its `NeedsConnection` is `retryOnly`: it never offers "Sign in", which would go to the main login.

### 11.3 Dashboard

- **Load effect**, keyed on the connection state:
  - `live`: `tripsApi.list()`. On an error for which `isConnectionChange` is true, read `getConnectionState()`: if it is no longer `live`, do nothing, because the effect runs again; if it is still `live` (a failure the ticket rule of section 9 set aside), show the error with a Retry (*amended 2026-11-29*). The effect must not loop when parallel reads disagree: it reloads on a change of state, not on every outcome. Other errors set `error`, as today.
  - Not `live`, installed: `offline.listBundles()`, the trip rows, `source = "saved"`.
  - Not `live`, tab: if trips are already on screen, keep them. Otherwise `source = "none"` and the page shows "A connection is needed to load your trips."
- **Links.** The Account and Admin buttons are `<a href>` today, which is a full navigation. Offline, each would wait out the worker's 3 second timeout. They become `<Link>`.
- "+ New Trip" needs `conn === "live"` in addition to `canEdit`.
- The Past tab shows "Older trips need a connection." under the list when `source === "saved"`.
- `InstallCard` above the trip list when all hold: not `INSTALLED`, state `live`, `useInstallOption().kind !== "none"`, not dismissed.
- `TripCard` gets a `saved` prop, true when `source === "live"` and `savedTripIds.has(trip.id)`.

### 11.4 Trip page

- `load()` gains the connection state as a dependency and the same three branches. The saved branch sets `trip`, `participants` and `items` from `offline.getBundle(tripId)`, clears `pendingInvites`, and sets `savedAt`. With no bundle it shows "This trip isn't saved on this device. Connect to open it." (installed) or "A connection is needed to open this trip." (tab), with the link back.
- In the live branch a `403` or `404` (`ApiError`, `kind === "http"`) also calls `offline.deleteBundle(user.id, tripId)`.
- `const readOnly = conn !== "live"`. `canEdit` and `canManageParticipants` each gain `!readOnly &&`. `canViewHistory` follows `canEdit`, so History buttons and the Activity section disappear with it. `showCost` is not changed: it follows the role, online or offline.
- "Saved {time}" under the date range when `savedAt` is set.
- **Write-through.** One effect on `[trip, participants, items]`: when `INSTALLED`, the state is `live`, the data came from the API and `trip` is set, call `offline.saveLoadedTrip(user.id, trip, participants, items)` and then `refresh()`. Every write handler on the page already puts the API's answer into one of those three states, so this one effect covers "a trip page loads live" and "a write succeeds" without touching the handlers. It sits next to the `activityVersion` effect, which uses the same trigger.
- Two handlers do change:
  - Delete Trip: `offline.deleteBundle(user.id, tripId)` before `navigate("/")`.
  - The participant role `select`: when the changed row is the current user's own, call `load()` instead of patching state. The page then holds what the API returns for the new role, and that is what is written through.

### 11.5 Account

- When the state is not `live`: the header, `OfflineSection`, the line "The rest of this page needs a connection." and the Sign Out section. The profile, email and connected-app sections are not rendered and their requests are not made.
- When `live`: `OfflineSection` is inserted before Sign Out.
- `OfflineSection` in a tab: the install control from 11.6 and the line "The installed app keeps your current and upcoming trips on this device." When `useInstallOption().kind` is `"none"` the section is not rendered.
- `OfflineSection` in the installed app: `status.tripCount`, `formatDateTime(status.sync.at)`, whether `persisted` is true, "Sync now" (state `live` only, disabled while `syncing`), and "Signing out removes the saved trips from this device."

### 11.6 Install

`web/src/lib/offline/install.ts`:

```ts
export type InstallOption =
  | { kind: "prompt"; prompt: () => Promise<"accepted" | "dismissed"> }
  | { kind: "ios" }
  | { kind: "none" };

/** Called in main.tsx before render. */
export function initInstallCapture(): void;
export function useInstallOption(): InstallOption;
```

- `initInstallCapture` listens for `beforeinstallprompt`, calls `preventDefault()` and keeps the event. It listens for `appinstalled` and drops it. The event can fire before React mounts, which is why this is not an effect. `BeforeInstallPromptEvent` is not in the DOM library, so the module declares the two members it uses.
- `kind` is `"none"` when `INSTALLED`. It is `"prompt"` when an event is held. It is `"ios"` when the user agent is iPhone, iPad or iPod, or `MacIntel` with touch points (iPadOS). Otherwise `"none"`.
- Chromium does not fire `beforeinstallprompt` when the app is already installed, so a tab next to an installed app shows no card.
- `InstallCard` shows the text of FDD 5.6. "Install app" calls `prompt()`. "Not now" and "Got it" set `offline_install_card_dismissed`.

### 11.7 Amendments from the Gate 3 reviews (2026-11-29)

Both reviewers refused the gate. The rules below replace the text of 11.2 to 11.5 where they differ.

**Only core reads move the connection state to `offline`.** The core reads are `GET /auth/me`, `GET /trips`, `GET /trips/{id}`, its participants and its itineraries. Every other read (invites, the user directory, grants, audit and activity, the admin lists, link previews) still reports `answer` and `signin`, and still times out, but its failure does not report `unreachable`. Before, a failed secondary read took the whole app to read-only, and with a sibling read answering it flipped the state back and forth. `request()` takes this as an option, and the wrappers in `api.ts` set it. Path ids are passed through `encodeURIComponent`.

**Automatic live loads are spaced.** A page starts an automatic live load for one key (page, trip, user) at most once in `LIVE_RELOAD_GAP_MS` (15 seconds). `autoLoadDecision` in `web/src/lib/offline/pageRules.ts` decides: load now; skip, when live data from a load that succeeded inside the gap is already on screen; or wait, when the last load failed inside the gap, in which case the page arms one timer for the remainder and shows the error with Retry meanwhile. An explicit Retry always loads. Before, one core read answering `5xx` while its siblings answered `200` made the page reload at request rate (668 requests in 10 seconds in the reviewer's simulation) and never load.

**What is on screen when the state leaves `live`.** `notLiveView` in `pageRules.ts` decides between the saved bundle, keeping the live data already on screen (read-only), and the notice. Live data is kept in a tab while a user is set, and in the installed app only while the store still belongs to that user (`offline.status(userId)` is not null): a sign-out in another window empties the store, and the page must then drop the trip. Pending invites are never rendered when the page is read-only.

**Read-only.** `readOnly` is `conn !== "live"` or the data on screen is a saved copy. Write controls come back when the fresh data has loaded, not when the state flips. The Dashboard's create form is rendered only while `live`, keeping its draft.

**Open forms keep their contents.** A form or modal that is open when the page goes read-only stays mounted with what was typed. Its submit button is disabled and it shows "No connection. Your changes are kept." The buttons that open a form stay gated by the role flags. `EditTripModal` and `ItineraryForm` take a `disabled` prop for this. The Account page sets the name field from the server only when the field still holds the last loaded name. `AdminRoute` keeps `Admin` mounted, hidden under `NeedsConnection`, once it has been shown, so a one-time client secret is not lost. This is FDD 5.4: "a failed write leaves the form open with its contents and an error".

**A write answered under an older load is dropped.** Every write handler on the trip page notes the load sequence before its request. If the sequence has moved when the answer arrives (the user changed, the role changed, the page reloaded), the handler does not patch state and calls `load()`. `ProtectedRoute` keys its children by `user.id`, so a page instance never outlives its user.

**Write-through.** `shouldWriteThrough` in `pageRules.ts` holds the guard of 11.4, and is false while `signingOut`. When the user removes their own participant row, the page deletes the bundle and leaves. When the user changes their own role, in either direction, the page deletes the bundle before it reloads. `refresh()` follows every `deleteBundle`.

**Banner and empty states.** `bannerText` in `pageRules.ts` returns the wording of FDD 5.6. "Saved" means `status.tripCount > 0`, not that a sync record exists. In the installed app the banner waits for `status` before it says nothing is saved. A saved Dashboard with no trips says "No trips are saved on this device." The banner is shown only with a user set; with no user the screens of 11.2 stand alone.

**Screens.** `noUserScreen(status, conn)` in `pageRules.ts` returns the screen for each of the fifteen combinations, each with a control. The failure screen for `ready` with no user while `live` appears only after one second of "Loading...", because that combination also occurs for a moment on the success path. `NeedsConnection` says "Sign in to open this page." with a Sign in button when the state is `signin_needed`. `AcceptInvite` remembers that its read failed on the connection and keeps the Retry screen.

**Signed out elsewhere.** In `session.ts`, an Access redirect that arrives while a sign-out is recorded returns `signed_out`, not `signin_needed`: in step 1 (the pending flag), and in step 3 when `offline_auto_signin_at` holds `signed_out`. `decideAuth` clears the user for `signed_out`, so pages in every window unmount.

*Amended 2026-11-30 (device checklist)*. The unreachable start follows the same rule: with a sign-out recorded and nothing saved, `startSession` returns `signed_out` and not `offline` (table in 10.1). A tab opened offline after an explicit sign-out shows "Signed out" with Sign in and Retry. Retry while unreachable keeps it. Sign in while unreachable checks the session, finds no connection and shows "Could not sign in yet. Check your connection and try again."

**Recovery and the sync cap.** At the cap of 11.1 one recovery start is allowed, then none until a complete sync, a foreground or a user change. Before, every 30 second probe counted as a recovery and the cap never held.

**In-flight loads.** A live load in flight is retired only by a change of trip or user, or by unmount. A rerun of the effect while it runs (a state flip, React's double run in development) leaves it alone, and its answer is applied when it arrives: as live data when the state is `live`, read-only through `notLiveView` when it is not. Before, every flip threw the load away and the page showed an error for up to 15 seconds on a working connection.

**The Dashboard keeps a live list too.** When the state leaves `live` with a live list on screen, the list stays, in a tab while a user is set and in the installed app while the store still belongs to the user. The saved list is for a start while not `live`. A background reload does not blank a visible list. *Amended 2026-11-30 (device checklist)*: this now holds for a saved list too. When the connection returns, the saved Dashboard list is kept while the live answer loads, and "+ New Trip" shows only with live data. *Amended 2026-11-30 (device checklist)*: when the state returns to `live` with a saved list on screen, the list stays, read-only, while the live answer loads. If that load fails, the error line with Retry shows above the kept list, with no full error screen, and inside the 15 second gap no error shows at all. The create form, like "+ New Trip", needs live data.

**Forms and role.** Forms stay gated by role, though not by connection: a lost role closes an open form, a lost connection keeps it with its draft and a disabled submit. The submit handlers also refuse while disabled.

**Tests.** `pageRules.ts` is plain and has a test file. No test renders React.

**Gate 4 additions.** The account-link flow's `endForLink()` sets `signingOut`, waits for a session check in flight and then wipes, so neither that check nor a running sync can write the store back. The 10 second release after a logout navigation passes `start` only while `status` is `loading`. The `storage` listener also reacts to `offline_signout_pending`, so a second tab learns of a sign-out when no installed app has set the owner mirror. An admin who removes their own participant row stays on the trip page. A form that is disabled because sign-in is needed says "Signed out. Signing in reloads the page, and changes not saved here will be lost.", not that the changes are kept. The Account page keeps its install section after the browser's dialog was dismissed ("Use your browser's install menu to install Trips."), and says so when a wipe is still pending.

## 12. Security Design

- **The tab cannot store.** The tab column of 8.4 has no path to `putBundle` or `setOwner`, and the lint rule keeps pages from importing the store directly. `facade.test.ts` asserts that `indexedDB.open` is never called.
- **One user per store, across windows.** The owner check in `startSession` (10.1), the owner guard on every write (7.3), and the tab's wipe at start and at sign-out.
- **What a sync can fetch** is fixed by `SyncApi`: trips, participants, itineraries.
- **Nothing from `/api/` in Cache Storage.** The worker returns before `respondWith` for `/api/*` and `/cdn-cgi/*`, and it puts nothing in a cache at run time. Only `precache` writes, from the build's file list.
- **No widening offline.** `readOnly` only removes controls. Role-dependent rendering (`showCost`, the read-only participant list) uses the same expressions as the live page.
- **Own role change.** A user who lowers their own role gets a reload of the page data (11.4), so the bundle written through is the one the API gives the new role.
- **Rendering.** Saved values go through the same React text nodes as live values.
- **No configuration in source.** `sw.ts`, the manifest and `registerSw.ts` use relative URLs. `dev_force_installed` is read only under `import.meta.env.DEV`.

## 13. Testing

`web/vitest.config.ts`: `environment: "node"`, `include: ["test/**/*.test.ts"]`, `setupFiles: ["test/setup.ts"]`. It does not load `vite.config.ts`, so the PWA plugin is not involved.

`test/setup.ts` imports `fake-indexeddb/auto`, and before each test stubs `indexedDB` with a new `IDBFactory` and `localStorage` with an in-memory `Storage` **(spike)**. `test/helpers.ts` has builders for `Trip`, `Participant`, `Itinerary` and `MeResponse`, an `apiError(kind, status?)` helper, and a `withLock` that always runs.

| File | Covers |
|---|---|
| `api.test.ts` | `fetch` stubbed. One case per row of the table in section 5: thrown kind, status, message, reported outcome. Reads time out, writes do not. A write's network failure reports nothing. |
| `offlineSet.test.ts` | No end date. Ended today, yesterday, exactly 3 days ago, 4 days ago. A device west of UTC late on the last day (local date, not UTC). Order and the cap at 50. |
| `store.test.ts` | Round trip of owner, bundle and sync record. Owner guard: each of the four guarded writes returns `false` and changes nothing for a wrong or missing owner. `setOwner` over a different owner clears trips. `wipe` empties both stores and the mirror. A higher `DB_VERSION` starts empty. |
| `sync.test.ts` | The happy path stores exactly `{ id, trip, participants, itineraries, syncedAt }`, deep-equal to what the fake API returned. A trip missing from the list is removed. A `404` on one trip deletes it. A network failure on one trip keeps its old bundle and the others still update. An Access redirect at step 1 changes nothing. One mid-run stops the run and skips `recordSync`. A wipe between two trips ends in `owner_mismatch` with nothing written after it. `busy` when the lock is held. No more than 4 trips are fetched at once. |
| `facade.test.ts` | `createOffline(false)`: every method except `wipe` leaves `indexedDB.open` uncalled and `fullSync` makes no API call. `wipe` opens the store only when `offline_owner_id` is set. `createOffline(true)` with a store that throws: no method rejects. |
| `connection.test.ts` | Each outcome's state. Listeners fire on change only. |
| `session.test.ts` | One case per row of 10.1, for installed and for tab. Different user: wiped before the promise resolves. Bundles without an owner: wiped. Sync older than 30 days: wiped. Tab with a matching mirror: store untouched. Tab with no mirror: store never opened. Pending sign-out: unreachable gives `signed_out`, anything else gives `logout_redirect` and clears the flag. `endSession` both ways. `claimAutoSignIn`: true the first time, false within 5 minutes, true after, false when the browser reports no connection. `clearAutoSignIn` resets it. |

*Amended 2026-11-29 (Gate 4).* The table above is the first plan. The suite as built has 14 files: `api`, `authDecision`, `connection`, `facade`, `flags`, `harness`, `install`, `offlineSet`, `pageRules`, `session`, `store`, `sw`, `sync`, `syncSchedule`. `sw.test.ts` loads `src/sw.ts` with a fake Workbox and checks its routing.

No test renders React. The banner, the screens, read-only mode and the install card are checked by hand with the steps in 13.1.

### 13.1 Acceptance mapping

*Amended 2026-11-29 (Gate 4).* The table below is the first plan and its test names are out of date. The mapping as built, one row per criterion with the exact test titles, is in `specs/PWA_DEVICE_CHECKLIST.md` (its last section), next to the manual steps. Criterion 23 is covered in three tested parts (`authDecision.test.ts`: which reasons may sign in; `syncSchedule.test.ts`: the foreground rule; `session.test.ts`: the 5 minute guard); that `auth.tsx` and `OfflineProvider.tsx` pass the right reason is checked by reading and by the reviewers' scratch render of the real providers.

One row per criterion in FDD 10. "Automated" rows run in `npm test`. "Manual" rows are done on a deployed build unless they say local.

| AC | Covered by | Status |
|---|---|---|
| 1 | Install from Chrome on Android and desktop, Add to Home Screen on iOS. Check name and icon. | Manual |
| 2 | Installed app: open once online, close, airplane mode, open. | Manual |
| 3 | As 2, then open a trip never opened on the device. | Manual |
| 4 | `offlineSet.test.ts` (grace period), `sync.test.ts` (removed from the store) | Automated |
| 5 | Installed app offline: look for write controls, Activity, History, invite controls on both pages. | Manual |
| 6 | `sync.test.ts` "stores what the API returned, unchanged". The projection itself is covered in `api/test/services.itineraries.test.ts`, "Viewer list has no confirmationNumber or ticketNumber anywhere, for every type". | Automated |
| 7 | Store: `sync.test.ts` (bundle shape, `SyncApi` has three methods). Cache Storage: DevTools, Application, after a session with edits. | Automated / manual |
| 8 | `sync.test.ts` | Automated |
| 9 | `sync.test.ts` | Automated |
| 10 | `session.test.ts` for both `endSession` results. On a device: sign out online, relaunch offline. Sign out in airplane mode, relaunch online. | Automated / manual |
| 11 | `session.test.ts` | Automated |
| 12 | Installed app, wait out or revoke the Access session, use the banner's Sign in. | Manual |
| 13 | Throttle to a black-hole network (DevTools custom profile or a firewall rule), cold start. Budget: 3 s navigation, 5 s `GET /auth/me`. | Manual |
| 14 | Deploy, launch online, check the footer hash, launch offline. | Manual |
| 15 | Edit a trip and an item. Sign out. Run the account-link flow. | Manual |
| 16 | `session.test.ts` | Automated |
| 17 | `facade.test.ts`, `session.test.ts` | Automated |
| 18 | Browser tab, airplane mode, reload. Can be done locally with the production build under `vite preview` (not `build:offline-dev`, where a failed start shows the dev login). | Manual |
| 19 | `session.test.ts` for the logic. On desktop Chrome with the app installed: sign out in a tab, then open the app offline. | Automated / manual |
| 20 | Tab on Chrome and on iOS Safari. Dismiss, reload. Open the installed app. | Manual |
| 21 | First launch of the installed app online, then Account, Offline section. | Manual |
| 22 | End the session without signing out in the app (Access dashboard, revoke the user's sessions, or delete the `CF_Authorization` cookie in desktop DevTools). Open the installed app with a connection. It goes to the login without a tap and comes back to the same page. | Manual |
| 23 | `session.test.ts` for `claimAutoSignIn`. Which reasons may go to sign-in is the table in 10.4, checked by reading `auth.tsx` and `OfflineProvider.tsx` in review. | Automated / review |
| 24 | As 22, and close the login. Then return to the app after 15 minutes with the session still expired. Check the banner, the saved trips, and that no second redirect follows within 5 minutes. | Manual |

## 14. Rollout

The phases follow FDD 9.

| Phase | Contents | Sections |
|---|---|---|
| 0 | Prerequisite, not part of this build: the hosting change (`specs/DEVICE_SESSION_TDD.md` 4), deployed, with the Access application narrowed to the API | |
| 1 | Verify FDD 11 on devices. Production is the only environment with Access in front of the API, so this runs against production once phase 2 is deployed. | |
| 2 | Dependencies, icons, Vite config, TypeScript projects, worker, registration, `index.html`, font, `_headers`. `ApiError` and `connection.ts`. `OfflineScreen` and `SignInScreen` in `ProtectedRoute`, chosen by the connection state alone. The test runner with `api.test.ts` and `connection.test.ts`. | 2, 4, 5, 9, part of 11.2, 13 |
| 3 | `env`, `flags`, `store`, `offlineSet`, `sync`, the facade, `session`, `AuthProvider` with `status`, `OfflineProvider`, with their tests | 6 to 8, 10, 11.1 |
| 4 | Banner, the remaining screens and route gates, Dashboard, trip page, Account offline rendering | 11.2 to 11.5 |
| 5 | `install.ts`, `InstallCard`, `OfflineSection`, README | 11.5, 11.6 |

- Phase 2 can deploy alone. The app becomes installable, and without a connection it opens to the offline screen in place of a browser error page. Nothing is stored yet.
- Phases 3 and 4 deploy together (FDD 9).
- **Kill switch.** If the worker misbehaves in production, deploy with `selfDestroying: true` in the plugin options. The plugin then emits a worker that unregisters itself and deletes its caches. Browsers fetch `/sw.js` outside the worker's control, so every client picks it up on its next load. The self-destroying worker reloads each window it controls once (`client.navigate`), so unsaved form input in an open window is lost: the one exception to "no page is reloaded". Never deploy a build with no `sw.js` at all: the SPA fallback would answer `/sw.js` with HTML and old workers would stay.
- **README.** A section on installing the app, what works offline, and the operator notes from FDD 8.

## 15. Open Items

1. **After sign-out in the installed app.** Decided 2026-11-28: sign-out keeps the full navigation. Step 2 of sign-out navigates to the Access logout page, which is outside the app's scope. What a standalone window shows there, and how the user gets back, differs by platform and is looked at during the device checks. Should it strand the user, the alternative is the pattern the account-link flow already uses: `fetch` the logout URL, then `location.replace("/")`. That alternative has a catch. Cloudflare's two logout URLs differ in which domain's cookie they delete, and a background request may clear only the application cookie and leave the session on the team domain. "Sign in" would then let the next person in without credentials. Before switching, confirm on each platform that sign-in after a fetch-based sign-out asks for credentials. Check with FDD 11.1.

   *Amended 2026-11-30 (device checklist)*. **Closed for the account-link flow.** The link flow no longer uses the `fetch` pattern. `Account.tsx` ends the session with a top-level navigation to `/cdn-cgi/access/logout?returnTo=<origin>/api/auth/link/<token>` after emptying the device, because only a top-level request carried the team-domain cookie on all three platforms in the device run (`specs/PWA_DEVICE_RESULTS.md`, F2). Whether the login then asks for credentials is a step of the device checklist (IP-44, AN-43, DT-48), still to be run on the deployed host. Sign-out itself keeps the full navigation, as decided.
2. **Font subsets.** All seven Inter subsets are precached (218 kB). Limiting the precache to `latin` and `latin-ext` with `globIgnores` would save 85 kB and leave other scripts to the system font offline.
3. **Tests in CI.** `deploy-web.yml` does not run tests, and neither does the API's deploy workflow. A `npm test` step before the build is cheap to add once the suite exists.
4. **Icon source.** The 512 px icons are a slight upscale of a 366 px logo (4.1).
5. **Shorter session for sensitive areas. Considered, not adopted.** A second Access application for `/admin` and `/api/admin/*` with a short session looked like a cheap step-up. Three things count against it. Access issues a new application session without a login whenever the global session is still valid, so the short session forces a real login only if the global session is kept short too. The API verifies the Access token against a fixed list of audiences (`CF_ACCESS_AUDIENCE`, `CF_ACCESS_INVITE_AUDIENCE`), so a third application means an API change, and this feature has none. And an Access redirect on an admin request would have to be kept from moving the whole app to `signin_needed` (section 5). The API already checks the admin role on every request.
6. **Staying signed in on the installed app** is specified apart, in `specs/DEVICE_SESSION_FDD.md` and `specs/DEVICE_SESSION_TDD.md`. Its first step, the hosting change, is assumed by this document and is made before this build.
