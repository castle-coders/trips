# Device checklist results

Results of [`PWA_DEVICE_CHECKLIST.md`](PWA_DEVICE_CHECKLIST.md) for build `v35d079e` (`main` at #47), run on 2026-11-29 on an iPhone simulator, an Android emulator and desktop Chrome. Step ids, step wording and the acceptance mapping are the checklist's. As in the checklist, "FDD 10 24" means acceptance criterion 24 of `PWA_FDD.md` section 10. `live` is the app's connection state when the last API call got an answer (FDD 5.4).

The run used a **local replica of the deployed build**, not `<host>`, because the hostname, the test sign-ins and Zero Trust access are not in the repository. The replica serves the same files as the Pages deployment of `35d079e`, byte for byte. It runs the real API Worker and puts a stand-in for Cloudflare Access in front of `/api/*` (see [How the run was done](#how-the-run-was-done)). Most of the checks that need no sign-in were then run on `<host>` itself, build `v46a8a08` (see [Deployed host](#deployed-host)). What still needs `<host>` is listed under [Still to run on the deployed host](#still-to-run-on-the-deployed-host).

## Summary

| Section | Steps | Pass | Partial | Fail |
|---|---|---|---|---|
| Before you start (PRE) | 4 | 4 | 0 | 0 |
| Operator checks (OP), on `<host>` | 2 | 1 | 0 | 1 |
| iPhone (IP) | 47 | 43 | 3 | 1 |
| Android (AN) | 46 | 43 | 2 | 1 |
| Desktop Chrome (DT) | 51 | 44 | 5 | 2 |
| **Total** | **150** | **135** | **10** | **5** |

- On the replica, the paths that matter most work as the FDD says, on all three platforms:
  - install, with no question and no switch;
  - the first sync;
  - a cold start in airplane mode that opens on the saved trips;
  - read-only pages with no write controls;
  - a Viewer's copy with no confirmation or ticket numbers;
  - removal and downgrade reaching the device at the next sync;
  - sign-out emptying the device, online and offline;
  - the stored contents;
  - recovery without a tap;
  - the account-link wipe;
  - the update path.
- There are **nine product findings**, [F1](#f1-backing-out-of-the-login-after-more-than-5-minutes-sends-the-app-straight-back-to-it) to [F9](#f9-iphone-safaris-tracking-prevention-can-delete-the-record-of-the-automatic-sign-in).
  - **F1** is the one to act on first. A user who stays on the Access login for more than 5 minutes (for example, waiting for a one-time PIN) and then backs out lands on the login again, which goes against FDD 10 24. It happened on all three platforms, on the replica and on `<host>` with the real Access login, after 6 and after 16 minutes on the login.
  - **F2** needs a check on `<host>`: the account-link flow may never let the user enter the other email.
  - **F8** is a Cloudflare setting on `<host>`: Web Analytics injects a script into the pages browsers load, which the README forbids (OP-02 fails).
  - **F9:** in Safari on the iPhone, tracking prevention once deleted the record of the automatic sign-in 1.9 s after it was made, on a first visit to `<host>`, so backing out went straight back to the login. Three later first visits did not repeat it, but they ran under different conditions.
  - **F3 to F7** are low severity: the offline screen after an explicit sign-out, a tab keeping its live page when the connection drops, a stale banner on iOS after the link flow, a "Loading..." flash when the connection returns, and Activity labels such as "Restaurant Restaurant".
- **The table's rows are the replica run's, except the OP rows**, which by definition check `<host>`. The `<host>` results of the other steps are under [Deployed host](#deployed-host); there IP-40 also failed once (F9).
- **The five failed steps** in the table come from F3 (DT-03), F4 (IP-27, AN-26, DT-30) and F8 (OP-02, on `<host>`). F4 is a disagreement between the FDD and the TDD. F3 is the code departing on purpose from the FDD, the TDD and the README, by a Gate 3 decision recorded only in `PWA_SWARM_LOG.md`. Neither shows trips or a browser error page, and each has a proposed resolution. F8 needs a Cloudflare setting changed, which was not done here.
- **Six of the ten partial steps** (IP-35, AN-34, DT-38 and IP-39, AN-38, DT-42) come from step wording that a product built to the spec cannot meet (C1, C2). IP-24 is partial because the Simulator's own launch time makes the 10-second limit impossible to judge (C5). The other three are DT-04 (F3), DT-16 (desktop fullscreen) and DT-43 (C8). [Checklist corrections](#checklist-corrections) C1 to C9 propose new wording for these and a few other steps.
- **FDD 10 acceptance criteria.** 21 of 24 are met as far as a local run can show, some by the tests alone (4, 9, 11, 16, 23). Criterion 13 is met on Android and desktop and still open for the iPhone, 18 is met except after an explicit sign-out (F3), and 24 is not met in the F1 case, on the replica and on `<host>`. See [Acceptance mapping](#acceptance-mapping).
- **On `<host>`**, with no sign-in (build `v46a8a08`):
  - F1 and C6 happen with the real Access login.
  - The precached shell works offline after Pages' `/index.html` redirect.
  - OP-01 passes and OP-02 fails (F8).
  - In Safari, IP-40 failed once (F9).

  The steps that need a session (F2, sign-in and sign-out) are still to do: each sign-in needs a person to type a one-time code. See [Deployed host](#deployed-host).
- The automated suites pass at this commit: `web` 15 files with 794 tests, and `api` 39 files with 1134 tests.

## How the run was done

### Devices

| | Device | Browser and app | Automation |
|---|---|---|---|
| iPhone | iOS 27.2 Simulator, iPhone 17 (a device created for the run) | Safari, then the Home Screen web app | Appium XCUITest: real taps in Safari, the share sheet, the Home Screen, the App Switcher and the web app. Page text, JavaScript and storage through the Web Inspector protocol. |
| Android | Android 17 (API 37) emulator, Google Play image (an AVD created for the run) | Chrome 145.0.7632.218, then the installed app | adb and uiautomator for native UI (install dialog, launcher, Recents). Chrome DevTools protocol over adb for page text, JavaScript and storage. |
| Desktop | Chrome 158.0.8127.38 on macOS 27.2, separate profile | A tab, then the installed app window | Chrome DevTools protocol. Chrome's UI DevTools for the native install dialog and the window title. |

### The local replica

Each device had its own stack:

- **Web app.** The production build of `35d079e` (`npm run build`, 16 precache entries), served the way Cloudflare Pages serves it: `_headers`, the single-page fallback, and `/index.html` answered with `308` to `/`. All 19 files are byte-identical to what the Pages deployment of `35d079e` serves (compared against `trips-web-cm1.pages.dev`).
- **API.** The real Worker in `wrangler dev`, on its own local D1 database with the migrations applied and the test data below. It runs with `DEV_MODE`, in which the Worker takes the user from an `X-Dev-User-Email` header that the stand-in sets after its login, instead of verifying an Access JWT. The Worker's JWT check is the one part of the server path this run did not exercise.
- **Access stand-in, in front of `/api/*`.**
  - A request without a valid `CF_Authorization` cookie gets `302` to a login page on another origin (`127.0.0.1`, standing in for `<team>.cloudflareaccess.com`). A `fetch()` with `redirect: "manual"` therefore sees the same opaque redirect as with Access.
  - The login page asks for an email and a one-time code. While a team-domain session exists, a later login returns without the form.
  - `/cdn-cgi/access/logout` on the app origin ends the app session and redirects to the login origin's logout, which ends the team-domain session when its cookie comes with the request, then honours `returnTo`.
  - `/api/auth/invite/*` and `/api/auth/link*` admit any email; the rest of `/api/*` admits only known users.
  - Cookies last 24 hours, like Access cookies.
  - Revoking a user ends their app and team-domain sessions.
- **Network.** Each stack's app and login origins can go `offline` (connections refused) or into a `blackhole` (connections accepted and never answered), one device at a time.
- **Second deploy.** `v71333c8` is the same tree plus a one-line comment in `web/src/main.tsx`, built locally and never pushed. No production deploy was made for this run.

`localhost` is a secure context on all three platforms, so the service worker and install work over `http`. The Android emulator reaches its stack through `adb reverse`.

### What stands in for what

| The checklist says | iPhone | Android | Desktop |
|---|---|---|---|
| Airplane mode, or network off | The stack goes offline. The Simulator has no airplane mode and shares the Mac's network, so `navigator.onLine` stays true and no `offline` event fires. IP-25, IP-27, IP-34 and IP-39 dispatched one where the step relies on the browser noticing. | Airplane mode on, and the stack goes offline (airplane mode does not cut `adb reverse`). | DevTools offline emulation for every page and the service worker, and the stack goes offline. |
| A network that accepts connections and never answers | The stack's black-hole mode | Same | Same |
| Revoke the session in Cloudflare Zero Trust | The stand-in revokes the user's app and team-domain sessions | Same | Same |
| A new deploy | The stack switches from `v35d079e` to `v71333c8` | Same | Same |
| An Owner acting on another device | API calls as `owner@trips.test` | Same | Same |
| Safari Web Inspector, or DevTools Application | The Web Inspector protocol | Chrome DevTools protocol over adb | Chrome DevTools protocol |
| Open an address in the installed app | Navigation inside the app: iOS opens outside links in Safari | Navigation inside the app window: a shortcut does not capture links | `PWA.launch` with the path, or navigation in the window |

### Test data

**Accounts.**
- `owner@trips.test`: global admin, and Owner of every seeded trip.
- `viewer@trips.test`: Viewer on "Lisbon getaway" and "Boston food tour", Editor on "Kyoto in winter" (for the downgrade step) and Viewer on "Denver ski weekend" (for the removal step).
- `empty@trips.test`: no trips.
- `other@trips.test`: the different user.

**Trips.**
- One current trip, ending in 13 days, with confirmation numbers, ticket numbers and a license plate.
- Two upcoming trips.
- One trip with no dates.
- One trip that ended yesterday, and one that ended 15 days ago.

Each device also added a "Never-opened trip" through the API before its first "Sync now".

### Process

- **Running the steps.** On each device the steps ran in order, by three agents in turn with written handoffs. Each step was recorded with what was seen and with evidence: screen text, screenshots, request logs, and in-page recorders for states that last only milliseconds.
- **Review and triage.**
  - An independent reviewer then checked each device's results against the evidence.
  - Every failure and weak pass was traced to the FDD, the TDD and the code, and a second reviewer challenged each of those analyses.
  - The statuses below are the final ones. Ten differ from the runners' own records: IP-24, IP-35, AN-34 and DT-38 (fail to partial), IP-27 and AN-26 (pass to fail), IP-39, AN-38 and DT-42 (pass to partial), and IP-44 (partial to pass, from its supplementary run). After the deployed-host run, DT-43 was changed from pass to partial (C8).
- **Supplementary runs.** After the main run:
  - IP-44 and AN-43 were repeated with the team-domain session ended first, so that the link login shows its form, as DT-48 did.
  - The F1 test ran on all three devices.

  Desktop rows marked "(supplementary run)" (DT-33, DT-37, DT-42, DT-48) are extra runs made during the main run.
- **Evidence.** About 2,400 files, kept outside the repository.

## Findings

### F1. Backing out of the login after more than 5 minutes sends the app straight back to it

**Severity:** medium. **Seen on:** all three platforms: in a supplementary test on the replica, and on `<host>` with the real Access login (see "On `<host>`" below).

**What happened.**
1. With an expired session, the installed app was opened with a connection. It went to the Access login by itself (FDD 10 22).
2. It stayed on the login for over 6 minutes (about 6 min 18 s after the automatic attempt), then backed out (iPhone: Close; Android: the X at the top of the login; desktop: history back in the app window, as in DT-41).
3. Within 3 seconds of backing out (0.1 s on desktop) the app requested `/api/auth/me` (302) and `/api/auth/login?next=%2F` again, and was back on the login.

By the code, a second back-out right away does show the banner, because the new attempt is then less than 5 minutes old. On `<host>`, where nothing was saved, a second back-out showed the "Signed out" screen and stayed (see below).

FDD 10 24 and FDD 5.7 (`PWA_FDD.md:390`, `:252`) say a back-out shows the "Signed out" banner with the saved trips, with no further attempt. IP-38, AN-37 and DT-41 passed because they backed out within seconds.

**Cause.**
- The automatic sign-in navigates while the status is still `loading` (`web/src/lib/auth.tsx:211-213`).
- The page that the back-out returns to re-checks with the reason `start` (`auth.tsx:335`).
- `claimAutoSignIn` allows a new attempt once the last one is 5 minutes old (`web/src/lib/offline/session.ts:268-282`), so the page goes to the login again.

TDD 10.4 (`PWA_TDD.md:784`) recognises a back-out only through that 5-minute gap. The FDD sets no time limit.

**On `<host>`.** The same happened on all three devices with the real Access login (nothing saved, so the screen is "Signed out"). The app went back to the login after about 6 and about 16 minutes on it:

| Device (installed app) | Back-out | After 6 min, new attempt | After 16 min, new attempt | How the page came back after 16 min |
|---|---|---|---|---|
| iPhone | Close | 0.44 s after the tap | 0.37 s | the same document (not determined further) |
| Android | the X above the login | 0.23 s | 0.5 s | a reload, navigation type `back_forward`: Chrome reported "bfcache not used: Timeout". The mount's `fetchMe("start")` made the new attempt (inferred from the events and the code). |
| Desktop | history back (6 min), the window's X (16 min) | 0.15 s | 0.16 s | a new navigation to `/`, type `navigate`. The mount's start check made the new attempt. |

Each time, a second back-out at once showed "Signed out", which stayed. A back-out a few seconds after the attempt stayed on "Signed out" too (the IP-38, AN-37 and DT-41 pattern).

**Resolution.** Decide which document holds:
- **If the FDD holds,** treat a return to the app's own page that is still `loading` from an automatic attempt as a back-out. For example, the `pageshow` re-check and a mount with navigation type `back_forward` would use a reason that cannot sign in. Fresh launches keep the 5-minute rule. A back-out after 15 minutes or more on the login also runs the foreground check (`OfflineProvider.tsx:297-331`), which can sign in again, so the fix must cover that path too.
- **Otherwise,** say in FDD 10 24, FDD 5.7 and the README that a back-out is honoured for 5 minutes.

Either way, add a checklist step: wait 6 minutes on the automatic login, then back out.

On `<host>`, after 16 minutes, the page came back three ways:
- **iPhone:** the same document.
- **Android:** Chrome reloaded it, with navigation type `back_forward`.
- **Desktop:** the window's X made a new navigation of type `navigate`. Why is not known. That launch's automatic sign-in had started before its page finished loading, a few minutes after the run cleared Chrome's HTTP cache, and that may have replaced the page's history entry. It was seen once.

A fix keyed only on `pageshow` would miss the Android and desktop returns. One that also covers a mount of type `back_forward` would catch Android's, but not desktop's.

A mark set with the automatic attempt and kept per window should cover all three routes (not tried). sessionStorage, for example, survives navigations in the same window and ends when the window closes, so a fresh launch keeps the 5-minute rule. Whether Safari's tracking prevention (F9) also clears it is not known.

### F2. The account-link flow may never ask for the other email

**Severity:** medium if it happens on `<host>`. **Seen on:** all three devices with the stand-in. Production behaviour is not known yet. The `fetch()` logout predates the offline work (783cd39, 2026-03-28); #47 only added the wipe before it.

**What the flow does.** "Link another email" on the Account page:
1. empties the device;
2. ends the session with `fetch("/cdn-cgi/access/logout")`;
3. navigates to `/api/auth/link/<token>` (`web/src/pages/Account.tsx:163-190`).

**What happened with the stand-in.**
- The fetch's first hop ended the app session.
- Its redirect to the team domain is a cross-site subresource request, which carries no `SameSite=Lax` cookie, so the team-domain session survived.
- The link login then returned at once as the same user, and the Worker answered "Already Linked" ("This link token belongs to your own account. No action needed.").
- The Account page promises "You'll be signed out and asked to sign in with the email you want to link." (`Account.tsx:417`).

TDD 15, Open Item 1 (`PWA_TDD.md:1019`) already warns that a background request may clear only the application cookie.

**Effect on the steps.** IP-43/44, AN-42/43 and DT-47/48 pass. The flow reaches `/api/auth/link/<token>`, and the saved trips are gone before the login shows (checked with the team-domain session ended first). The flow also fails closed: no other user's data is involved, and an automatic sign-in restores the same user.

**Check on `<host>`, on each platform.** Start "Link another email" and see whether the Access login asks for credentials. If it signs in at once as the same user, replace the fetch with a top-level navigation to `/cdn-cgi/access/logout?returnTo=<origin>/api/auth/link/<token>`, keeping `await endForLink()` before it. A top-level navigation is the request type that carried the team-domain cookie on all three platforms here.

### F3. After an explicit sign-out, an offline tab shows "Signed out", not "You're offline"

**Severity:** low. **Steps:** DT-03 (fail), DT-04 (partial).

**What happened.** DT-03 signs out in a tab, goes offline and opens the site in a new tab. The tab showed "Signed out" ("You have signed out of Trips.") with Sign in and Retry, no trips and no browser error page.

**What the documents say.** These all give the offline screen for an unreachable start in a tab:
- FDD 10 18 and the FDD 5.7 table (`PWA_FDD.md:384`, `:243`);
- the TDD's start table (`PWA_TDD.md:678`);
- the README ("In a tab with no connection, the app shows the "You're offline" screen").

**What the code does.** It returns `signed_out` for an unreachable start when a sign-out is recorded and nothing is saved (`web/src/lib/offline/session.ts:217-223`). This was a Gate 3 decision, written down only in `PWA_SWARM_LOG.md:140`. Without a sign-out first, the offline screen shows (IP-29, AN-28, DT-32 pass).

**Resolution.** Either:
- keep the code, write the rule into FDD 5.7, FDD 10 18, TDD 10.1 (the start table, `PWA_TDD.md:678`) and 11.7, and the README, and reword DT-03 to expect "Signed out" and DT-04 to expect it to stay there after Retry; or
- make an unreachable start return `offline` (`session.ts:223`), and keep `signed_out` for later checks so that other windows still drop a signed-out user.

By the code (not tried in this run), Sign in on that screen without a connection does not leave the page: it checks the session, finds no connection and shows "Could not sign in yet. Check your connection and try again." (`web/src/lib/auth.tsx:280-285`, `web/src/components/ConnectionScreens.tsx:106`).

### F4. A tab keeps its live page when the connection drops

**Severity:** low. **Steps:** IP-27, AN-26, DT-30 (fail).

**What happened.**
1. A browser tab was on the live Dashboard, and the connection was cut.
2. The banner "Offline. Trips are saved only in the installed app." with Retry appeared, and the page became read-only ("+ New Trip" went away).
3. After Retry (and, on desktop, 31 seconds later) the Dashboard still listed the trips it had loaded.

"A connection is needed to load your trips." shows only on a Dashboard opened while offline, for example after opening a trip and going back. By the code, a trip page that is already open when the connection drops keeps its trip the same way (`notLiveView`, `pageRules.ts:112`). The runs opened trips only after the drop, and those said "A connection is needed to open this trip."

**What the documents say.**
- FDD 5.4 and 5.5 (`PWA_FDD.md:175`, `:182`): every tab page outside `live` shows the connection-needed line.
- TDD 10.2 and 11.7 (`PWA_TDD.md:733`, `:927`): a page that already shows live data keeps it, read-only.

The code follows the TDD (`web/src/pages/Dashboard.tsx:163-167`, and `notLiveView` in `pageRules.ts`). Nothing is written to storage, so criterion 17 holds.

**Resolution.** Either:
- amend FDD 5.4 and 5.5, and the three steps, to the TDD's rule: the Dashboard keeps the trips it showed, read-only; a trip opened from it says "A connection is needed to open this trip."; back on the Dashboard, "A connection is needed to load your trips." shows; or
- keep the list and add the connection-needed line above it, which satisfies both documents.

Neither document requires removing the list, which would empty the tab on every false offline for up to 30 seconds.

### F5. iPhone: after backing out of the account-link login, the banner claims saved trips that are gone

**Severity:** low. **Seen in:** the IP-44 supplementary run, reproduced twice.

**What happened.**
1. The link flow emptied the device.
2. Close on the link login brought back the earlier Dashboard page from the back/forward cache.
3. Its banner read "Signed out. Showing trips saved Nov 29 at 7:27 PM.", while the same page said "0 trips" and "No trips are saved on this device.", and IndexedDB and localStorage were empty.

Android, which loads a fresh document on return, and desktop both showed "Signed out." correctly.

**Cause.**
- The provider re-reads the store only when the user, the auth status or the sign-out state changes (`web/src/lib/offline/OfflineProvider.tsx:272-278`).
- A page restored from the cache only re-checks the session (`auth.tsx:324-336`).
- The expiry keeps the same user and status, so the trip count from before the wipe stays.

**Fix.** On `pageshow` with `persisted`, also re-read the store by calling the provider's `refresh()` (`OfflineProvider.tsx:82-100`). A session check alone, which is all the `storage` listener at `:368-377` does, leaves the old count.

### F6. Returning to live flashes "Loading..." over the saved list

**Severity:** low. **Steps:** IP-20, IP-21, IP-23, AN-19, AN-20, AN-22, DT-24, DT-26 (all pass).

**What happened.** When the connection returns, the saved Dashboard list, or the Account page's offline view, is replaced by "Loading..." until the live answer arrives. It lasted 6 to 20 ms on the replica, and in AN-22 the Account page then showed "Failed to load account" for 2.1 s, inside its 15-second reload gap. Through Access it would last a round trip, and longer on a slow link.

**What the documents say.** TDD 11.7 (`PWA_TDD.md:927`): "A background reload does not blank a visible list." `Dashboard.tsx:114-115` treats only a live list as a background reload.

**Fix.**
- Also reload in the background when a saved list of this user is on screen.
- Show "+ New Trip" only with live data (`source !== "saved"`). In AN-20 it appeared beside the saved list for about 10 ms.

### F7. Activity calls a restaurant "Restaurant Restaurant"

**Severity:** low. **Steps:** IP-45 and AN-44 (pass); DT-49 edited a Lodging, which is labelled correctly. This is not part of the offline work: it belongs to audit history (#39).

**What happened.** An edited restaurant shows in Activity as "Olive Owner changed Restaurant Restaurant".

**Cause.**
- The audit label takes `name`, `title` or `vendor` from the item (`api/src/services/audit.ts:193-196`).
- A Restaurant stores `restaurantName`, so the label falls back to the type.
- The web then adds the type again (`web/src/lib/auditText.ts:418`).
- By the same code, Rail, Car and Transport items are labelled with their type.

**Fix.**
- Give `itineraryLabel` a label per type, as the itinerary timeline does.
- Update AUDIT_TDD's label table.
- In `auditText.ts`, skip the label when it equals the noun. Stored events then read "changed Restaurant" instead of "Restaurant Restaurant", though they still do not name the item.

### F8. Cloudflare injects its Web Analytics script into the pages on the deployed host

**Severity:** low. **Seen on:** `<host>`, all three devices. **Step:** OP-02 (fail).

**What happened.**
- A page that a browser loads from the network carries a second script tag, which is not in the build: `<script type="module" src="https://static.cloudflareinsights.com/beacon.min.js/…" integrity="…" data-cf-beacon='{…,"spa":2}' crossorigin="anonymous">`. The page is 989 bytes; the build's `index.html` is 622.
- It was there in `/` and `/trips/x` loaded as browser navigations with the worker bypassed, and in the network-served pages on desktop and Android. Loads that ran the script then sent `POST /cdn-cgi/rum`. On the iPhone, Safari's tracking-prevention database lists a `cloudflareinsights.com` script under the site.
- curl gets no injected script, so a check with curl alone passes.
- The precached `index.html` is the build's: byte for byte on desktop, and 622 bytes with only the app's own script tag on Android. Pages served offline carry no beacon. Online navigations, which the worker sends to the network first, do.

**Why it matters.**
- The README's Cloudflare notes say nothing may touch the public files, naming "injected analytics".
- The script is third-party code running on the origin that holds the saved trips.
- Its setting `"spa":2` suggests that it also reports page changes inside the app, whose addresses include trip ids. This was not checked: no request body was captured.

**Cause.** Most likely Cloudflare Web Analytics with automatic setup, turned on for the zone or for the Pages project. This is inferred: the Cloudflare dashboard was not opened. The script is not in the repository.

**Resolution.** In the Cloudflare dashboard, turn off Web Analytics, or its automatic setup, for `<host>`. Then repeat OP-02 in a browser (C9).

### F9. iPhone Safari's tracking prevention can delete the record of the automatic sign-in

**Severity:** low. **Seen on:** `<host>`, iPhone Safari, in 1 of 4 first visits. **Step:** IP-40 on `<host>` (fail).

**What happened.**
- On a first visit, the app made its automatic attempt and stored the time in `offline_auto_signin_at`.
- 1.9 s later, while the tab moved to the team-domain login, Safari's network process ran a tracking-prevention deletion of script-written storage for the site and for the team domain. The device log shows `deleteAndRestrictWebsiteDataForRegistrableDomains` with "3 domainsToDeleteAllScriptWrittenStorageFor". The record was gone.
- Backing out 85 s later found no record, so the app made a new attempt at once and was back on the login. A second back-out showed "Signed out"; the new record had survived.
- Three later first visits ran no deletion. The record survived, and backing out after 4 s and after 40 s showed "Signed out", which stayed. Those visits did not repeat the first one's conditions: to clear the site, each ran Safari's Clear History (all), which also emptied tracking prevention's data. Before the first visit, that data still held the replica run's sites.
- The installed app's own tracking prevention removed nothing.

**Why it matters.**
- The 5-minute guard is kept only in localStorage.
- Safari deleted it within seconds once, on a first visit to a site the person had never tapped. When Safari does this was not established.
- A person who backs out then to read the page, or to add it to the Home Screen, is sent back to the login. IP-03 needs the app's page, not the login.

**Resolution.** Decide with F1. A guard that does not rest on the stored time alone avoids this. Check that whatever holds the guard survives this deletion.

## Checklist corrections

For each of these, the step needs new wording or a note. Except for C9, the product does what its spec says (for C5, as far as can be judged here). C9 is about how OP-02 checks; the failure itself is F8.

### C1. IP-35, AN-34, DT-38: the app checks nothing while live

**What happened.** After the revocation, the idle live trip page made no request until the next user action: 76 s on the iPhone, 107 s on Android and 51 s on desktop (with idle watches of 30 and 35 s). No banner appeared, and there was no Retry: Retry exists only on the banner.

**Why.**
- FDD 5.4 runs the 30-second probe only outside `live` (`PWA_FDD.md:176`; `OfflineProvider.tsx:337-339`).
- FDD 5.7 learns of an expiry from the next API answer.
- FDD 10 12 sets no time.

**What the next request showed.** Expanding Activity made a request. That brought "Signed out. Showing trips saved {time}." with Sign in, and the trip stayed readable. Sign in returned to the same trip (IP-36, AN-35, DT-39 pass).

**Proposed wording.** "...revoke the session. The app does not check the session while it is live: expand the trip's Activity section. See: The banner reads ... and the app does not leave the page by itself in the next 30 seconds."

### C2. IP-39, AN-38, DT-42: "at most once in 5 minutes" cannot be tested as written

**Why.** A second 15-minute background cannot fit in 5 minutes. A shorter one never reaches the sign-in decision, because the foreground check needs 15 minutes away (`web/src/lib/offline/syncSchedule.ts:85`).

**What was seen.** The first return did go to the login once, and toggling the connection never signed in.

**Proposed wording.**
- After the first return and the back-out, close the app and open it again within 5 minutes of that attempt. See: no login, and the banner with the saved trips.
- After 5 minutes, turn the connection off and on twice. See: no sign-in.

AN-37's relaunch and DT-42's supplementary restart already show this.

**FDD note.** A successful sign-in resets the 5-minute window (TDD 10.4). FDD 10 23 could add "unless a sign-in succeeded in between".

### C3. IP-25, AN-24, DT-28: only airplane mode brings the banner over an open form

**Why.** The step says "Cut the connection (as in the previous step, or turn on airplane mode)". On a network that never answers, an idle form makes no request, and the app probes only outside `live`, so no banner would come. No runner used that option. On the iPhone, a cut that fired no `offline` event (the Simulator fires none) left the open form with no banner for 46.8 s, for the same reason.

**Proposed wording.** Drop the "as in the previous step" option and keep "turn on airplane mode" (DT-28: "turn off wi-fi and unplug any network cable"). On the Simulator the step used a dispatched `offline` event; on a real iPhone, check that WebKit fires one in the installed app.

### C4. IP-11, AN-10, DT-13: "Retrying..." lasts milliseconds offline

**Why.** With no connection the check fails at once, so "Retrying..." showed for 5 to 104 ms on the iPhone, about 20 to 30 ms on Android and about 14 ms on desktop.

**Proposed wording.** Describe what a person can see: the banner and the saved trips stay. Alternatively, check "Retrying..." on the black-hole steps, where it lasts about 5 s.

**Optional product change.** Keep the busy label for at least half a second.

### C5. IP-24, AN-23, DT-27: the 10 seconds include the platform's launch

**What was seen.** The app's own part takes about 8 to 8.5 s on every platform: the service worker's 3-second navigation fallback plus the 5-second read timeout (`web/src/sw.ts`, `web/src/lib/api.ts:42`).
- **Android:** 8.4 and 8.6 s from the icon tap, within 10 s.
- **Desktop:** 8.0 s from the page start and 8.4 s from the launch command, within 10 s.
- **iOS Simulator:** the launch itself took 3.6 to 3.8 s before the page started, so 11.9 to 12.0 s from the tap. Time it on a physical iPhone.

**Proposed wording.** Keep timing from the tap, which is what the user waits for, and also note when the page starts (`performance.timeOrigin`), so that a slow launch can be told apart from the app's own time. The design leaves little margin.

### C6. AN-37: Android's Back at the automatic login closes the app

**What happens.** Chrome skips the page that redirected to the login, so Back closes the installed app's window. Opening the app again within 5 minutes shows the banner and the saved trips. The X at the top of the login returns to the app with the banner.

**Proposed wording.** Name the control in each step: the X in AN-37 and Close in IP-38. For DT-41, name the X in the bar above the login, which returned to the app on `<host>`; the replica run went back through DevTools history. Note the Android Back behaviour next to FDD 10 24 and in the README.

On `<host>`, Android Back at the automatic login closed the installed app again, and its task finished. On desktop, the window's own X above the login returned to the app.

### C7. IP-37, AN-36: "the page it was on"

On the iPhone, and with the Android shortcut used here, a launch always opens the start URL, so "after signing in the app is on the page it was on" can only be checked at `/` for a launch there. A return to a trip page was shown through the banner's Sign in instead (IP-36, AN-35). On desktop, DT-40 launched the app at a trip's address and was back on that trip after signing in.

**Proposed wording.** In IP-37 and AN-36, replace the hint "(open a trip page first if you want to check this: launch from that trip's address)" with "(a launch opens the start page on this platform; the return to a trip page is checked in the previous step)".

### C8. AN-39, DT-43: in a fresh tab, Back may not return to the app

On `<host>`, in a fresh Chrome tab on Android, Back at the automatic login closed the tab. Chrome probably skipped `/`, an entry that navigated away by script without a user gesture; the tab's history was not read. Neither of the other cases tested the back-out itself:
- With an earlier Trips page in the tab, as in the replica run, Back skipped the page that went to the login and restored `/`, which already showed "Signed out".
- Opening the site again within 5 minutes showed "Signed out", but that is not a back-out.

On desktop, both runs went back through DevTools history, which does not apply Chrome's skip. A toolbar Back in a fresh tab was not tried.

**Proposed wording.** Add to AN-39 and DT-43: "In Chrome, Back skips a page that went to the login by itself, so in a fresh tab it may close the tab or leave the site. Record what Back does." IP-38, AN-37 and DT-41 then check the screen after a back-out, in the installed app.

### C9. OP-02: curl does not show the injected script

On `<host>`, Cloudflare injected its Web Analytics script only into the pages it sent to browser navigations (F8). curl, and the worker's precache, got the build's page.

**Proposed wording.** "In a desktop tab, open DevTools, Application, Service Workers, tick 'Bypass for network', reload, and read the document's response in the Network panel. See: ... The page has only the app's own script tag."

## Platform and harness notes

- **Android install over `http`.** Chrome mints no WebAPK for `http://localhost`, so the install produced a Chrome home-screen shortcut: labelled "Trips", opening in a standalone window. Chrome's menu offers "Add to Home screen" rather than "Install app". The shortcut's round icon slightly cuts the tips of the logo's wings. On `<host>` (https), the emulator again got a shortcut, not a WebAPK. Play refused the WebAPK ("WebAPK service unknown_account"); the likely cause is that the emulator has no Google account. Chrome's menu entry was "Add to Home screen", and it opened a dialog titled "Install app". The WebAPK checks need a device with a Google account.
- **Persistent storage (FDD 11 item 4).** `navigator.storage.persisted()` was true in the iOS installed app (Simulator) and false on Android (shortcut) and on desktop Chrome. Physical devices and a WebAPK may answer differently. On `<host>`, the never-signed-in devices answered `false` before the app had asked. The app asks only after a sync, so that is not an answer.
- **Desktop fullscreen (DT-16).** macOS undid native fullscreen for the app window because that window, which belongs to the "Trips" app shim, never became the active window (`document.hasFocus()` stayed false), and the driver cannot activate it without the Accessibility permission. The page still went `standalone`, then `fullscreen`, then `standalone`, with no reload and the trip still in the page. Whether the trip stays on screen while fullscreen is held needs a person to check.
- **Desktop window frame.** There was no screen-recording permission, so the app window's name and icon (DT-06) were read from Chrome's UI tree and from the app shim's icon.
- **IP-40 on the replica (driver artifact).** A first automatic sign-in in Safari requested `/api/auth/login` but never reached the login. The iOS driver's Web Inspector session had paused Safari's cross-site navigation. A later attempt reached the login, and the step passed. This is not a product issue. On `<host>`, IP-40 failed once for another reason (F9).
- **Clocks.** The Android emulator's clock ran about 0.4 s ahead of the Mac's, so ordering on Android uses the device's own timeline.
- **iOS Simulator, clearing one site.** In the one trial that checked, Settings, Safari, Advanced, Website Data, Remove deleted the site's cookies but left its localStorage. Safari's Clear History (all) removed the stored attempt record, together with all website data, history and tracking-prevention data (see F9).
- **Desktop install through DevTools** (deployed run). `PWA.install` left the app's display mode at "browser", so the first launch opened a tab. The run set it to standalone after that first launch, whose automatic attempt it set aside, and before the next.

## Results by step

### Before you start

| Step | Result | What was seen | Notes |
|---|---|---|---|
| PRE-01 | Pass | Accounts on each device's stack: `owner@trips.test` (Admin; Owner of "Lisbon getaway", which ends in 13 days and has confirmation numbers), `viewer@trips.test` (Viewer on Lisbon), `empty@trips.test` (no trips), plus `other@trips.test`. | Seeded on the replica |
| PRE-02 | Pass | Footer "v35d079e". The replica serves the Pages deployment of `35d079e` byte for byte (19 files). Its Access stand-in covers `/api/*` only. | On `<host>` (deployed run): without a session, `/`, `/trips/x` and `/sw.js` answer 200, and `/api/*` redirects to the "Log in to Trips" login, so the "Trips" application covers `/api/*` only. `/invite/*` and `/api/auth/link/*` go to the "Trips - Invites & Linking" login. |
| PRE-03 | Pass | OP-01 and OP-02 run on the replica and on the public Pages deployment, then on `<host>`. | The OP rows below are the `<host>` results |
| PRE-04 | Pass | Second deploy: a local build `v71333c8` (one-line change under `web/`, never pushed). | No production deploy was made for testing |

### Operator checks

| Step | Result | What was seen | Notes |
|---|---|---|---|
| OP-01 | Pass | On `<host>` (build `v46a8a08`), with curl and as browser navigations, `/`, `/trips/x` and `/sw.js` all show `X-Frame-Options: DENY` and `Content-Security-Policy: frame-ancestors 'none'`. `/sw.js` shows `Cache-Control: max-age=14400` with edge status `REVALIDATED`, which the step accepts. The registration's `updateViaCache` is `none`. | On the public Pages deployment and on the replica, `/sw.js` showed `Cache-Control: no-cache`. |
| OP-02 | Fail | On `<host>`, `/index.html` answers `308` to `/`, and the worker is activated with 16 precache entries, none under `/api/`. But the page a browser gets from the network has a script injected by Cloudflare (Web Analytics). | F8, C9. The precached copy is the build's. On the replica, the page source had only the app's own script tag. |

### iPhone

Simulator: iPhone 17, iOS 27.2. Safari, then the Home Screen web app.

| Step | Result | What was seen | Notes |
|---|---|---|---|
| IP-01 | Pass | Signed in as the Owner in Safari, the Dashboard card read "Open your trips without a connection. Install Trips and it keeps your current and upcoming trips on this device.", then "Tap Share, then Add to Home Screen.", with a "Got it" button. | PRE-02: footer "v35d079e". |
| IP-02 | Pass | "Got it" hid the card, and it stayed hidden after a reload. Account's Offline section showed "The installed app keeps your current and upcoming trips on this device." and "Tap Share, then Add to Home Screen."; the page had no "Install app" button. |  |
| IP-03 | Pass | Added via Share > Add to Home Screen. The icon was labelled "Trips" and showed the logo on a light square (mean edge luminance 247/255, no black). It opened in its own app window, and the app's own pages had no Safari bars (standalone). | No-bars check made after the IP-04 sign-in: the first launch opened on the login in iOS's in-app browser, which has its own controls. |
| IP-04 | Pass | Asked to sign in (the app does not share Safari's session). The login opened inside the app window and returned to the app window, not to Safari. After a full close in the App Switcher and a cold relaunch it was still signed in (Dashboard, no login request). | The close did not restart SafariViewService, which hosts the app's web content, so a cookie surviving a process restart was not tested; holds only if real Access sets a persistent cookie. |
| IP-05 | Pass | Cold start with a connection, then a 30 s wait: no install card, no dialog, no switch or checkbox. Account's Offline section showed "5 saved trips on this device." and "Last synced Nov 29 at 5:20 PM." (the sync at that launch). |  |
| IP-06 | Pass | In order: "5 saved trips on this device."; "Last synced Nov 29 at 5:20 PM."; "Storage is persistent: the browser will not clear saved trips on its own."; the "Sync now" button; "Signing out removes the saved trips from this device." |  |
| IP-07 | Pass | Pressed "Sync now": it read "Syncing..." (seen at +0.62 s) and "Sync now" again at +0.73 s. "Last synced Nov 29 at 5:20 PM." changed to "Last synced Nov 29 at 5:22 PM.", and 5 saved trips became 6. | The sixth trip ("Never-opened trip", used in IP-12) was added through the API as the Owner just before the sync. |
| IP-08 | Pass | After about 5 minutes of use: "Storage is persistent: the browser will not clear saved trips on its own." (`navigator.storage.persisted()` returned true in the installed app). | Answer from the iOS 27.2 Simulator; FDD 11 item 4 asks what iOS grants the installed app, so confirm it on a physical iPhone. |
| IP-09 | Pass | Online, all 5 Upcoming cards carried "Available offline"; in Past, Boston food tour did and Chicago conference (not saved) did not. The live Lisbon getaway page had no "Saved" text. Returned with "← Back to Trips". |  |
| IP-10 | Pass | Closed the app, went offline and started it: the Dashboard listed Upcoming (5), with no Access login and no browser error page. The banner read "Offline. Showing trips saved Nov 29 at 5:22 PM." with a Retry button; the time was the last sync. |  |
| IP-11 | Pass | Offline, Retry pressed 4 times: each time the button became "Retrying..." (disabled) and returned to "Retry" after 7, 104, 16 and 5 ms. The banner stayed and the 5 saved trips stayed listed. | see C4. Seen through in-page instrumentation (MutationObserver, frame sampler); painted in only 2 of 4 taps, so by eye at most a flash. |
| IP-12 | Pass | Offline, the never-opened trip showed its header ("Never-opened trip", "Dec 4, 2026 – Dec 8, 2026") with "Saved Nov 29 at 5:22 PM" under the dates, its participant and its full itinerary (Harbor View Inn check-in and check-out, #NOP-4417). | The trip was added through the API as the Owner ("another device") before the IP-07 sync and never opened in the app. |
| IP-13 | Pass | Offline, the Dashboard had no "+ New Trip". Both trip pages had no Edit Trip, Delete Trip, participant or invite controls, pending invite, "+ Add Item", item edit or delete, History buttons or ACTIVITY; tapping an item opened nothing. | Lisbon getaway (which live had a pending invite and Activity entries) was checked as well as the IP-12 trip, against a live baseline taken just before. |
| IP-14 | Pass | Offline, the address of Chicago conference (ended 15 days ago, not saved) loaded the saved shell and showed "This trip isn't saved on this device. Connect to open it." with "← Back to Trips", which led to the Dashboard. No browser error page. | Address opened by navigation inside the app: the app window has no address bar, and outside links open Safari. |
| IP-15 | Pass | Offline, Admin (via its link and its address) and the invite link each showed "You're offline" / "A connection is needed to open this page." with Retry and a "Go to trips" link, which led to the Dashboard. | Addresses opened by navigation inside the app. |
| IP-16 | Pass | Offline, Account's Offline section showed "6 saved trips on this device." and "Last synced Nov 29 at 5:22 PM." with no "Sync now", then "The rest of this page needs a connection."; Profile, Linked Emails and Connected apps were hidden. |  |
| IP-17 | Pass | As the Viewer account, Lisbon getaway showed none of its 4 confirmation numbers or 2 ticket numbers, both online and in its saved copy ("Saved Nov 29 at 5:36 PM") after going offline and a cold restart; none were in the HTML or the saved bundle either. | The parking plate ("B12 · 7ABC123") showed; it is a plate, not a confirmation or ticket number. |
| IP-18 | Pass | Kyoto saved while Editor showed #KIX88Z, ticket 1802233445566 and #RYOKAN-311. After the Owner lowered the account to Viewer, offline Kyoto still showed them (old copy). After "Sync now", offline after a cold start, Kyoto ("Saved Nov 29 at 5:39 PM") showed none. | Owner's change made through the API. An automatic recovery sync had fetched the Viewer copy 9 s before Sync now, so this shows a sync removes the numbers, not that Sync now did. |
| IP-19 | Pass | After the Owner removed the account from Denver ski weekend, "Sync now" took the count from 4 to 3 saved trips. Offline, Denver was gone from the Dashboard and its address showed "This trip isn't saved on this device. Connect to open it." | Owner's removal made through the API; the address was opened by navigation inside the app. |
| IP-20 | Pass | Connection turned on, no tap: 14.8 s later the banner was gone and the Dashboard showed the live list ("Available offline" marks). "Loading..." replaced the saved list for 18 ms during the swap. | see F6. The return came from the app's 30 s probe: the Simulator fires no 'online' event. |
| IP-21 | Pass | Dashboard opened ("Loading...", trips request hanging), connection cut 0.3 s in: 20 ms later the saved trips showed under "Offline. Showing trips saved Nov 29 at 5:43 PM.", still there after 10 s. With the connection back it went live by itself in 13.9 s. | see F6 ("Loading..." for 12 ms on return). "While it is loading" = a network that never answers, then the cut 0.3 s into the load. |
| IP-22 | Pass | Lisbon getaway opened ("Loading..."), connection cut 0.27 s in: 0.79 s later the saved copy ("Saved Nov 29 at 5:44 PM") showed under the offline banner, still there after 10 s. With the connection back it went live by itself in 15.3 s. | "While it loads" = a network that never answers, then the cut. No hung request for the trip was logged, so "while it loads" rests on the "Loading..." screen. |
| IP-23 | Pass | Account opened ("Loading...", requests hanging), connection cut 0.27 s in: 10 ms later its offline form showed (no "Sync now", "The rest of this page needs a connection."), still there after 10 s. With the connection back it recovered by itself in 15.8 s. | see F6 ("Loading..." for 20 ms on return). "While it loads" = a network that never answers, then the cut 0.27 s into the load. |
| IP-24 | Partial | Cold start with a network that accepts connections and never answers: the saved trips and "Offline. Showing trips saved Nov 29 at 5:46 PM." showed 12.0 s and 11.9 s after the icon tap (two runs); 3.6-3.8 s of that passed before the page's navigation started. | The 10 s clause could not be judged on the Simulator; see C5. The app's own part was 8.2 s. |
| IP-25 | Pass | Typed "Draft kept check IP-25" into Edit Trip's Description and cut the connection. After the offline signal: banner, text kept, Save disabled, "No connection. Your changes are kept.". Back online the banner went in 15.8 s and Save stored the change (PUT 200). | see C3. Synthetic offline event: the Simulator fires none, and with the cut alone the open form stayed live for 46.8 s with no banner. |
| IP-26 | Pass | Online, `/trips/<id>` of Lisbon getaway opened the live trip. After a full close, offline and a cold start, the same link loaded the saved shell from the service worker and showed the saved trip ("Saved Nov 29 at 5:52 PM") under the banner. No browser error page. | Deep link = navigation inside the app (iOS opens outside links in Safari). |
| IP-27 | Fail | Safari tab: banner "Offline. Trips are saved only in the installed app."; after Retry the open Dashboard kept its 5 live trips. A trip page said "A connection is needed to open this trip."; only a reopened Dashboard said "A connection is needed to load your trips." | Fail: the open Dashboard never said "A connection is needed to load your trips."; see F4. Synthetic offline event: the Simulator fires none (30 s after the cut alone, nothing changed). |
| IP-28 | Pass | Signed in as the test account with no trips, with a connection (first sync stored 0 trips). Offline after a cold start, the banner read "Offline. No trips are saved on this device." with Retry and the Dashboard said "No trips are saved on this device." |  |
| IP-29 | Pass | After closing the tab and going offline, the site in a new Safari tab showed "You're offline" / "A connection is needed to open Trips." with Retry, served from the service worker. No saved trips (the tab has no IndexedDB) and no browser error page. |  |
| IP-30 | Pass | Connection on and Retry pressed: "Loading..." and then the Owner's live Dashboard within 0.9 s, in the same document (no reload). |  |
| IP-31 | Pass | Online Sign out showed "Signing out...", went through `/cdn-cgi/access/logout` and returned to "Signed out" / "You have signed out of Trips." with Sign in and Retry. It did not go to the login in 60 s (only 30 s session checks); the saved trips were wiped. |  |
| IP-32 | Pass | Sign in on the "Signed out" screen went through `/api/auth/login` to the login form (credentials asked; the logout had ended the team-domain session). After signing in the app landed on the live Dashboard ("My Trips", "5 trips") and synced. |  |
| IP-33 | Pass | Signed out online (store wiped), closed the app, went offline and started it: "Signed out" / "You have signed out of Trips." was on screen from the first sample, 0.31 s after the document started, and stayed for 35 s. No trip at any point. | The first 0.31 s is covered by the empty store, not by a screen sample. |
| IP-34 | Pass | Offline, Sign out showed "Signed out" 2 ms after "Signing out...", with no trip and the store wiped. Back online, the relaunch went to `/cdn-cgi/access/logout` exactly once and ended on "Signed out". No trip at any point; Sign in then asked for credentials. | Synthetic offline event: the Simulator fires none. The app was backgrounded before reconnecting, so "goes to the logout once" was shown for the relaunch only, not with a probe before it. |
| IP-35 | Partial | Live on Lisbon getaway, session revoked: 76 s idle, no request, no banner, and no Retry on a live page. The first in-page read brought "Signed out. Showing trips saved Nov 29 at 6:08 PM." with Sign in at once; the trip stayed readable and the app stayed on the page. | Banner within 30 s or after Retry not seen; see C1. The banner came from an in-page read after the revocation (opening ACTIVITY). |
| IP-36 | Pass | Sign in on the banner went to the login form, with the trip page as the return address. After signing in the app was back on the same Lisbon getaway page, live, after one pass through the login; still on the same address 15 s later. | see C1 (the banner came from IP-35's in-page read). |
| IP-37 | Pass | Revoked with the app closed, 55 min after the last automatic attempt. A cold start with a connection went to the login without a tap. After signing in the app was on `/`, the page the launch had opened. | see C7. Checked only at `/` (also the default); a return to a trip page was shown only through the banner's Sign in in IP-36. |
| IP-38 | Pass | Revoked, waited 300 s, opened the app: the login showed by itself. Going back showed "Signed out. Showing trips saved Nov 29 at 6:14 PM." with Sign in and the saved trips; no return to the login in 50 s. Sign in led to the login. | see F1, C6. Go back = the in-app browser's Close, 8 s after the automatic attempt. |
| IP-39 | Partial | Session expired: the return after about 16 minutes in the background went to the login once. A second return about 40 s after that attempt made only a session check. Two connection toggles switched between the Offline and Signed out banners and never started a sign-in. | "The second, within 5 minutes, does not" was not testable as written: the second background lasted about 20 s, so only a probe ran; see C2. |
| IP-40 | Pass | Safari, session expired, nothing saved: opening the site went to the login by itself; backing out showed "Signed out" / "Sign in to open your trips." with Sign in, unchanged for 30 s. Earlier, an automatic attempt when Safari came forward never loaded the login. | See the IP-40 note under Platform and harness notes. The step's navigation was made after that attempt's 5-minute window; back-out = Safari's toolbar Back. On `<host>` it failed once (F9). |
| IP-41 | Pass | Signing out in Safari ended only Safari's session. The installed app stayed signed in: live Dashboard, 6 saved trips, and a trip opened live on its own session. iOS keeps Safari's and the Home Screen app's storage and cookies separate; each signs in on its own. (On `<host>`, Add to Home Screen did copy one Safari cookie into the app; see To verify, item 1.) |  |
| IP-42 | Pass | Cache Storage: one precache of 16 build files, none under `/api/`. IndexedDB: only `trips` (6 bundles) and `meta` (owner, last sync), no invite, audit or user list. localStorage: only `offline_owner_id`; the other four `offline_*` keys were unset. | Web Inspector = the Simulator's inspector protocol through Appium, cross-checked on disk. |
| IP-43 | Pass | App and tab: sign-in went through `/api/auth/login` and back, sign-out reached `/cdn-cgi/access/logout` and the link flow reached `/api/auth/link/<token>`; none was answered with the app's page. The link login quick-redirected as the same user to "Already Linked". | see F2. Not WebKit-specific: the stand-in's team-domain cookie is SameSite=Lax, and Android and desktop logged the same "no session". The Worker's "Confirm Link" button never appeared. |
| IP-44 | Pass | (supplementary run) With the team-domain session ended first, "Link another email" in the installed app emptied the saved trips (6 to 0 at 03:26:07.031Z) before the login form was served (07.169Z); the form then showed in the app. | see F2, F5. Team-domain session ended by hand first (DT-48 method); in the main run no login showed at all. |
| IP-45 | Pass | Online as the Owner: the title edit, an item edit (Cervejaria Ramiro party size 3 to 4) and a role change (Oscar Other, Editor to Viewer) each saved (PUT 200). Activity listed all three; the item entry read "Olive Owner changed Restaurant Restaurant". | see F7. |
| IP-46 | Pass | After the second deploy, the first launch with a connection ran the new build (footer "v71333c8") and installed the new worker and precache. After a full close, the offline launch also showed "v71333c8", under "Offline. Showing trips saved Nov 29 at 7:02 PM.". |  |
| IP-47 | Pass | Offline, the Past tab listed only Boston food tour (ended Nov 28) with "Older trips need a connection." below it. Back online the app went live by itself in 11 s; Past then listed Chicago conference and Boston food tour, and the line was gone. |  |

### Android

Emulator: Android 17 (API 37), Google Play image, Chrome 145. Chrome, then the installed app.

| Step | Result | What was seen | Notes |
|---|---|---|---|
| AN-01 | Pass | In a signed-in Chrome tab the Dashboard showed the install card with "Install app" and "Not now". Chrome's menu offered "Add to Home screen" as its install entry. Footer "v35d079e" (PRE-02). | Menu clause rests on "Add to Home screen" (no WebAPK on the http origin), which Chrome lists for any site; only a setup run on another origin showed it opens Chrome's install dialog for Trips. On `<host>` it opened a dialog titled "Install app" for Trips (see Deployed host). |
| AN-02 | Pass | "Not now" hid the card at once and it stayed hidden after a reload. Account's Offline section still offered "Install app" (Chrome had a prompt to give). | |
| AN-03 | Pass | Account's "Install app" opened Chrome's install dialog, then the launcher's "Add to home screen". The icon is labelled "Trips"; the logo is masked to a circle with a Chrome badge, both wing tips slightly cut. The app opened in its own standalone window. | A Chrome pinned shortcut, not a WebAPK (http origin). "Not cropped badly" is a judgment: the circle shows about 66% of the icon's width and the badge covers part of the right claw. |
| AN-04 | Pass | After a full close and a start from the icon with a connection, 30 s later there was no install card and Account had no question or switch about saving. Its Offline section read "5 saved trips on this device." and "Last synced Nov 29, 5:21 PM." | |
| AN-05 | Pass | In order: "5 saved trips on this device." / "Last synced Nov 29, 5:21 PM." / "Storage is not persistent: the browser may clear saved trips when space is low." / a "Sync now" button / "Signing out removes the saved trips from this device." | |
| AN-06 | Pass | The button read "Syncing..." at +0.23 s and "Sync now" again at +0.40 s. "Last synced Nov 29, 5:21 PM." became "Last synced Nov 29, 5:22 PM.", and the count went from 5 to 6 saved trips. | The 6th trip had just been added as the Owner through the API (the never-opened trip for AN-11). |
| AN-07 | Pass | "Storage is not persistent: the browser may clear saved trips when space is low." In the installed app, `await navigator.storage.persisted()` returned false. | Read over remote debugging. Pinned shortcut, not a WebAPK: Chrome may answer differently on the https host. |
| AN-08 | Pass | Online, the 5 Upcoming cards and Boston food tour (Past) carried "Available offline"; Chicago conference (not saved) did not. The live Lisbon getaway page had no "Saved" text. Back on the Dashboard the marks were still there. | |
| AN-09 | Pass | After a full close, airplane mode and a start from the icon, the Dashboard opened from the service worker within 1.3 s with the 5 Upcoming trips and "Offline. Showing trips saved Nov 29, 5:22 PM." with Retry. No login, no browser error page. | |
| AN-10 | Pass | Retry read "Retrying..." and then "Retry" again, twice; "Retrying..." lasted about 20-30 ms. The banner "Offline. Showing trips saved Nov 29, 5:22 PM." and the saved trips stayed. | Seen only in the DOM timeline, too brief for the eye or a screenshot; see C4. |
| AN-11 | Pass | Offline, "Never-opened trip" showed its header, "Dec 4, 2026 – Dec 8, 2026" with "Saved Nov 29, 5:22 PM" under it, the participant "Olive Owner (me)" (Owner, after expanding the toggle) and its full itinerary (one Restaurant item, #NVR-4242). | "Sync it from another device" = the Owner created the trip and its item through the API, then Sync now (AN-06). |
| AN-12 | Pass | Offline, the Dashboard had no "+ New Trip". The Never-opened trip and Lisbon getaway pages had no Edit or Delete Trip, participant or invite controls, pending invites (Lisbon has one on the server), "+ Add Item", item edit or delete, History or Activity. | |
| AN-13 | Pass | Offline, the address of Chicago conference (ended 15 days ago, never saved) showed "This trip isn't saved on this device. Connect to open it." and "← Back to Trips", which returned to the Dashboard. No browser error page. | Address opened by a navigation inside the app window (the app has no address bar). |
| AN-14 | Pass | Offline, `/admin` (from the Admin link and by address) and an invite link showed "You're offline", "A connection is needed to open this page.", Retry and "Go to trips", which returned to the Dashboard. No browser error page. | Invite created as the Owner through the API. Addresses opened by navigation inside the app (no intent filters; an outside link would open a tab). |
| AN-15 | Pass | Offline Account: the Offline section showed "6 saved trips on this device.", "Last synced Nov 29, 5:22 PM.", the storage line and the sign-out line, with no button, then "The rest of this page needs a connection." The Sign Out section stayed. | |
| AN-16 | Pass | As the Viewer (after a sign-out and sign-in), Lisbon getaway online and, offline after a full close and restart, its saved copy ("Saved Nov 29, 5:32 PM") showed none of its six confirmation and ticket numbers, on screen, in the DOM or in IndexedDB. | The parking plate "B12 · 7ABC123" showed both times; it is not a confirmation or ticket number. |
| AN-17 | Pass | Offline before the sync, the old Kyoto copy still showed #KIX88Z, #RYOKAN-311 and ticket 1802233445566. Sync now read "Syncing..." then "Sync now" (Last synced 5:34 to 5:35 PM). Offline again, the reopened trip ("Saved Nov 29, 5:35 PM") showed none of them. | Role lowered as the Owner through the API. Reconnecting synced on its own before Sync now, so the old copy was checked offline before reconnecting. |
| AN-18 | Pass | Sync now after the removal took the count from 4 to 3 saved trips. Offline, the Dashboard listed only Lisbon getaway, Kyoto in winter and Boston food tour, and Denver's address showed "This trip isn't saved on this device. Connect to open it." | Removal made as the Owner through the API. Denver's address opened by navigation inside the app. |
| AN-19 | Pass | With the offline Dashboard on screen, turning the connection on (nothing else) removed the banner about 1.3 s later; after about 20 ms of "Loading..." the live list with "Available offline" marks loaded, without a tap. | Recovery came from the browser's online event. The 20 ms of "Loading..." is F6. |
| AN-20 | Pass | "Loading..." lasted about 0.13 s, then the saved trips and "Offline. Showing trips saved Nov 29, 5:38 PM." showed and were still there after 10 s. With the connection back the live Dashboard came about 1.3 s later (after about 10 ms of "Loading..."), no tap. | To catch the load, the network was set to never answer before opening the Dashboard by navigation; airplane mode followed 1 s later. The 10 ms of "Loading..." on the return to live is F6. |
| AN-21 | Pass | "Loading..." gave way to the saved Lisbon copy ("Saved Nov 29, 5:38 PM") within 0.9 s, unchanged after 10 s. Back online the banner left after 1.3 s; "No connection" with Retry stayed about 2.1 s, then the live trip loaded by itself (3.5 s in all, no tap). | Same hang method as AN-20 (trip opened from its card). The 2.1 s "No connection" is the page's 15 s reload gap, by design. |
| AN-22 | Pass | Within 0.9 s the offline form ("The rest of this page needs a connection.") replaced "Loading..." and stayed 10 s. Back online: "Loading...", then "Failed to load account" with Retry for about 2.1 s, then the live Account by itself (3.4 s in all, no tap). | Same hang method as AN-20. The 2.1 s error is the page's 15 s reload gap, by design. See F6. |
| AN-23 | Pass | With a network that accepted connections and never answered, a start from the icon showed "Loading..." and then the saved trips with "Offline. Showing trips saved Nov 29, 5:42 PM." 8.6 s (run 1) and 8.4 s (run 2) after the tap. | Uplink cut = the stack accepting connections and never answering, device online. 3 s navigation + 5 s `/api/auth/me` timeouts; margin about 1.5 s. See C5. |
| AN-24 | Pass | A Description typed in Edit Trip online stayed when offline; Save was disabled and "No connection. Your changes are kept." showed. Back online, Save was enabled and saved the change (PUT 200; the page and the API show the new description). | Cut with airplane mode; see C3. |
| AN-25 | Pass | After opening the Kyoto trip's address (`/trips/<id>`) online, closing the app and turning on airplane mode, the same address loaded the shell from the service worker and the saved trip ("Saved Nov 29, 5:46 PM", full itinerary). No browser error page. | No intent filters (pinned shortcut, no WebAPK): the link was opened by starting the app and navigating inside it. |
| AN-26 | Fail | "Offline. Trips are saved only in the installed app." with Retry, no stored trips; a trip page said "A connection is needed to open this trip." After Retry the open Dashboard kept its live list; "A connection is needed to load your trips." showed only once reopened. | Not met: after Retry the open Dashboard kept its live list instead of the connection-needed line; see F4. Trip page reached by an in-app link. |
| AN-27 | Pass | As the account with no trips, after one online start (empty sync), an offline restart showed the banner "Offline. No trips are saved on this device." with Retry and the Dashboard line "No trips are saved on this device." | |
| AN-28 | Pass | With the tab closed and airplane mode on, the site opened in a new tab showed "You're offline" and "A connection is needed to open Trips." with Retry, from the service worker. No saved trips and no browser error page. | |
| AN-29 | Pass | With the connection turned on, Retry read "Retrying..." and the live Dashboard (5 trips) appeared about 0.1 s later in the same document (same time origin, no reload). | Retry was pressed before the online event fired, so Retry did the recovery. |
| AN-30 | Pass | Sign out read "Signing out...", went through the Access logout and returned to "Signed out" / "You have signed out of Trips." with Sign in and Retry. It stayed there 55 s with only fetch probes and no login. Saved trips wiped. | |
| AN-31 | Pass | Sign in on the "Signed out" screen showed the Access login form (no quick redirect: the logout had ended the team-domain session). After signing in the app landed on the live Dashboard. | |
| AN-32 | Pass | After an online sign-out (store wiped), airplane mode and a start from the icon showed only "Signed out" / "You have signed out of Trips." from the first sample (about 0.5 s) on. No trip at any point; unchanged for 20 s. | The first ~0.5 s after the tap was not sampled; the store was empty before the launch. |
| AN-33 | Pass | Offline sign-out showed "Signed out" at once (+0.23 s) and wiped the store. Back online the app made exactly one logout trip and ended on "Signed out" (run 1 on the online event, run 2 on the relaunch). No trip at any point; sign-in asked for credentials. | Run twice, for both orders of airplane-off and relaunch. |
| AN-34 | Partial | Revoked with the app live on a trip: 107 s with no request or banner; the live page has no Retry. After an in-page read (opening ACTIVITY): "Signed out. Showing trips saved Nov 29, 6:02 PM." with Sign in; the trip stayed readable and the app stayed on the page. | Not met: banner within 30 s or via Retry while live; see C1. The banner came from an in-page read after the revocation, which the step does not include. |
| AN-35 | Pass | The banner's Sign in went to the Access login with `next=` set to the trip. After signing in the app returned to the same Lisbon trip page, live, through one sign-in chain; no loop in a 15 s watch. | The starting banner came from AN-34's in-page read, not from the 30 s wait or Retry; see C1. |
| AN-36 | Pass | Revoked with the app closed; a launch 5 min 32 s after the last sign-in (no earlier automatic attempt) went to the Access login by itself. After signing in the app was on /, the page it was opened on, live. | Checked only at /: a launch always opens the start URL; see C7. A return to a trip page via `next=` was shown only by AN-35's manual Sign in. |
| AN-37 | Pass | Opening the app over 5 min after the last attempt went to the login by itself. The window's X ("Close tab") there returned to "Signed out. Showing trips saved Nov 29, 6:11 PM." with Sign in and the saved trips, and it stayed (probes only). Sign in led to the login. | Pass rests on the X; Android Back at the login closed the app (see C6). The first launch was 4 min 34 s after the revoke, 5 min 42 s after the last attempt. See F1. |
| AN-38 | Partial | After 15 min 21 s in the background the first return went to the login once. After backing out (X), a return 53 s after that attempt (25 s background) did not. Three connection off/on toggles only switched the banner between Offline and Signed out, with no sign-in. | Not exercised: the 5-minute rule, since a 25 s background cannot trigger the check and the toggles came within 2 min of an attempt; see C2. |
| AN-39 | Pass | In a Chrome tab with the session revoked, opening the site went to the login by itself. Android Back returned to the tab's previous page (Account), which showed the banner "Signed out." with Sign in and no trips, and stayed there (35 s, probes only). | The tab was given an earlier entry (Account) first: Back skips the auto-redirecting / entry and would close a fresh tab (C8). The "Sign in to open your trips." variant was not seen. |
| AN-40 | Pass | Chrome and the app share storage. A sign-out in the tab while the app showed a trip made the hidden app make its own logout trip and show "Signed out" ("You have signed out of Trips.") within about 0.7 s; the store was wiped. Same at its next foreground. | |
| AN-41 | Pass | Cache Storage: one Workbox precache of 16 build files, none under `/api/`. IndexedDB: only `trips-offline` with `meta` (owner, sync) and `trips` (6 bundles); no invite, audit or user data. localStorage: only `offline_install_card_dismissed` and `offline_owner_id`. | Application panel = a storage dump over remote debugging, in the app and the tab (shared). The other three `offline_*` keys were unset at that moment. |
| AN-42 | Pass | In the app and a tab, sign-in went through `/api/auth/login` and back, sign-out reached `/cdn-cgi/access/logout` and the link flow reached `/api/auth/link/<token>`; none got the app's page. The link flow ended on "Already Linked", with no login form. | Throwaway link = a generated, never-confirmed token; no throwaway email could be entered as no form showed. See F2. |
| AN-43 | Pass | "Link another email" in the installed app emptied the saved trips (6 to 0) within 75 ms of the tap, before the Account page unloaded; the link login form ("Sign in to Trips") then showed (supplementary run). | Team-domain session ended by hand first, since the flow's fetch() logout leaves it alive here; see F2. Wipe timed with an in-page IndexedDB poller. |
| AN-44 | Pass | Online as the Owner, a trip title, a Restaurant item's notes and a participant's role (Editor to Viewer) each saved (200, confirmed through the API). Activity listed all three as Olive Owner's changes; the item row read "Olive Owner changed Restaurant Restaurant". | See F7. Saving the item also logged "currency from (none) to USD" (the form's default; predates the PWA work). |
| AN-45 | Pass | After the second deploy, the first online launch showed "v71333c8" 1.1 s after the tap and the new worker activated with the new files precached. Closed, offline and started again, the footer read "v71333c8" under the offline banner. | |
| AN-46 | Pass | Offline, the Past tab listed only Boston food tour (ended yesterday) with "Older trips need a connection." below it. Live, it listed Chicago conference and Boston food tour, without the line. | |

### Desktop Chrome

Chrome 158 on macOS 27.2, separate profile. A tab, then the installed app window.

| Step | Result | What was seen | Notes |
|---|---|---|---|
| DT-01 | Pass | Signed in, the tab's Dashboard showed the card "Open your trips without a connection. Install Trips and it keeps your current and upcoming trips on this device." with "Install app" and "Not now", and the address bar showed the "Install Trips" icon. | Address-bar icon read from Chrome's UI tree (UI DevTools), not from the screen. |
| DT-02 | Pass | "Not now" hid the card, and it stayed hidden after a real reload. Account's Offline section still showed "Open your trips without a connection. Install Trips and it keeps your current and upcoming trips on this device." with "Install app". |  |
| DT-03 | Fail | After signing out in the tab, closing it and going offline, a new tab showed "Signed out" with "You have signed out of Trips.", Sign in and Retry, not "You're offline"; a second new tab showed the same. No trips and no browser error page. | Not met: the "You're offline" screen. Order used: signed out in the tab, closed it, then went offline (the step's order is ambiguous). See F3. |
| DT-04 | Partial | With the network on, the app checked the session on the online event and again on Retry; the tab stayed on "Signed out" ("You have signed out of Trips.") with Sign in and Retry. No reload, and no move to the Access login by itself. | Not checkable: recovery from "You're offline", since DT-03 left the tab on "Signed out"; DT-32 and DT-33 covered it later. See F3. |
| DT-05 | Pass | Signed in again in the tab through the login form. The Dashboard first had no card (the dismissal is kept in this browser); after removing `offline_install_card_dismissed` and opening the Dashboard again, the card was back with "Install app" and "Not now". |  |
| DT-06 | Pass | The card's "Install app" opened Chrome's install dialog; after Install and "Open tab in app" the page became a "Trips" app window, reloaded itself once and showed no card. Account, opened after the first sync, read "5 saved trips on this device." | Icon checked from the app shim's icon file (the Trips logo) and Chrome's UI tree, not by looking at the window or Dock. |
| DT-07 | Pass | The app window was closed and launched again online; after 30 s the Dashboard listed the 4 upcoming trips, each "Available offline", with no install card and no question, prompt or switch about saving trips (page and Chrome's UI checked). | App list = Chrome's app launch command (PWA.launch), not a Dock or Launchpad click. |
| DT-08 | Pass | The Offline section read, in order: "5 saved trips on this device." / "Last synced Nov 29, 5:21 PM." / "Storage is not persistent: the browser may clear saved trips when space is low." / "Sync now" / "Signing out removes the saved trips from this device." |  |
| DT-09 | Pass | Sync now read "Syncing..." (disabled) for about 60 ms, then "Sync now" again. "Last synced Nov 29, 5:21 PM." became "Last synced Nov 29, 5:22 PM." and the count went from 5 to 6 saved trips (a trip the Owner had just added through the API). | "Syncing..." caught by a page observer; too short to see by eye. |
| DT-10 | Pass | `await navigator.storage.persisted()` returned false in the app window, and the storage line read "Storage is not persistent: the browser may clear saved trips when space is low." They agreed. |  |
| DT-11 | Pass | Online, every card in the offline set showed "Available offline" (5 Upcoming, plus Boston food tour under Past; Chicago conference, not saved, had none). Lisbon getaway opened live showed no "Saved" text anywhere; the cards were unchanged on return. |  |
| DT-12 | Pass | Started offline, the app opened on the Dashboard with the 5 Upcoming trips under "Offline. Showing trips saved Nov 29, 5:22 PM." and Retry ({time} = the last sync). No Access login, no browser error page, and no request reached the server. |  |
| DT-13 | Pass | Offline, Retry read "Retrying..." (disabled) for about 14 ms and went back to "Retry". The banner "Offline. Showing trips saved Nov 29, 5:22 PM." and the 5 saved trips stayed; no request reached the server. | "Retrying..." caught in the DOM by a page observer; it may never have been painted. See C4. |
| DT-14 | Pass | Offline, "Never-opened trip" (added through the API, synced in DT-09, never opened) showed its header with "Saved Nov 29, 5:22 PM" under the dates, the participant "Olive Owner (me) Owner" and the full itinerary (Casa do Rio check-in and check-out, #NVO-7781). | The Participants section is collapsed by default; it was expanded with one click. |
| DT-15 | Pass | Offline, the Dashboard had no "+ New Trip". Never-opened trip and Lisbon getaway (pending invite online) had no Edit or Delete Trip, participant or invite controls, invites, "+ Add Item", item edit, delete or History buttons, or Activity section. | Every control was listed from the DOM; item cards kept only confirmation-copy buttons and map links. |
| DT-16 | Partial | Offline on the saved Lisbon getaway, fullscreen was toggled twice and macOS reverted it after 80-110 ms each time. Both display-mode changes reached the page with 0 reloads; the trip and the offline banner stayed in the DOM, and "You're offline" never showed. | Not checkable: the trip on screen while fullscreen is held; macOS reverted fullscreen because the app window was not the active app (one human click needed). Toggle = DevTools window-state call. See Platform and harness notes. |
| DT-17 | Pass | Offline, the address of Chicago conference (never saved) showed "This trip isn't saved on this device. Connect to open it." and "← Back to Trips", which returned to the Dashboard. No browser error page. | Address opened by navigating the app window (it has no address bar). |
| DT-18 | Pass | Offline, Admin (by its link and by address) and the invite link each showed "You're offline" with "A connection is needed to open this page.", Retry and a "Go to trips" link, which returned to the Dashboard. | The invite link and the /admin address were opened by navigating the app window (no address bar). |
| DT-19 | Pass | Offline Account: its Offline section showed "6 saved trips on this device.", "Last synced Nov 29, 5:22 PM.", the storage and sign-out lines, no "Sync now"; then "The rest of this page needs a connection." instead of Profile, Linked Emails and Connected apps. | The Sign Out section stayed on the page. |
| DT-20 | Pass | As viewer@trips.test, Lisbon getaway showed no confirmation or ticket numbers online, nor offline after closing and relaunching the app ("Saved Nov 29, 5:34 PM"); the saved copy held none either. The parking plate 7ABC123 showed both times. | The plate is not a confirmation or ticket number, and the Viewer copy keeps it. |
| DT-21 | Pass | Kyoto in winter, saved while the account was Editor, still showed #KIX88Z, ticket 1802233445566 and #RYOKAN-311 offline after the Owner lowered the account to Viewer (API). After Sync now online, the trip reopened offline showed none of them. | The app's own reconnect sync fetched the Viewer copy 6 s before Sync now, so Sync now was not what removed the numbers. |
| DT-22 | Pass | The Owner removed the account from Denver ski weekend (API); Sync now took 4 saved trips to 3. Offline, the Dashboard listed only Lisbon getaway and Kyoto in winter, and Denver's address showed "This trip isn't saved on this device. Connect to open it." | Denver's address was opened by navigating the app window. |
| DT-23 | Pass | Turning the connection on, and nothing else, removed the banner in under 1 s (online event, then /api/auth/me and /api/trips 200). The Dashboard showed live data with "Available offline" marks, including Denver ski weekend, re-added by the Owner while offline. |  |
| DT-24 | Pass | The Dashboard opened on a hanging network showed "Loading..."; once the network was cut (0.6 s later), the 5 saved trips showed within 2 ms under "Offline. Showing trips saved Nov 29, 5:38 PM." and stayed 10 s. Back online it went live in about 0.02 s, no tap. | "While it is loading" made repeatable: the network first accepted connections and never answered, then was cut. On the return to live, "Loading..." replaced the saved list for about 6 ms (F6). |
| DT-25 | Pass | Lisbon getaway opened on a hanging network showed "Loading..."; once the network was cut (0.66 s later), the saved copy ("Saved Nov 29, 5:39 PM") showed within 7 ms under the offline banner and stayed 10 s. Back online it went live in about 0.02 s, no tap. | "While it loads" made repeatable: the network first accepted connections and never answered, then was cut. On the return to live, "Loading..." replaced the offline form for about 8 ms (F6). |
| DT-26 | Pass | Account opened on a hanging network showed "Loading..."; with the network cut 0.65 s later, its offline form ("The rest of this page needs a connection.", no Sync now) showed at once, for 10 s. Back online the full page returned in about 0.02 s, no tap. | "While it loads" made repeatable: the network first accepted connections and never answered, then was cut. |
| DT-27 | Pass | Started on a network that accepted connections and never answered: the service worker served the shell at 3.0 s, the session check timed out at 8.0 s, and the 5 saved trips showed under "Offline. Showing trips saved Nov 29, 5:40 PM." at about 8.0-8.4 s. | Uplink cut = the server accepted connections and never answered; navigator.onLine stayed true. See C5. |
| DT-28 | Pass | "Draft kept while offline (DT-28)", typed into Edit Trip's Description, stayed after the cut and the banner; "No connection. Your changes are kept." showed and Save was disabled. Back online, Save sent PUT 200 and the trip showed the text. | Cut = network off; the never-answering option was not used. See C3. |
| DT-29 | Pass | Launched online at Lisbon getaway's `/trips/<id>`, the app showed the live trip; closed and relaunched offline at that link, it got the shell from the service worker and the saved trip ("Saved Nov 29, 5:43 PM") under the offline banner. No browser error page. | Deep link = launching the app at the trip's URL (Chrome's launch command, as a shortcut does). |
| DT-30 | Fail | In a tab, network off brought "Offline. Trips are saved only in the installed app." with Retry ("Retrying..." and back). An opened trip said "A connection is needed to open this trip.", but the open Dashboard kept its 5 live trips after Retry and 31 s more. | Not met: "A connection is needed to load your trips." on the open Dashboard; it showed, with the installed-app line, only on a Dashboard reopened offline. See F4. |
| DT-31 | Pass | As empty@trips.test (0 saved trips after one online start), an offline restart showed the banner "Offline. No trips are saved on this device." with Retry and the Dashboard line "No trips are saved on this device." |  |
| DT-32 | Pass | After closing the signed-in tab and going offline, a new tab showed "You're offline" with "A connection is needed to open Trips." and Retry, served by the service worker. No trips and no browser error page. | No sign-out had been recorded since the last live start, unlike DT-03. |
| DT-33 | Pass | On reconnecting, the tab left "You're offline" by itself (online event) and showed the live Dashboard 0.08 s later, no reload; Retry was gone before it could be pressed. After a server-only outage, Retry loaded the Dashboard in 0.04 s (supplementary run). | The Retry press was shown only in the supplementary run, where navigator.onLine stayed true: a different connection state from the step's. |
| DT-34 | Pass | Sign out read "Signing out..." for about 30 ms, went through the Access logout on both origins and returned to "Signed out" with "You have signed out of Trips.", Sign in and Retry. No visit to the Access login in the 55 s watched. | "Signing out..." caught by a page observer. |
| DT-35 | Pass | Sign in went through `/api/auth/login?next=/` to the login form (no quick redirect, as the sign-out had ended the team-domain session). After signing in, the window landed on the live Dashboard (5 trips) and synced. |  |
| DT-36 | Pass | After a second online sign-out (store emptied), the app started offline showed "Loading..." for 4 ms, then "Signed out" with "You have signed out of Trips.", Sign in and Retry. No trip at any point, and none 35 s later. | "At any point" checked with a page observer from the first paint. |
| DT-37 | Pass | Offline Sign out showed "Signed out" in 12 ms. Reconnecting with the app open made one logout trip, the relaunch none, ending on "Signed out"; reconnecting with it closed, the launch made it (supplementary run). No trip showed; Sign in asked for credentials. | With the app open, the logout ran on reconnect rather than at relaunch; the relaunch path was shown in the supplementary run. |
| DT-38 | Partial | With the session revoked, the idle live trip page made no request in 30 s: no banner, and no Retry while live. Expanding Activity made a request; "Signed out. Showing trips saved Nov 29, 5:59 PM." with Sign in appeared, the trip stayed readable, no navigation. | Not met: the banner within 30 s or on Retry (no check while live; Retry exists only offline). Banner came from an in-page read (Activity). A 35 s repeat: same. See C1. |
| DT-39 | Pass | Sign in on the banner went through `/api/auth/login?next=/trips/<id>` to the login form; after signing in, the window returned to the same trip page, live, with one navigation each way and no loop. | Started from the banner raised by DT-38's in-page read. See C1. |
| DT-40 | Pass | With the session revoked while the app was closed, the app was launched at Lisbon getaway's address 5 min 56 s after the last /api/auth/login: it went to the Access login by itself 0.14 s later, with no tap. After signing in it was back on that trip page. | Launched at the trip's URL with Chrome's launch command, as a shortcut does. |
| DT-41 | Pass | After another revocation and a 6 min wait, the app opened straight onto the login. Going back showed "Signed out. Showing trips saved Nov 29, 6:10 PM." with Sign in and the 5 saved trips, which stayed 90 s with probes only. Sign in led to the login. | Back = DevTools history back, 1.1 s after the automatic attempt, not the window's X or keyboard Back. Sign in reached the login; the runner backed out to keep DT-42's session expired. This back-out came within 5 minutes; one more than 5 minutes after the attempt went back to the login (F1, supplementary test). See C6. |
| DT-42 | Partial | After 15 min 21 s minimized, the return went to the login once. A second return 1 min 19 s after that attempt did not, nor did a restart within 5 min (supplementary run). Four connection off/on switches, two over 5 min after the attempt, started no sign-in. | Not checkable as written: the 5-minute rule (a 60 s second background cannot sign in either way); only the restart tests it. Background = minimize. See C2. |
| DT-43 | Partial | With the session revoked and nothing saved, a new tab went to the login by itself; backing out showed "Signed out" with "Sign in to open your trips." and Sign in, which stayed 35 s with no new login. | Nothing saved = store emptied by an app sign-out, then the sign-out flag cleared by one live tab start. Back = DevTools history back, which does not apply Chrome's skip of a page that left by itself, so a toolbar Back is not shown (C8). Changed from pass after the deployed-host run. |
| DT-44 | Pass | With the app on Lisbon getaway, Sign out in a tab made the app window run the logout itself and show "Signed out" with "You have signed out of Trips." 52 ms later. IndexedDB trips-offline: trips 0 and meta 0 records. |  |
| DT-45 | Pass | With the app minimized, a tab signed out and in as other@trips.test, emptying the store. At its next foreground and next start the app showed only Oscar Other's Lisbon getaway (editor), saved under his identity; no other trip of the first user appeared. | Both users are on Lisbon getaway, so the pass rests on the store: wiped to 0 at the switch, then 1 trip saved as the new user. Background = minimize. |
| DT-46 | Pass | Cache Storage held 1 Workbox precache with 16 build files and 0 URLs under /api/. IndexedDB had only trips-offline with meta and trips, and no invite, audit or user-list data. localStorage had only offline_install_card_dismissed and offline_owner_id. | Read over the DevTools protocol, plus a read-only scan of every record. |
| DT-47 | Pass | In the app and in a tab, sign-in went through /api/auth/login and came back, sign-out reached /cdn-cgi/access/logout, and the link flow reached `/api/auth/link/<token>`; none got the app's own page. The link flow ended on "Already Linked" as the same user. | Throwaway link = a link token that was never confirmed. See F2. |
| DT-48 | Pass | "Link another email" emptied the saved trips (6 to 0) 4 ms before the window left for `/api/auth/link/<token>`. With the team-domain session ended first, the store was empty 26 ms before the login form showed (supplementary run). | The login form showed only in the supplementary run; the main run quick-redirected. Store watched by a read-only poller in another page. See F2. |
| DT-49 | Pass | As Owner, Kyoto's title, a Lodging item's room type and a participant role each saved (PUT 200); Activity listed all three, e.g. "Olive Owner changed Lodging Ryokan Hiiragiya" and "Olive Owner changed participant Vic Viewer role from Viewer to Editor". | The edited item was a Lodging, labelled correctly; Kyoto has no Restaurant, Rail, Car or Transport item. See F7. |
| DT-50 | Pass | After the second deploy, the online launch showed footer "v71333c8" (new bundle); closed, then launched again offline, the app showed "v71333c8" again, from the new build's precache. | Chrome installed the new worker 0.8 s after the deploy, before the first launch, so the launch with the old worker active and the later offline switch were not tested. |
| DT-51 | Pass | Offline, Past (1) listed only Boston food tour (ended yesterday) with "Older trips need a connection." below it. Live, Past (2) listed Chicago conference and Boston food tour, and the line was absent. |  |

## Acceptance mapping

One row per criterion of `PWA_FDD.md` section 10. Every test that the checklist's mapping names exists, except that the `sw.test.ts` case is now called "does not answer %s (navigation or not), so the worker never serves it". All of them passed in this commit's runs of the `web` suite (15 files, 794 tests) and the `api` suite (39 files, 1134 tests). The steps and verdicts are the replica run's, except where a row names `<host>`. [Deployed host](#deployed-host) has the `<host>` results. [Still to run on the deployed host](#still-to-run-on-the-deployed-host) lists what still needs `<host>` or a physical device.

| # | A/M | Steps and results | Verdict |
|---|---|---|---|
| 1 | M | AN-01, AN-03, DT-01, DT-06, IP-01, IP-03: pass | Met. On Android the install was a Chrome shortcut, not a WebAPK: over `http` on the replica, and on `<host>` because Play refused the WebAPK (the likely cause: the emulator has no Google account). A WebAPK still needs such a device. |
| 2 | M | AN-09, AN-25, AN-46, DT-12, DT-29, DT-51, IP-10, IP-26, IP-47: pass | Met. |
| 3 | M | AN-11, DT-14, IP-12: pass | Met, with a trip that was added through the API and synced but never opened on the device. |
| 4 | A | none (tests) | Met by the tests. Also seen on the devices: offline, the Past tab listed only the trip that ended yesterday (IP-47, AN-46, DT-51). |
| 5 | M | AN-12, AN-46, DT-15, DT-51, IP-13, IP-47: pass | Met. |
| 6 | A | AN-16, DT-20, IP-17: pass | Met. |
| 7 | A | AN-41, DT-46, IP-42: pass | Met. Cache Storage holds the 16 precache entries and nothing from `/api/`. IndexedDB `trips-offline` holds only `trips` and `meta`. localStorage holds only `offline_*` keys. |
| 8 | A | AN-16, AN-17, AN-18, DT-20, DT-21, DT-22, IP-17, IP-18, IP-19: pass | Met. In IP-18, AN-17 and DT-21, the app's own sync on reconnecting had already removed the numbers before "Sync now" was pressed. |
| 9 | A | none (tests) | Met by the tests. |
| 10 | M | AN-30 to AN-33, DT-34 to DT-37, IP-31 to IP-34: pass | Met. |
| 11 | A | none (tests) | Met by the tests. DT-45 (a different user signing in in a tab) also showed no trips of the first user. |
| 12 | M | IP-36, AN-35, DT-39: pass. IP-35, AN-34, DT-38: partial | Met. After the revocation, the next request brought the banner with Sign in. The trip stayed readable, and Sign in returned to the same page with no loop. The steps' 30-second wait cannot raise the banner while the app is idle and live (C1). |
| 13 | M | AN-23, DT-27: pass. IP-24: partial | Met on Android (8.4 and 8.6 s from the tap) and desktop (8.4 s from the launch). Open on the iPhone: 11.9 to 12.0 s from the tap on the Simulator, of which 3.6 to 3.8 s was the Simulator's own launch (C5). |
| 14 | M | AN-45, DT-50, IP-46: pass. OP-01: pass (on `<host>`) | Met: on the replica with the local second deploy, and OP-01 on `<host>`. |
| 15 | M | AN-42, AN-44, DT-47, DT-49, IP-43, IP-45: pass | Met. What the link flow does after `/api/auth/link/<token>` is F2. |
| 16 | A | none (tests) | Met by the tests. |
| 17 | A | AN-26, DT-30, IP-27: fail | Met by the tests, and on the devices the tab showed no saved trips. The three steps fail on the Dashboard line, which is a separate conflict between the FDD and the TDD (F4). |
| 18 | M | AN-28, AN-29, DT-32, DT-33, IP-29, IP-30: pass. DT-03: fail. DT-04: partial | Met for a tab that was signed in. After an explicit sign-out the tab shows "Signed out" instead (F3). |
| 19 | M | AN-40, DT-44, DT-45: pass | Met. On Android the tab and the installed app share storage, and the app dropped the trip after the tab's sign-out. |
| 20 | M | AN-01, AN-02, AN-04, DT-01, DT-02, DT-05, DT-06, DT-07, IP-01, IP-02, IP-05: pass | Met. |
| 21 | M | AN-04, AN-05, DT-06, DT-07, DT-08, IP-05, IP-06: pass | Met. |
| 22 | M | AN-36, DT-40, IP-37: pass | Met. On the iPhone and Android a launch opens the start URL, so "the page it was on" was `/` (C7). On desktop the app was launched at a trip's address and was back on that trip after signing in (DT-40). |
| 23 | A | AN-38, DT-42, IP-39: partial | Met by the tests. On the devices the app made one attempt after 15 minutes away and none on connection changes, but the steps as written cannot isolate the 5-minute rule (C2). F1 shows a related gap. On `<host>`, one connection switch started no sign-in on desktop and on Android. |
| 24 | M | AN-37, DT-41, IP-38: pass | Not met in one case: a back-out more than 5 minutes after the attempt goes straight back to the login (F1, on all three platforms, on the replica and on `<host>`). A back-out within 5 minutes behaves as the criterion says. |

## To verify (FDD 11)

1. **Access login inside an installed iOS app.**
   - The installed app did not get Safari's session: its first launch asked the user to sign in.
   - The login opened inside the app window, in an in-app browser with Close, and returned to the standalone window, not to Safari.
   - The session survived closing and reopening the app (IP-04). The App Switcher close did not restart SafariViewService, which hosts the app's web content, so a cookie surviving a process restart was not tested.

   This was with the stand-in. On `<host>`, the installed app asked to sign in, and the real login opened inside it, in the in-app browser with Close. But Safari had never signed in there, so whether the app gets Safari's session was not shown.

   At Add to Home Screen, iOS copied Safari's persistent `CF_AppSession` cookie for `<host>` into the installed app's own cookie store; the team-domain cookie was not copied. If Access's `CF_Authorization` is copied the same way (not checked), a person signed in in Safari may find the installed app signed in. The replica points the other way: its persistent stand-in cookie was on disk in Safari and in the installed app, and the app still asked to sign in. Check with a signed-in install.
2. **Sign-in from the installed app.** On all three platforms, a navigation to `/api/auth/login?next=` from a page the worker controls reached the login and came back to `next` inside the app window (IP-04, IP-36, AN-35, DT-39). This was with the stand-in. On `<host>`, the automatic sign-in reached the real login inside the app window on all three platforms. The return to `next` needs a sign-in.
3. **Pages headers.** On the public Pages deployment, `/sw.js` has `Cache-Control: no-cache` and the framing headers. On `<host>`, `/sw.js` has `Cache-Control: max-age=14400` with edge status `REVALIDATED` instead, which the checklist puts down to the zone's Browser Cache TTL (see the README's operator notes). OP-01 accepts it because the registration's `updateViaCache` is `none`. The framing headers are there for curl and for browser navigations.
4. **Persistent storage.**
   - iOS Simulator, installed app: granted (`true`).
   - Android emulator, Chrome 145, shortcut install: not granted (`false`).
   - Desktop Chrome 158: `false`.

   Confirm on physical devices; a WebAPK may answer differently. Not answered on `<host>`: the app asks for persistence only after a sync, which needs a sign-in.
5. **Pages and `index.html`.** Pages answers `/index.html` with `308` to `/`. The shell saved under that name works: offline deep links load it on all three platforms (IP-26, AN-25, DT-29). Confirmed on `<host>`, with no browser error page. On desktop, a tab and the installed app, each at `/` and at `/trips/x`, loaded the precached shell offline. On Android, the installed app at `/` loaded the precached shell, and a tab at `/trips/x` was answered by the worker.

## Deployed host

On 2026-11-29 and 30, most of the checks that need no sign-in were run against `<host>`, build `v46a8a08` (`main` at #49, which adds the invite fix to the build above). They used the same three devices.

- **Nobody signed in.** An Access login needs a one-time code that a person types, so every step that needs a session is still to do (see [Still to run on the deployed host](#still-to-run-on-the-deployed-host)). On the Access login pages, nothing was typed or pressed.
- **Nothing was saved.** The devices had never been signed in to `<host>`, so a back-out lands on the "Signed out" screen ("Sign in to open your trips."), not on the banner with saved trips.
- **How the results were checked.** The run had two rounds. In each, one agent per device ran the checks, and an independent reviewer then checked every result against the evidence. The statuses below follow the reviewers' verdicts. A row that covers several devices takes the weakest, and a row is Partial when the step's main "See" needs a sign-in. PRE-02 rests on the operator checks' requests. The evidence, about 640 files, is kept outside the repository.
- **Offline** was DevTools emulation on desktop and airplane mode on Android. No iPhone check needed it.
- **Not done, though possible without a sign-in:**
  - keyboard Back (Cmd+[) in the desktop app window;
  - the toolbar Back in a fresh desktop tab (DT-43);
  - F1 in a tab;
  - DT-42's connection switching in the "Signed out" app window, and the 15-minute background return (IP-39, AN-38, DT-42);
  - DT-16's fullscreen toggle;
  - a `navigator.storage.persist()` call (FDD 11 item 4);
  - IP-40 after a tap on the page;
  - Android's installed app offline at a deep link.

| Check | Device | Result | What was seen | Notes |
|---|---|---|---|---|
| OP-01 | Mac, desktop | Pass | See the OP rows in [Results by step](#operator-checks). | curl and browser navigations agree |
| OP-02 | Mac, desktop | Fail | `/index.html` answers `308` to `/`. The worker is activated with 16 precache entries. The pages browsers get from the network carry Cloudflare's Web Analytics script. | F8, C9 |
| PRE-02 | Mac | Pass | Without a session, `/`, `/trips/x` and `/sw.js` answer 200 and `/api/*` redirects to the "Log in to Trips" login. `/invite/*` and `/api/auth/link/*` go to the "Trips - Invites & Linking" login. | Footer `v46a8a08` |
| F1 | all three, installed app | Fail (reproduced) | After about 6 and about 16 minutes on the real login, a back-out went straight back to it: a new attempt 0.15 to 0.5 s after the back-out, and the login on screen again within 2 s. A second back-out stayed on "Signed out". | See F1, "On `<host>`" |
| IP-38, AN-37, DT-41 (quick back-out) | all three, installed app | Partial | Opened more than 5 minutes after the last attempt, the app went to the login with no tap. Backing out 1 to 6 s later showed "Signed out", which stayed 60 s or more with only the 30-second probes. | The banner with saved trips needs a sign-in. Back-out: Close on the iPhone, the X on Android, history back on desktop. |
| IP-37, AN-36, DT-40 (first half) | all three, installed app | Partial | The automatic sign-in reached the real login with no tap, inside the app: the iPhone's in-app browser (Close, address), Android's app window (a slim bar with an X, no Custom Tab), and the desktop app window (no location bar, Close). Safari did not open. | The return after signing in needs a sign-in. |
| C6 | Android, installed app | Confirmed | Android Back at the automatic login closed the app; its task finished. | |
| IP-40 | iPhone, Safari | Fail (1 of 4) | First visit: tracking prevention deleted the stored attempt 1.9 s after it was made, so Back 85 s later went straight back to the login. In three more first visits, each after Safari's Clear History (all) had also emptied tracking prevention's data, nothing was deleted, and Back after 4 s or 40 s showed "Signed out", which stayed. | F9 |
| AN-39 | Android, tab | Partial | In a fresh tab, Back at the login closed the tab. With an earlier Trips page in the tab, or with the site opened again within 5 minutes, the tab showed "Signed out" and stayed. | C8 |
| DT-43 | Desktop, tab | Partial | Back 21 s after the attempt (DevTools history back) showed "Signed out", with no new attempt in 60 s. | The toolbar Back in a fresh tab was not tried (C8). |
| IP-03 | iPhone | Pass | Added from the app's "Signed out" page: named "Trips", the logo on a light square. It opens as a web app with no Safari bars. | |
| IP-04 | iPhone | Not run | The app asked to sign in, and the login opened inside it. Safari had never signed in, so whether the app gets Safari's session is not shown. | [To verify](#to-verify-fdd-11), item 1 |
| AN-01 | Android | Partial | Chrome's menu offers "Add to Home screen", which opens a dialog titled "Install app". | The card needs a sign-in. |
| AN-03 | Android | Pass | A Chrome shortcut, not a WebAPK: Play refused the WebAPK ("unknown_account"; the emulator has no Google account). Named "Trips", with the logo in a circle and Chrome's badge. It opens in its own window. | A WebAPK is still to check. |
| DT-01 | Desktop | Partial | Installable, with "Install Trips" in the address bar. | The card needs a sign-in. |
| DT-06 | Desktop | Partial | Installed through DevTools: an app window "Trips" with no location bar and the maskable icon. It reloaded itself once. | The card's install and "N saved trips" need a sign-in. |
| Offline, nothing saved | Desktop | Pass | Offline, a tab and the installed app, each at `/` and at `/trips/x`, showed "You're offline" ("A connection is needed to open Trips.") with Retry. The page came from the precache, with no browser error page. Back online, the app window's online check and a tab's Retry each showed "Signed out" with no reload. No sign-in started, though the last attempt was 44 minutes old. | FDD 10 18, FDD 11 item 5. The DT-03 and DT-04 pattern, without a sign-out. |
| Offline, nothing saved | Android | Partial | In airplane mode, the installed app at `/` and a tab at `/trips/x` showed "You're offline" with Retry, answered by the worker, with no error page. The app's page was the precached shell. Back online, the app's online check showed "Signed out" within 0.3 s, with no reload and no sign-in. | A Retry pressed before the network was up failed, so Retry itself was not shown to recover (AN-29). |
| DT-47 (part) | Desktop, tab | Partial | `/api/auth/link/<x>` and `/invite/<x>` are answered by the "Trips - Invites & Linking" login, not by the app's page. | The link flow from Account needs a sign-in. |
| Sign-out address, no session | Desktop | Partial | `/cdn-cgi/access/logout?returnTo=<host>/` answered `302` straight to `/`, with no team-domain hop. The app showed "Signed out". | With a session (DT-34) it needs a sign-in. |
| FDD 11 item 4 | all three | Not run | `navigator.storage.persisted()` was `false`, but the app asks only after a sync. | |

## Still to run on the deployed host

These need a session. Each sign-in needs a person to type the Access one-time code.
- **F2:** "Link another email" on each platform. Does Access ask for credentials?
- **The real sign-in and sign-out:** IP-31 to IP-36, AN-30 to AN-35 and DT-34 to DT-39. Check the logout page and `returnTo` with a session, and that credentials are asked after a sign-out.
- **FDD 11 items 1 and 2 with a session:**
  - the return to `next` inside the installed app;
  - IP-04, with Safari signed in before the install (see the cookie note under [To verify](#to-verify-fdd-11), item 1).
- **The banner with saved trips** after a back-out (IP-38, AN-37, DT-41), and the return after signing in (IP-37, AN-36, DT-40).
- **The install cards** (IP-01, AN-01, DT-01) and DT-06's "N saved trips".
- **IP-48, AN-47 and DT-52**, the invite for a new user. #49 added them to the checklist on `main`, after this run. Not run, by choice: each creates a real user.

These need other hardware:
- **A WebAPK** (AN-01's "Install app" menu entry and AN-03's icon): a phone or an emulator with a Google account.
- **Physical devices:**
  - persistence (FDD 11 item 4);
  - IP-24 (C5);
  - IP-25 (C3): does iOS fire `offline` in the installed app?
  - IP-11 (C4).

Also still to do: the checks that need no sign-in but were not done, listed under [Deployed host](#deployed-host).

As decided for this run:
- the update steps (IP-46, AN-45, DT-50) are not planned on `<host>`, because they need a production deploy, which was not made for testing;
- revocation there would be simulated by deleting the host's `CF_Authorization` cookie.

Already done on `<host>` (see [Deployed host](#deployed-host)):
- OP-01 and OP-02;
- F1, with the real login page;
- AN-01 and AN-03 over https, as far as an emulator without a Google account allows.
