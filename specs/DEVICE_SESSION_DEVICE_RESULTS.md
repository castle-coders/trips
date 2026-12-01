# Device session checklist results

Results of Part 1 of [`DEVICE_SESSION_CHECKLIST.md`](DEVICE_SESSION_CHECKLIST.md) for commit `49c8e32` (Gate 3), run on 2026-12-01 on an iPhone simulator, an Android emulator and desktop Chrome. Step ids, step wording and the acceptance mapping are the checklist's. "FDD 10 n" is acceptance criterion n of `DEVICE_SESSION_FDD.md` section 10, "FDD 12 item n" is a "to verify" item of section 12. The statuses are the results reviewer's (Gate 4), not the runners'; the reviewer agreed with every runner status.

The run used a **local replica**, not `<host>`, because the hostname, the test sign-ins and Zero Trust access are not in the repository. The replica serves the build of `49c8e32`, runs the real API Worker and puts a stand-in for Cloudflare Access in front of `/api/*` that lets `/api/device/*` through untouched, as the Bypass application does (see [How the run was done](#how-the-run-was-done)). Part 2 (the deployed host, signed out) and Part 3 (a person) are not part of this run and are listed under [Still to run on the deployed host](#still-to-run-on-the-deployed-host). No hostname, cookie value, session or device token, invite token or link token is written here or in the evidence.

## Summary

| Device | Version | Pass | Partial | Fail | Blocked | Steps |
|---|---|---|---|---|---|---|
| iPhone (DIP) | iOS 27.2 Simulator, "Trips Device Run iPhone", Safari and the Home Screen web app | 37 | 1 | 0 | 0 | 38 (3 DPRE, 35 DIP) |
| Android (DAN) | Android 17 (API 37) emulator, Google Play image, AVD `Trips_Device_Run`; Chrome, and the installed app as a Chrome shortcut in a WebappActivity | 37 | 3 | 0 | 0 | 40 (3 DPRE, 37 DAN) |
| Desktop (DDT) | Chrome 158.0.8127.38 on macOS 27.2, new profile; a tab, then the installed app window | 40 | 1 | 0 | 0 | 41 (3 DPRE, 38 DDT) |
| **Total** | | **114** | **5** | **0** | **0** | **119** |

Builds: A `v347d9bb` (a copy of `49c8e32`), B `v0252d0c` (A plus one comment line in `web/src/main.tsx`, never pushed).

- **No product failure** on any device. All five Partials are harness limits or checklist wording (see [Partials](#partials-and-findings)). The reviewer scanned the whole run in the raw request logs: no 5xx, no 429, no 403, no 409, only the expected 404s, no enrollment loop.
- **FDD 12 items 3 and 4 are confirmed** on the iOS Simulator and the Android emulator, and on desktop Chrome:
  - the cookies are kept across closing the app and across restarting the device (DIP-06, DIP-07, DAN-06, DAN-07, DDT-06, DDT-07: no login, the first request under `/api/device/` carries `trips_session` and answers 200, same row id);
  - an aged session exchanges with no login (DIP-08 to DIP-10, DAN-08 to DAN-10, DDT-08 to DDT-10: exactly one exchange per aged step, each refused request repeated once with 200, every exchange in the raw logs accounted for);
  - a lost script-written flag does not leave two active rows (DIP-07a, DAN-07a, DDT-07a: the orphan is ended first, one new row).
  The Simulator and the emulator are not a real iPhone left alone for 8 days: that is DPE-03, still to do.
- **FDD 12 item 2 (Bypass precedence) is confirmed on the live host at Checkpoint A**, signed out, with `curl`: `/api/device/*` reaches the Worker and `/api/*` and `/api/auth/device` still go to the Access login (`DEVICE_SESSION_SWARM_LOG.md` rows 47 and 48). This run did not repeat it. A request to `<host>` is Part 2.
- **The one product finding is low**: on a phone, the device tables push "Sign out" off screen. It was fixed after the run (CSS only, not re-run on devices). See [Finding P1](#p1-the-device-tables-hide-sign-out-on-a-phone).
- **The checklist needed corrections**, applied to `DEVICE_SESSION_CHECKLIST.md` after the run (see [Checklist corrections](#checklist-corrections)).

## How the run was done

### Devices

| | Device | Browser and app | Automation |
|---|---|---|---|
| iPhone | iOS 27.2 Simulator, a device created for the run (erased at the start) | Safari, then the Home Screen web app | Appium XCUITest: real touches for the Home Screen app (Share sheet, Add to Home Screen, login forms, Sign out, Sync now, Create Invite, Copy invite link, Sign in, App Switcher). Page text, storage and IndexedDB through the Web Inspector. The app's cookie store read from its `Cookies.binarycookies` on disk, names and attributes only. |
| Android | Android 17 (API 37) emulator, Google Play image, no Google account | Chrome, then the installed app: a Chrome shortcut "Trips" (no WebAPK without an account) | adb and uiautomator for native UI. Chrome DevTools protocol over adb for page text, JavaScript, storage and cookie attributes. |
| Desktop | Chrome 158.0.8127.38 on macOS 27.2, a new profile directory | A tab, then the installed app window | Chrome DevTools protocol over `--remote-debugging-pipe`: real mouse events for every button, forms filled by setting the value and dispatching `input`. |

### The local replica

The replica is the harness in `/Users/viki/trips-device-run/` (its `README.md` describes it; nothing of it is in the repository). Each device had its own stack:

- **Web app.** The production build of `49c8e32`, build A (footer `v347d9bb`), served the way Cloudflare Pages serves it (`_headers`, single-page fallback, `/index.html` answered with 308). Build B (footer `v0252d0c`) is the same tree plus a comment line, built locally and never pushed. No production deploy was made.
- **API.** The real Worker in `wrangler dev` on its own local D1 database with the migrations applied and seeded test data, run with `DEV_MODE`. The Worker takes the user from an `X-Dev-User-Email` header that the stand-in sets after its login, instead of verifying an Access JWT.
- **Access stand-in, in front of `/api/*`.**
  - A request without a valid `CF_Authorization` cookie gets 302 to a login page on another origin (`127.0.0.1`, standing for `<team>.cloudflareaccess.com`). A `fetch()` with `redirect: "manual"` sees the same opaque redirect as with Access.
  - The login asks for an email and a one-time code (`000000`). While a team-domain session exists a later login returns with no form.
  - `/cdn-cgi/access/logout` ends the app session and the team-domain session, then honours `returnTo`.
  - `/api/device/*` passes through with no login, no added header and the client's cookies untouched: the Bypass application's behaviour. The stand-in still removes a client-sent `X-Dev-User-Email` on every path.
  - Cookies last 24 hours, like Access cookies.
- **Controls**, one `ctl.sh` per stack: `age`, `idle` and `expire-absolute` (a day, a month or 180 days passing is a row aged in the database); `revoke` (revoking the session in Zero Trust: ends the user's app and team-domain sessions at the stand-in); `revoke-row` (ending a device from another device's list or by an admin); `build A|B` (a deploy); `worker on|off` (the `DEVICE_SESSIONS` switch cleared and "Deploy API" run: the Worker restarted with the committed default); `sql` (`wrangler d1 execute`); `offline`, `online` and `mark`, `log`, `rows`, `audit`.
- **Second device.** A curl cookie jar with a different user agent and `X-Trips-Client: pwa`, enrolled through `POST /api/auth/device`, stands for another phone of the same user.
- **Limits.** Each stack has one limiter key (30 exchanges and enrollments a minute, 60 refused device requests a minute); no step hit it.

### Harness substitutions, and why none changes a status

The reviewer checked each against the raw logs.

| The checklist says | What was done | Why the status stands |
|---|---|---|
| Press the Dashboard card's "Install app" (desktop) | `PWA.install`, then `PWA.launch`; closing the window is `Target.closeTarget` | The native prompt is not this feature. Everything after the install is the step's own expected result. DDT-07 is a real process restart (`Browser.close`, a new process on the same profile). |
| Swipe it out of Recents, then force-stop (Android) | Home, then `am kill` (the process was gone; a fresh process reads the cookies from disk). DAN-07 is a cold boot with no snapshot. | Same effect on the cookie store. This image's Recents does not list the shortcut. |
| Taps in Safari (iPhone) | A JavaScript `click()` in Safari for the list endings and Sign out (DIP-17, DIP-19, DIP-30), and `location.href` for navigation inside the app | The server's request is the same, and none of those steps depends on a user gesture. The clipboard taps (DIP-25, DIP-26) were real touches. |
| A second window of the user | A shell session for the second window in DAN-19 try 2 and DDT-16 to DDT-18; the audit read in the app on Android (DAN-20); a navigation to `/` for "Go to Trips" (DIP-23a, DAN-23a) | The same requests reach the Worker. |
| Airplane mode | `ctl.sh offline`, plus airplane mode on Android and DevTools emulation on desktop. The Simulator has no airplane mode and fires no `offline` event, so one was dispatched where the step relies on it (DIP-24). | The offline banner and the `disabled` attribute were read as the step says. |

### Where the stand-in differs from Access

- **H2 (the newer-login rule).** Under `DEV_MODE` there is no token `iat`, so enrollment after an ending from a list or from Admin is 201 where the host answers 403 with `X-Trips-Device: login-required`. This shows in DIP/DAN/DDT-16, 17, 19 and in the switch-on step. Only DPE-04 and the API tests show the rule.
- **`ctl.sh revoke` always ends the team-domain session too**, so a login form shows. On the host a natural 24-hour lapse may be renewed silently, so "login once" in steps 11, 12 and 21 to 26 can be zero prompts there.
- **Plain `http`**: no `Secure` and no `__Secure-` prefix. That part of FDD 10 16 rests on the tests.
- **The link and invite pages** (`jwtOnlyMiddleware`) take the `CF_Authorization` cookie as a real JWT before they look at the dev header; the stand-in's cookie is not one (the cause of the three DIP/DAN/DDT-23a Partials).
- **Otherwise as Access**: the cross-origin 302 on a revoked session, the untouched Bypass path, logout clearing both sessions.

### Process

- The steps ran in order on each device, by agents in turn. Each step was recorded with what was seen and evidence: page text, screenshots, request logs (cookie names and `Set-Cookie` attributes only, link and invite tokens redacted to `<token>`), device rows without the hash columns, and in-page recorders for states that last milliseconds.
- The iPhone and Android runs were each interrupted once by a usage limit (the iPhone between DIP-27 and DIP-28's evidence, Android between DAN-19 and DAN-20); the wall clock jumped by about 5 hours and every 24-hour window was still open.
- Run date 2026-12-01 (UTC). Evidence is kept outside the repository in `/Users/viki/trips-device-run/evidence/`. The paths below are relative to it. Three Android screenshots that showed throwaway invite links were deleted; `run-desktop/profile/` holds a live cookie store of the throwaway replica.
- Where a step has a Part A and Part B, a try 2 or a repeated window in a table, the later one is the evidence, as the row says.

## Results per device

The steps ran in the order the checklist gives (DIP-15 before DIP-14, and so on); the tables are in id order. Times are UTC from the request log. "Log" is the stand-in's request log for the step's window.

### iPhone

Evidence files are in `run-iphone/`. Counts: 37 Pass, 1 Partial (DIP-23a).

| Step | Status | What was seen | Evidence |
|---|---|---|---|
| DPRE-01 | Pass | `restart on`, `reset-db`, `build A`, `online`, `status`: both processes up, switch on, build A `347d9bb`; `build B` printed `0252d0c` | `DPRE-01-status.txt` |
| DPRE-02 | Pass | The run's Simulator erased and booted headless; clean home screen | `DPRE-02.txt` |
| DPRE-03 | Pass | Run order followed; ended with build B and the switch on, then build A | `notes.md` |
| DIP-01 | Pass | `/` 200 with no `CF_Authorization`, 302 to the login, back on the trip after sign-in (first try on a non-existent trip left on "Signed out" by the 5-minute rule: harness, redone) | `DIP-01-log.txt` |
| DIP-02 | Pass | Safari: "No devices are signed in.", no `/api/device/` request, no device cookie name, no row | `DIP-02-log.txt` |
| DIP-03 | Pass | Enrollment in order: me 200, orphan logout 204, `POST /api/auth/device` 201 with both cookies and paths, device me 200; `document.cookie` empty | `DIP-03-log.txt` |
| DIP-04 | Pass | One row "iPhone, Safari" with "This device" | `DIP-04-account.txt` |
| DIP-05 | Pass | Sign out then Cancel: confirm shown, nothing sent | `DIP-05-log.txt` |
| DIP-06 | Pass | App closed in the App Switcher: no login, first request under `/api/device/` 200, no exchange, same row | `DIP-06-log.txt` |
| DIP-07 | Pass | Simulator shut down and booted: no login, first request 200, one row | `DIP-07-log.txt` |
| DIP-07a | Pass | Flag removed: orphan logout 204 carrying both cookie names, enroll 201, old row `signed_out`, one new row | `DIP-07a-log.txt` |
| DIP-08 | Pass | Aged: one 401, one exchange 200, repeat 200, same device id (first try launched nothing: harness) | `DIP-08-log.txt` |
| DIP-09 | Pass | Aged with Account open, Sync now: 401, one exchange 200, repeat 200, no banner | `DIP-09-log.txt` |
| DIP-10 | Pass | Idle 29 days: no login, one exchange 200, `last_seen_at` now | `DIP-10-log.txt` |
| DIP-11 | Pass | Idle 31 days and revoked: exchange 401, one automatic login, enroll 201, old row `idle`, audit `revoke` and `create` | `DIP-11-log.txt` |
| DIP-12 | Pass | Absolute limit and revoked: same sequence, old row `max_age` | `DIP-12-log.txt` |
| DIP-13 | Pass | Session revoked in the stand-in: Activity loads, no banner, no login, every request `/api/device/` 200 | `DIP-13-log.txt` |
| DIP-15 | Pass | Build B: footer `v0252d0c`, files static, no login request, API 200 under `/api/device/`, same row | `DIP-15-log.txt` |
| DIP-14 | Pass | Row ended and Access revoked: 401, exchange 401, banner with Sign in, no move in 35 s, Sign in returns to the trip, enroll 201. Banner text only in a screenshot | `DIP-14-log.txt`, `dip14-banner.png` |
| DIP-16 | Pass | Shell device ended from the app's list: 204, reason `user`, shell me 401 `session`, exchange 401. The shell file holds the second call | `DIP-16-log.txt` |
| DIP-17 | Pass | Stale row ended from the app after Safari ended it: `DELETE /api/device/auth/me/devices/<id>` 404 with no `X-Trips-Device`, no error line, app stays on the device entrance | `DIP-17-log.txt` |
| DIP-18 | Pass | Admin "Devices": stale row 404, then 204 with reason `admin` | `DIP-18-log.txt` |
| DIP-19 | Pass | Second try. Admin list columns, `DELETE /api/admin/devices/<id>` 204; in the app 401, exchange 401, banner (screenshot), at +31 s me 200, banner gone, enroll 201. Banner text only in a screenshot | `DIP-19-log.txt`, `dip19-banner.png` |
| DIP-20 | Pass | Channel "Installed app" and Entity type "Device" listed; feed headlines as the step words them; title change detail "Installed app, iPhone, Safari", no "via". The DIP-27 ending read again in DIP-28 | `DIP-20-device-feed.txt` |
| DIP-21 | Pass | Link another email after revoke: "Sign in again to do this", `link-token` 302, Account list still from `/api/device/` | `DIP-21-log.txt` |
| DIP-22 | Pass | Offline: only the Offline section, message absent; back online the message and an enabled Sign in return in 25 s | `DIP-22-log.txt` |
| DIP-23 | Pass | Sign in on the message: login, back on Account, no loop | `DIP-23-log.txt` |
| DIP-23a | **Partial** | Link flow in the expected order up to the login form; row `signed_out` while it showed; link page 401 after sign-in (replica); re-enrolled 201 after opening `/`. See H1 | `DIP-23a-log.txt`, `DIP-23a-rows.txt` |
| DIP-24 | Pass | Step-up on invite, offline `disabled` button, press sends nothing, back online enabled, Sign in returns to the trip | `DIP-24-log.txt` |
| DIP-25 | Pass | One tap: `GET .../invites` 200 then pasteboard holds `/invite/<token>`. "Copied!" caught on the second tap; the first tap's label was read after it expired | `DIP-25-log.txt` |
| DIP-26 | Pass | After revoke the tap gives the message, nothing copied; after Sign in one tap copies. One tap on iOS both times | `DIP-26-log.txt` |
| DIP-27 | Pass | Sign out: logout 204 clearing both, Access logout, "Signed out" screen, row `signed_out`, stores 0, cookie store gone, enroll 201 after Sign in | `DIP-27-log.txt`, `DIP-27-idb.txt` |
| DIP-28 | Pass | "This device" row runs the normal sign-out; audit "signed out the installed app" | `DIP-28-log.txt`, `DIP-28-audit-top.txt` |
| DIP-29 | Pass | Offline sign-out: "Signed out" at once, row still active; at the launch logout 204 first, then the Access logout. The empty `trips` store is asserted with no file | `DIP-29-log.txt` |
| DIP-30 | Pass | Safari's sign-out: logout 204 carries only `CF_Authorization`; the app's row stays active and opens live | `DIP-30-log.txt` |
| DIP-31 | Pass | Switch off: 404 `off`, repeated under `/api/`, one enrollment attempt 404, then nothing under `/api/device/` | `DIP-31-log.txt` |
| DIP-32 | Pass | Off, Sign out: logout 404 `off` with clearing lines, twice; row still active; no enrollment | `DIP-32-log.txt` |
| DIP-33 | Pass | Statement, switch on, key removed: enroll 201, earlier row `admin`, one new row | `DIP-33-log.txt`, `DIP-33-reasons.txt` |

### Android

Evidence files are in `run-android/`. Counts: 37 Pass, 3 Partial (DAN-14, DAN-19, DAN-23a).

| Step | Status | What was seen | Evidence |
|---|---|---|---|
| DPRE-01 | Pass | Restart, reset, build A, online, status; build B printed `0252d0c` | `ctl.sh status` output |
| DPRE-02 | Pass | AVD wiped; `adb reverse` set after the boot and the cold boot. Chrome "isn't responding" twice under host load: force-stopped and reopened | `emulator.log` |
| DPRE-03 | Pass | Run order followed | RESULTS.md |
| DAN-01 | Pass | Files 200 with no `CF_Authorization`, automatic login, back on the trip (first launch cut by an ANR dialog: harness) | `log-DAN-01.txt`, `static-DAN-01.txt` |
| DAN-02 | Pass | Tab: "No devices are signed in.", no device request, no row | `log-DAN-02.txt` |
| DAN-03 | Pass | Shortcut installed; enrollment in order with both cookies and paths, `document.cookie` empty, no question | `log-DAN-03.txt`, `cookies-DAN-03.txt` |
| DAN-04 | Pass | One row "Android, Chrome" with "This device" | `rows-DAN-04.txt` |
| DAN-04a | Pass | Normal tab beside the app: all requests under `/api/`, no `trips_session`, no enrollment, no "This device" mark | `log-DAN-04a.txt` |
| DAN-05 | Pass | Confirm and Cancel; nothing sent. The row's Sign out starts off screen (finding P1) | `log-DAN-05.txt`, `DAN-05-a.png` |
| DAN-06 | Pass | `am kill` after Home: no login, first request 200, same row | `log-DAN-06.txt` |
| DAN-07 | Pass | Cold boot: no login, first request 200, cookies persisted, one row | `log-DAN-07.txt`, `cookies-DAN-07.txt` |
| DAN-07a | Pass | Flag removed: orphan logout 204, enroll 201, old row `signed_out`, one new row | `log-DAN-07a.txt` |
| DAN-08 | Pass | Aged: one 401, one exchange 200, repeat 200, same device id | `log-DAN-08.txt` |
| DAN-09 | Pass | Aged with the app open, Sync now: one 401, one exchange 200, 12 reads 200 | `log-DAN-09.txt` |
| DAN-10 | Pass | Idle 29 days: no login, one exchange 200 | `log-DAN-10.txt` |
| DAN-11 | Pass | Idle 31 days and revoked: exchange 401, one automatic login, enroll 201, old row `idle` | `log-DAN-11.txt`, `audit-DAN-11.txt` |
| DAN-12 | Pass | Absolute limit: old row `max_age` | `log-DAN-12.txt` |
| DAN-13 | Pass | Access revoked: no banner, no login, 22 requests under `/api/device/` 200. The trip was opened after the revoke and before the mark | `log-DAN-13.txt` |
| DAN-15 | Pass | Build B: footer `v0252d0c`, new bundle `index-C0zfkqbx.js` as a file, no login, `/sw.js` not requested in the window | `log-DAN-15.txt`, `static-DAN-15.txt` |
| DAN-14 | **Partial** | Banner, 401, exchange 401, no move in 30 s, enroll 201 on Sign in. Try 1 returned to `/` instead of the trip; try 2 returned to the trip. See Partial 2 | `log-DAN-14-try1.txt`, `log-DAN-14t2.txt` |
| DAN-16 | Pass | Shell device ended from the list: 204, reason `user`, shell me 401 `session`, exchange 401 | `log-DAN-16.txt`, `shell-DAN-16.txt` |
| DAN-17 | Pass | Incognito ended the shell's device; the app's stale `DELETE` 404 with no `X-Trips-Device`, no error line | `log-DAN-17.txt` |
| DAN-18 | Pass | Admin "Devices": stale row 404, then 204 with reason `admin` | `log-DAN-18.txt` |
| DAN-19 | **Partial** | Try 1 resumed with the start flow running at once, so no banner (checklist). Try 2 with the shell: 401, exchange 401, banner, +30 s me 200, enroll 201. See Partial 3 | `log-DAN-19-try1.txt`, `log-DAN-19.txt`, `DAN-19b-banner.png` |
| DAN-20 | Pass | Read in the installed app (the Incognito tab stuck: harness). Feeds and title-change detail as the step words them | `audit-DAN-20-device.txt`, `audit-DAN-20-channel.txt` |
| DAN-21 | Pass | Link another email after revoke: "Sign in again to do this", `link-token` 302 | `log-DAN-21.txt` |
| DAN-22 | Pass | Airplane mode alone turned the app offline: only the Offline section; back online the message and an enabled Sign in return | `log-DAN-22.txt` |
| DAN-23 | Pass | Sign in on the message: back on Account, no loop | `log-DAN-23.txt` |
| DAN-23a | **Partial** | Order as expected, row `signed_out` while the form showed; link page 401 after sign-in (replica); re-enrolled 201 after opening `/`. See H1 | `log-DAN-23a.txt`, `DAN-23a-401.png` |
| DAN-24 | Pass | Step-up on invite, `disabled` button offline, press sends nothing, enabled after, back on the trip | `log-DAN-24.txt`, `DAN-24-offline-state.txt` |
| DAN-25 | Pass | Fresh `GET .../invites` 200, then the button `title` holds the link; the clipboard could not be read. "Copied!" caught on a second press; the first press's label was read after it expired (DAN-26 covers it) | `log-DAN-25.txt`, `DAN-25-after.txt` |
| DAN-26 | Pass | After revoke the message and nothing copied; after Sign in "Copied!" | `log-DAN-26.txt`, `DAN-26-copied.txt` |
| DAN-27 | Pass | Sign out: logout 204 clearing both, Access logout, "Signed out" screen, row `signed_out`, stores 0, enroll 201 on Sign in | `log-DAN-27.txt`, `idb-DAN-27.txt` |
| DAN-28 | Pass | "This device" row runs the normal sign-out; audit "signed out the installed app" | `log-DAN-28.txt`, `audit-DAN-28.txt` |
| DAN-29 | Pass | Offline sign-out then launch: logout 204 first, then the Access logout once, row `signed_out` | `log-DAN-29.txt`, `idb-DAN-29.txt` |
| DAN-30 | Pass | The tab's sign-out ended the device (204, cleared); the app showed "Signed out" in about 4 s; re-enrolled with one new row. Logout pair twice in the log | `log-DAN-30.txt` |
| DAN-31 | Pass | Different user: owner's row `signed_out`, trips gone, app enrolled as `other@trips.test`. The enrollment came before the app was opened, from the backgrounded app page (inferred from the code) | `log-DAN-31.txt`, `idb-DAN-31-tab.txt` |
| DAN-32 | Pass | Switch off: 404 `off`, repeated under `/api/`, one enrollment attempt 404, then nothing under `/api/device/` | `log-DAN-32.txt` |
| DAN-33 | Pass | Off, Sign out: logout 404 `off` twice, old row still active, no enrollment | `log-DAN-33.txt`, `log-DAN-33b.txt` |
| DAN-34 | Pass | Statement, switch on, key removed: enroll 201, earlier row `admin`, one new row | `log-DAN-34.txt`, `rows-DAN-34.txt` |

### Desktop Chrome

Evidence files are in `run-desktop/`. Counts: 40 Pass, 1 Partial (DDT-23a).

| Step | Status | What was seen | Evidence |
|---|---|---|---|
| DPRE-01 | Pass | Restart, reset, build A, online, status; build B `v0252d0c` | `DPRE-01.txt` |
| DPRE-02 | Pass | New profile directory, Chrome 158 started by the driver, one stack | `DPRE-02.txt` |
| DPRE-03 | Pass | Run order followed; build A restored at the end | `DPRE-03.txt` |
| DDT-01 | Pass | Files 200 with no `CF_Authorization`, login, back on the trip | `DDT-01.log` |
| DDT-02 | Pass | Tab: "No devices are signed in.", nothing under `/api/device/`, no row | `DDT-02.log` |
| DDT-03 | Pass | `PWA.install` (native prompt not accepted by the harness); enrollment in order with both cookies and paths; `document.cookie` empty | `DDT-03.log`, `DDT-03.cookies` |
| DDT-04 | Pass | One row "Mac, Chrome" with "This device" | `DDT-04.rows` |
| DDT-04a | Pass | Normal tab beside the app: `/api/` only, no `trips_session`, no mark, same row | `DDT-04a.log` |
| DDT-05 | Pass | Confirm and Cancel; nothing sent | `DDT-05.log` |
| DDT-06 | Pass | Window closed and launched: no login, first request 200, same row | `DDT-06.log` |
| DDT-07 | Pass | Chrome quit and restarted: no login, first request 200, cookies persistent | `DDT-07.log` |
| DDT-07a | Pass | Flag removed: orphan logout 204, enroll 201, old row `signed_out`, one new row | `DDT-07a.log` |
| DDT-08 | Pass | Aged: one 401, one exchange 200, repeat 200, same device id | `DDT-08.log` |
| DDT-09 | Pass | Aged with Account open, Sync now: button "Syncing..." then "Sync now" in about 130 ms (in-page recorder), one exchange 200 | `DDT-09.log`, `DDT-09.rec` |
| DDT-10 | Pass | Idle 29 days: no login, one exchange 200 | `DDT-10.log` |
| DDT-11 | Pass | Idle 31 days and revoked: exchange 401, one automatic login, enroll 201, old row `idle` | `DDT-11.log`, `DDT-11.audit` |
| DDT-12 | Pass | Absolute limit: old row `max_age`, audit `revoke` and `create` | `DDT-12.log`, `DDT-12.audit` |
| DDT-13 | Pass | Access revoked: no banner, no login, every request under `/api/device/` 200 | `DDT-13.log` |
| DDT-15 | Pass | Build B: footer `v0252d0c`, files static, no login request, same row | `DDT-15.log` |
| DDT-14 | Pass | Row ended and Access revoked: 401, exchange 401, banner with Sign in, no move in 30 s, Sign in returns to the trip, enroll 201. Banner text uncaptured | `DDT-14.log`, `DDT-14.rows` |
| DDT-16 | Pass | Shell device ended from the list: 204, reason `user`, shell me 401 `session`, exchange 401. The refusals are only in the raw log (09:19:11) | `DDT-16.log` |
| DDT-17 | Pass | Incognito context ended the shell's device; the app's stale `DELETE` 404 with no `X-Trips-Device` | `DDT-17.log`, `DDT-17-inc.log` |
| DDT-18 | Pass | Admin "Devices": stale row 404, then 204 with reason `admin` | `DDT-18-stale.log`, `DDT-18.log` |
| DDT-19 | Pass | Admin list 204; app 401, exchange 401, banner, +30 s me 200, banner gone, enroll 201. Banner text was read and its file overwritten later | `DDT-19.log`, `DDT-19-list.txt` |
| DDT-20 | Pass | Feeds and title-change detail as the step words them. The "signed out the installed app" line exists before DDT-27, from DDT-07a's orphan logout | `DDT-20-entity-device.txt`, `DDT-20-channel-installed.txt` |
| DDT-21 | Pass | Link another email after revoke: "Sign in again to do this", `link-token` 302 | `DDT-21.log` |
| DDT-22 | Pass | DevTools offline fired `offline` and the page went offline by itself; back online the message and an enabled Sign in return. Repeated after a harness fault | `DDT-22.log`, `DDT-22-offline.txt` |
| DDT-23 | Pass | Sign in on the message: back on Account, no loop | `DDT-23.log` |
| DDT-23a | **Partial** | Order as expected, row `signed_out` while the form showed; link page 401 after sign-in (replica); re-enrolled 201 after opening the app. See H1 | `DDT-23a-form.log`, `DDT-23a-worker-jwt-only.txt` |
| DDT-24 | Pass | Step-up on invite, `disabled` button offline, a real click leaves the URL unchanged, enabled after, back on the trip. Screenshots deleted (invite link on screen) | `DDT-24-offline.log`, `DDT-24-offline.txt` |
| DDT-25 | Pass | One press: `GET .../invites` 200, "Copied!" (recorder), clipboard holds `/invite/<token>`. Needs focus emulation (harness) | `DDT-25.log`, `DDT-25.rec` |
| DDT-26 | Pass | After revoke the message and nothing copied; after Sign in "Copied!" | `DDT-26.log`, `DDT-26-copy.log` |
| DDT-27 | Pass | Sign out: logout 204 clearing both, Access logout, "Signed out" screen, row `signed_out`, stores 0, no cookies | `DDT-27.log`, `DDT-27.idb` |
| DDT-28 | Pass | "This device" row runs the normal sign-out; audit "signed out the installed app" | `DDT-28.log`, `DDT-28.audit-text` |
| DDT-29 | Pass | Offline sign-out. With the app left open the pending sign-out ran at the `online` event; DDT-29b closed the app while offline and showed the launch path: logout 204 first | `DDT-29.log`, `DDT-29b.log` |
| DDT-30 | Pass | The tab's sign-out ended the device; the app showed "Signed out" in about 0.2 s; re-enrolled with one new row | `DDT-30.log`, `DDT-30.rows` |
| DDT-31 | Pass | Different user: owner's row `signed_out`, trips gone, app enrolled as `other@trips.test`. The second window's logout carried no cookies | `DDT-31.log`, `DDT-31.sql` |
| DDT-32 | Pass | Optional. With `/api/device/*` blocked: "Signed out", stores wiped, Access logout ran; unblocked, the first request is logout 204, row `signed_out` (H6). Run with the shared tab closed | `DDT-32-blocked.log`, `DDT-32.log` |
| DDT-33 | Pass | Switch off: 404 `off`, repeated under `/api/`, one enrollment attempt 404, then nothing under `/api/device/`, also after a reload | `DDT-33.log`, `DDT-33-reload.log` |
| DDT-34 | Pass | Off, Sign out: logout 404 `off` twice, old row still active, no enrollment | `DDT-34-signedout.log` |
| DDT-35 | Pass | Statement, switch on, key removed: enroll 201, earlier row `admin`, one new row | `DDT-35.log`, `DDT-35-before.rows` |

## Partials and findings

### Partials

All five are explained and agreed by the reviewer, checked against the raw request logs (`/Users/viki/trips-device-run/stacks/<stack>/state/requests.jsonl`).

1. **DIP-23a, DAN-23a, DDT-23a: harness limit (replica), not a product failure.** `jwtOnlyMiddleware` (`api/src/middleware/auth.ts:264-305`) takes the `CF_Authorization` cookie when there is no `Cf-Access-Jwt-Assertion` header, fails to verify it and answers 401; the `DEV_MODE` branch is never reached. It is unchanged from the base commit `fbeb7ad`. Real Access sends a valid `Cf-Access-Jwt-Assertion` and production has no `DEV_MODE`. What this branch added was seen in order on all three devices: link-token 200, logout 204 carrying and clearing both cookies, then the Access logout, then the link URL 302; the row `signed_out` while the form showed; re-enrolled 201 afterwards. Proof of the rest ("Already Linked", "Go to Trips") would need the stand-in to drop its own `CF_Authorization` on the Access-entrance paths. Evidence: `run-iphone/DIP-23a-log.txt`, `run-android/log-DAN-23a.txt`, `run-desktop/DDT-23a-form.log`, `run-desktop/DDT-23a-worker-jwt-only.txt`.
2. **DAN-14: harness (driver).** `signIn()` builds `next` from `location.pathname` at the call. Try 1's window reached `/` by an in-page navigation (no document request between 09:32:20 and 09:33:10), most likely the "← Back to Trips" link directly under the banner. Try 2, and the iPhone and desktop runs, returned to the trip page. The runner suspected tap precision; the reviewer's reading of the log stands. Evidence: `run-android/log-DAN-14-try1.txt`, `run-android/log-DAN-14t2.txt`, `run-android/DAN-14t2-c.png`.
3. **DAN-19: checklist.** Chrome reloaded the app's page on return (raw log `GET /admin` 304 at 09:43:53.561, before the device 401), so the return was a start: device 401, exchange 401, Access me 200, enroll, no banner. That is TDD 10.3 and 10.4 step 5. Try 2 (an end from the shell, app in front) showed every expected result: `run-android/log-DAN-19b.txt`. DIP-19 hit the same on its first try.

### Weak passes

The status stands; the evidence is thinner.

- Banner text uncaptured in DIP-14, DIP-19, DDT-14 and DDT-19. The logs carry the mechanics; the only banner capture is `run-android/DAN-14t2-c.png` (iPhone has screenshots `dip14-banner.png` and `dip19-banner.png` that the reviewer did not count as text).
- DAN-25: the label was read after "Copied!" expired (DAN-26 covers it).
- DIP-16: the shell file shows the second call; the real refusal is in `run-iphone/DIP-16-log.txt` at 09:33:50.
- DDT-16: the refusals are only in the raw log at 09:19:11.976 and .989.
- DIP-29: the empty `trips` store is asserted with no file.
- DAN-19: the Incognito columns were not saved.

### P1. The device tables hide Sign out on a phone

**Severity:** low. **New on this branch.** **Seen on:** Android (DAN-05; evidence `run-android/DAN-05-a.png`).

On a phone the device tables in Account and Admin put "Sign out" off screen: `DevicesSection.tsx` wraps the table in `overflow-x-auto` and the date cells are `whitespace-nowrap`. The row's Sign out and its confirm start off screen and are reached by scrolling the table sideways. The same pattern exists at the base commit for Connected apps and the Admin tables.

**Fixed after the run** by the orchestrator: "Signed in" is hidden below the `sm` breakpoint and "Last active" may wrap. This is CSS only and was **not re-run on a device**.

### Pre-existing observations, none new on this branch

- **iPhone "Participants overflows 402 pt":** Safari's focus zoom on the Name input (`text-sm`). The same at `fbeb7ad`.
- **Banner and Activity position:** the banner is at the top of the page while the Activity section is at the foot.
- **A second window of the origin also runs the logout trip**, so the logout and the Access logout appear twice (DIP-30, DAN-30, DDT-30, DDT-31, DDT-32). Added to the checklist.
- **Two "Olivia Owner (me)" participant rows** on the Lisbon trip come from the seed data.

### Evidence hygiene

Three Android screenshots that showed throwaway invite links were deleted by the orchestrator. `run-desktop/profile/` holds a live cookie store of the throwaway replica. Nothing of the evidence is in the repository.

## Checklist corrections

Applied to `DEVICE_SESSION_CHECKLIST.md` after the run, from the reviewer's list. None changes a status.

| Step | Correction |
|---|---|
| DIP/DAN/DDT-23a | Stop at the login form and read the rows; on the replica the link page then answers 401 (not a result); close the app and open it; the enrollment is read at the launch |
| DIP/DAN/DDT-19 | Split into Part A (the list: columns, `DELETE /api/admin/devices/<id>` 204, a start that enrolls again passes) and Part B (the banner: the app stays in front, the device is ended from the shell) |
| DIP/DAN/DDT-14 | Scroll to the top, save the banner's text, press the banner's own "Sign in"; "← Back to Trips" goes to the Dashboard |
| DAN-22, DDT-22 | Airplane mode or DevTools emulation fires `offline` by itself; press "Sync now" only if no banner shows |
| DAN-29, DDT-29 | Close the app while still offline; left open, the app runs the pending sign-out at the `online` event (also a pass) |
| DIP/DAN/DDT-20 | The orphan ending of step 07a, read again in step 28 |
| DIP/DAN/DDT-24 | Read `location.href` before and after the press: the log cannot show it while the stack refuses connections |
| DAN-30, DAN-31, DDT-30, DDT-31, DDT-32 | Every open window of the origin reacts to a sign-out; the logout can appear twice; run DDT-32 with no other window open |
| DAN-06 | Home, then `adb shell am force-stop com.android.chrome` |
| DIP/DAN/DDT-16 | Save the shell's first `me` and `exchange` answers; a second call answers `no-token` |

## Not covered by the device run

- **H2 on the replica.** Under `DEV_MODE` there is no token `iat`, so the newer-login rule cannot be shown. The API tests cover it and DPE-04 shows it on `<host>`.
- **Several refused requests sharing one exchange on a device.** Each step produced a single 401. Covered by the web tests (`web/test/api.test.ts`, the H2 cases) and by the Phase 2 live check (four concurrent 401s, one exchange: `DEVICE_SESSION_SWARM_LOG.md` row 37).
- **`Secure` and the `__Secure-` prefix over https.** The replica runs on `http`. The tests cover the attributes (FDD 10 16).
- **Part 2** (the deployed host, signed out) and **Part 3** (a person, on `<host>` and on a real phone), below.
- **The CSS fix for P1** was not re-run on a device.
- **A real iPhone after 8 days** (DPE-03) and the real day passing (DPE-02): the replica ages a row in the database.

## Acceptance mapping

One row per criterion of FDD 10, with the checklist's mapping. "Tests" are the automated suites of TDD 12.1; they were not re-run for this document.

| # | A/M | Steps and results | Verdict |
|---|---|---|---|
| 1 | M | DIP-01, DAN-01, DDT-01: pass | Met on the replica. DHO-05 and DPE-05 on `<host>` still to run. |
| 2 | A | none (tests) | Met by the tests. |
| 3 | M | DIP-02 to 04, DIP-11, DAN-02 to 04, DAN-04a, DAN-11, DDT-02 to 04, DDT-04a, DDT-11: pass. DIP-19, DAN-19, DDT-19: DIP-19 and DDT-19 pass, DAN-19 partial | Met on the replica: no prompt, one row, and a tab never enrolls (DIP-02, DAN-02, DDT-02, DAN-04a, DDT-04a). DPE-01 on `<host>` still to run. |
| 4 | A | none (tests) | Met by the tests. |
| 5 | A | DIP-08, DIP-09, DAN-08, DAN-09, DDT-08, DDT-09: pass | Met. One exchange replaces both cookies; the open-app case shows no banner. |
| 6 | M | DIP-08, DAN-08, DDT-08: pass | Met on the replica with an aged row. The real day is DPE-02. |
| 7 | A | DIP-10, DIP-11, DAN-10, DAN-11, DDT-10, DDT-11: pass | Met: idle 29 renews, idle 31 ends with reason `idle`. |
| 8 | A | DIP-10, DAN-10, DDT-10: pass | Met: `last_seen_at` moved forward. |
| 9 | A | DIP-12, DAN-12, DDT-12: pass | Met: absolute limit ends with reason `max_age`. |
| 10 | A | none (tests) | Met by the tests. |
| 11 | A | DIP-27, DIP-28, DAN-27, DAN-28, DDT-27, DDT-28: pass | Met: logout 204, both cookies cleared, row `signed_out`, stores 0. |
| 12 | A | DIP-14, DIP-16, DAN-16, DDT-14, DDT-16: pass. DAN-14, DAN-19: partial. DIP-19, DDT-19: pass | Met. The next request after an ending fails with the banner. DAN-14 and DAN-19 are harness and checklist (see Partials). |
| 13 | A | none (tests) | Met by the tests. |
| 14 | A | none (tests) | Met by the tests. |
| 15 | A | DHO-10 to DHO-16 on `<host>` | Tests pass; the host probes are Part 2. |
| 16 | A | DIP-03, DAN-03, DDT-03: pass | Attributes met on `http` (no `Secure`, no prefix, paths and `HttpOnly; SameSite=Strict` seen). `Secure` and `__Secure-` rest on the tests. |
| 17 | A | DHO-11, DHO-12 on `<host>` | Tests pass; the host probes are Part 2. |
| 18 | A | DIP-20, DAN-20, DDT-20: pass | Met: Channel "Installed app", Entity type "Device", headlines worded as the step says. |
| 19 | M | DAN-30, DDT-30: pass | Met on Android and desktop Chrome (the tab's sign-out ended the app's device). |
| 20 | M | DIP-31 to DIP-33, DAN-32 to DAN-34, DDT-33 to DDT-35: pass | Met: with the switch off the app works on the Access session, one enrollment attempt and nothing under `/api/device/`; switching on enrolls (201). |
| 21 | M | DIP-15, DAN-15, DDT-15: pass | Met: build B reaches the app with no login. DPE-05 on `<host>` still to run. |
| 22 | A+M | DIP-21 to DIP-26, DAN-21 to DAN-26, DDT-21 to DDT-26: pass. DIP-23a, DAN-23a, DDT-23a: partial | Met. The link flow's device ending is shown up to the login form; the rest is the replica's limit (H1). |

FDD 12, items to verify:

| Item | What | Result |
|---|---|---|
| 1 | Narrowed Access application | DHO-05, Part 2. Not in this run. |
| 2 | Bypass precedence | Confirmed on the live host at Checkpoint A, signed out (`DEVICE_SESSION_SWARM_LOG.md` rows 47 and 48). Not repeated in this run. |
| 3 | Cookies in the installed app on iOS | Confirmed on the iOS Simulator (DIP-06, DIP-07, DIP-07a) and the Android emulator and desktop (DAN-06, DAN-07, DAN-07a, DDT-06, DDT-07, DDT-07a). DPE-03 on a real iPhone, 8 or more days: still to run. |
| 4 | Cookies set by a background request | Confirmed on all three (DIP-03, DIP-08, DAN-03, DAN-08, DDT-03, DDT-08). DPE-01 on `<host>` still to run. |
| 5 | Pages and `index.html` | DIP-15, DAN-15, DDT-15: pass. `PWA_DEVICE_CHECKLIST.md` OP-01 and OP-02 are its own. |
| 6 | D1 conditional `UPDATE ... RETURNING` | Tests on local D1; DPE-02 shows a rotation on production D1. |

## Still to run on the deployed host

**Part 2, the orchestrator, with `curl`, signed out.** DHO-01 to DHO-05 were seen at Checkpoint A (the 200 of DHO-04 and DHO-01 to DHO-03: `DEVICE_SESSION_SWARM_LOG.md` rows 47 and 48), and are repeated if the Bypass application is ever re-created. To run once the `DEVICE_SESSIONS` switch is set (Checkpoint B):

- DHO-04's header check and DHO-05 (the Access login and logout redirects)
- DHO-10 (the exchange address: 401 `no-token`), DHO-11 (no client header, no `Origin`, a foreign `Origin`: 403), DHO-12 (me and trips on the device entrance), DHO-13 (the paths outside the allow-list), DHO-14 (mixed case), DHO-15 (dot segments), DHO-16 (enrollment and the API stay behind Access), DHO-17 (the page)

**Part 3, a person.** The operator's actions DOA-01 to DOA-04 are actions, not checks. The checks, each needing a signed-in session on `<host>` or days on a real phone:

- DPE-01: the installed app listed as "This device", and a tab adds no row (FDD 10 3; FDD 12 item 4)
- DPE-02: the next day, no login, "Last active" moves (FDD 10 6; FDD 12 item 6)
- DPE-03: a real iPhone after 8 or more days (FDD 12 item 3)
- DPE-04: the newer-login rule, H2 (FDD 10 12; TDD 10.4b H2)
- DPE-05, optional: a deep link signed out, and a new build reaching the installed app (FDD 10 1, 21)

The checks that revoke the Access session in `PWA_DEVICE_CHECKLIST.md` (IP-35 to IP-39, AN-34 to AN-38, DT-38 to DT-42) do not apply to an installed app that has a device; DIP-13, DAN-13 and DDT-13 replace them (`DEVICE_SESSION_CHECKLIST.md`).
