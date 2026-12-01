# Functional Design Document: Device Sessions

Status: Draft, 2026-11-28. Follows from `specs/PWA_FDD.md` section 12, where the session length for the installed app was left open. Decisions 2026-11-28: the installed app gets a long-lived device token that is exchanged for sessions of standard length; the token expires after 30 days without activity, not 30 days after sign-in; this is a feature of its own, specified apart from the offline PWA; the app's files leave Cloudflare Access; the absolute limit is 180 days; the hosting change is made first, before the offline PWA is built.

This feature has no PRD. This document carries the requirements and the functional design. Module-level detail is in `specs/DEVICE_SESSION_TDD.md`.

Code facts below were checked against the repository on 2026-11-28 (`main` at `d366376`). Nothing in this document has been built or tried out. Section 12 lists what must be confirmed on real devices and in Cloudflare before the design is locked.

## 1. Overview

Today a person stays signed in for as long as the Cloudflare Access session lasts, 24 hours by default, on every browser alike. For someone who has installed the app on their phone that means a trip to the login page most days.

With this feature the installed app holds a **device token**. Whenever its session has run out, the app trades the token for a new session of standard length, without a login. The token stays valid as long as the app keeps being used: it expires 30 days after the last activity. A browser tab gets no token and keeps the standard Access session.

To make this possible the app's own files move out from behind Cloudflare Access, and the installed app talks to the API through a second entrance that the Worker guards itself.

Terms:

- **Device**: one enrollment of one installed app on one browser profile.
- **Device token**: the long-lived secret held by that device. It is used only to get a session.
- **Session**: the short-lived secret that authorizes API requests from the device. Standard length, 24 hours.
- **Enrollment**: creating a device after a normal Access sign-in.
- **Exchange**: trading the device token for a new session and a new device token.
- **Access entrance**, **device entrance**: the two ways into the API (6.1).

## 2. Goals

- A person who opens the installed app at least once in 30 days is not asked to sign in again, up to the absolute limit in 5.2.
- The long-lived token exists only on devices where the app was installed and signed in. A browser that only ever used a tab never holds one.
- Every session that carries authority is of standard length. The long-lived token can do one thing: get a session.
- A device can be signed out from that device, from the person's other devices, and by an admin, and it takes effect at once.
- Removing a user, or changing their role or trip membership, takes effect on the next request, as it does today.
- Browser tabs keep the Access session and its length.
- The installed app keeps receiving new builds without a login.

## 3. Non-Goals

- A long session for browser tabs.
- Replacing Cloudflare Access. It remains the only way to prove who someone is. Enrollment requires an Access sign-in.
- Proving to the server that a request comes from an installed app. That cannot be done (4.3).
- Binding the token to hardware. Recorded as a possible later step (13).
- Offline sign-in. Without a connection nothing here runs, and the saved trips of `specs/PWA_FDD.md` are shown as that document describes.
- Any change to the MCP server, OAuth grants or service tokens.

## 4. Background and Constraints

### 4.1 Sign-in today

- The "Trips" Cloudflare Access application covers the whole hostname: the app's files and the API. A request without a valid `CF_Authorization` cookie is redirected to the Access login.
- Two more Access applications exist on the hostname: a Bypass for `/api/eval/*` and an "Allow Everyone" application for `/api/auth/invite/*` and `/api/auth/link*`, and optionally the invite page `/invite/*` (`README.md`, "Cloudflare Access configuration").
- The Worker does not rely on the edge alone. `authMiddleware` (`api/src/middleware/auth.ts`) verifies the Access token itself, looks the user up by email on every request, and answers `401` when the user is unknown.
- The repository is public. The web app's source can be read by anyone.

### 4.2 Why Access alone cannot do it

| Fact | Consequence |
|---|---|
| Access session lengths are set per application or per policy. Access has no notion of "installed app". | A setting cannot give the installed app a longer session than a tab. |
| Access starts a session only from a login, from its own account-wide session, or from a machine credential. | A token of ours cannot be turned into an Access session. The session it is traded for has to be our own. |
| Access rejects a request without its cookie before the Worker sees it. | Requests that carry our session need a path that Access lets through, where the Worker is the only guard. |
| The app's files are behind Access too. | An installed app with our session but no Access session could not load or update its own files. They have to be reachable without Access (5.1). |

### 4.3 Platform facts

| Fact | Consequence |
|---|---|
| On Android and desktop Chrome an installed app and a browser tab share cookies and storage. On iOS they are separate. | "Installed app only" is a rule the app follows, not something the server can enforce. What the server does guarantee is that a device token is created only on request, and only the installed app requests one. |
| A cookie marked `HttpOnly` cannot be read by page scripts. | Both secrets are such cookies. A script injected into the page cannot copy them. |
| A cookie's `Path` limits where the browser sends it. | The device token is sent to the exchange and sign-out addresses and nowhere else. |
| The server sees activity only when a request arrives. | Using the app offline does not count as activity (5.5). |

## 5. Functional Design

### 5.1 Hosting change: the app's files leave Access

The "Trips" Access application is narrowed from the whole hostname to `/api/*`. The HTML, scripts, styles, fonts, icons, manifest and service worker are then served to anyone.

| | Before | After |
|---|---|---|
| App files | Signed-in users only | Public |
| API (`/api/*`) | Access, then the Worker | Unchanged |
| A signed-out visitor at `/` | Access login | The app loads, finds no session and goes to the Access login by itself |
| Trip data without a session | None | None |

- **What becomes public** is the built form of source code that is already public. No trip data, no user data and no key is in those files.
- **Sign-in becomes a step the app takes.** With the files public, loading a page no longer triggers the Access login. The app sends the browser to a new address, `/api/auth/login?next=<path>`. It is behind Access, so Access shows its login, and the Worker then returns the browser to `next`. A first load without a session goes there automatically, so a visitor still lands on the login as today, one short page load later.
- **Why not keep the files behind Access.** The installed app would then load from its saved copy only, and would receive a new build only after a real Access sign-in. Someone who uses the app every week might not get a fix for months.

This step ships first, before the offline PWA is built (9). The offline documents already assume it (11).

### 5.2 Lifetimes

| Item | Lifetime | Notes |
|---|---|---|
| Session | 24 hours from the exchange | Standard length. Not extended by use. |
| Device token, idle limit | 30 days after the last activity | Sliding. Each use of the app moves it forward (5.5). |
| Device token, absolute limit | 180 days after enrollment | After that, one Access sign-in and a new enrollment. Operator setting; can be turned off (13). |

All three are Worker settings (8).

### 5.3 Enrollment

The installed app enrolls itself. There is no prompt: installing the app was the choice, as in `specs/PWA_FDD.md` 5.6.

- **When:** at a start of the installed app that has an Access session and no working device session.
- **How:** the app asks the Access entrance for a device. The Worker knows the user from the Access token, creates the device and sets the two cookies.
- **Who cannot enroll:** a request authenticated by a service token, and a user the Worker does not know.
- **Label:** each device gets a label from its browser and platform at enrollment, such as "iPhone, Safari" or "Android, Chrome". It is used in the device list (5.7).
- **Limit:** 20 active devices per user. A 21st enrollment signs out the device that has been idle longest.
- **Browser tabs never ask.**

### 5.4 Launching the installed app

| Situation | What happens | What the person sees |
|---|---|---|
| Session still valid | The app loads its data. | The app |
| Session expired, device token valid | Exchange: new session, new device token. Then as above. | The app. No login. |
| Device token idle for more than 30 days, past the absolute limit, signed out elsewhere, or missing | Exchange is refused. The app needs a sign-in: it goes to the Access login (automatically at launch, by the rules of `specs/PWA_FDD.md` 5.7), and after it the app enrolls again. | The Access login, once |
| The user was removed from the app | Session and exchange are refused. After the Access login the app says the account has no access. | Login, then "no access" |
| No connection | Nothing here runs. | Saved trips, as in `specs/PWA_FDD.md` |
| Device sessions turned off by the operator | The installed app uses the Access session like a tab. | As today |

A session that runs out while the app is open is renewed the same way, in the middle of whatever request found it expired. The request is then repeated once. The person notices nothing.

### 5.5 What counts as activity

Any request the installed app makes with a valid session counts, and a launch with a connection always makes one. The time is recorded at most once an hour.

- Opening the app on day 29 moves the expiry to day 59.
- Using the app offline does not count. The server cannot see it. A phone that is offline for more than 30 days needs one sign-in when it is back. `specs/PWA_FDD.md` removes saved trips after the same 30 days without a sync, so the two limits fall together.
- The exchange itself counts.

### 5.6 Sign-out, other users, account changes

| Event | Effect on the device |
|---|---|
| Sign out in the installed app | The device is ended on the server, both cookies are removed, saved trips are wiped, and the Access session is ended as today. |
| Sign out in the installed app without a connection | Saved trips are wiped at once. The device is ended on the server at the next start with a connection, before anything else. Until then the token still exists. *(Added 2026-11-30.)* The same holds when the sign-out reached the server but the server could not end the device (an outage): the app no longer uses the device, never replaces it, and ends it at the next start of the app or a tab in that browser. If that browser is never opened again, the device lasts until the idle limit; the device lists and the operator's sign-everyone-out statement end it. |
| Sign out in a browser tab of the same browser (Android, desktop) | The same as signing out in the app. One sign-out ends everything in that browser. |
| A different user signs in in a tab of the same browser | The tab ends the device along with wiping the saved trips. The installed app then enrolls as the new user. |
| Starting an account link from the Account page (added 2026-11-30) | The device is ended, with the saved trips, before the page leaves for the link login. When the app comes back it enrolls as whichever user is then signed in. Without this the device would still belong to the first user and the link would never be offered. |
| Sign-out pending from an earlier offline sign-out (added 2026-11-30) | At the next start with a connection the device is ended first, before the Access session is checked. That start never enrolls. |
| "Sign out" for a device in the device list | That device is ended at once. Its next request is refused. *(Amended 2026-12-01, user decision.)* It cannot enroll again without an Access login made after it was ended. For a lost phone, also revoke the user's Access session in Cloudflare Zero Trust: an Access session that is still alive can be renewed by Access without a login. |
| An admin removes the user, or two accounts are merged | Every device of the removed account ends with it. |
| An admin changes the user's role, or a trip membership changes | Takes effect on the next request. The device stays. |

### 5.7 Signed-in devices

- **Account page**, new section "Signed-in devices": one row per active device with its label, when it signed in, when it was last active, a "This device" mark, and "Sign out". It works from a tab and from the installed app.
- **Admin page**, new section "Devices": the same list for all users, with the user's name and email, and "Sign out".
- Ended devices are not listed.

### 5.8 Connection states

The three states of `specs/PWA_FDD.md` 5.4 stay as they are. For the installed app with a device:

| Answer from the device entrance | State |
|---|---|
| Any answer with a valid session | `live` |
| Session refused, exchange succeeds | `live`. The request is repeated. |
| Session refused, exchange refused | `signin_needed` |
| No answer | `offline` |

"Sign in" in the banner goes to `/api/auth/login?next=<this page>`.

### 5.9 Browser tabs

A tab keeps using the Access entrance and the Access session. Two things change for it, both from 5.1: the page loads before the login appears, and "Sign in" is the login address. A tab never enrolls, never uses the device entrance for data, and holds no device token of its own making.

## 6. Design Approach

### 6.1 Two entrances to one API

| Entrance | Path | Cloudflare Access | The Worker accepts |
|---|---|---|---|
| Access entrance | `/api/*` | Login required, as today | The Access token. Nothing else. |
| Device entrance | `/api/device/*` | Bypass | The session cookie. Nothing else. |

Both lead to the same routes and the same code. The device entrance reaches only what the app needs: trips and everything under them, admin, the user's own account, and the session addresses. It does not reach the External Evaluation endpoints, invites, account linking, MCP, or the API documentation.

*Amended 2026-11-30 (device swarm, Phase 0, gap 7; decided by the user the same day on the design security review).* "Account linking" above means the link pages a person signs in to (`/api/auth/link*`), and "invites" the invite pages and invite acceptance (`/api/auth/invite/*`). Both stay off the device entrance. Beyond that, **a device can never create an identity or a credential that outlives it.** The device entrance reaches:

- trips and everything under them, except creating an invite and adding or changing a participant's linked account (added 2026-11-30);
- the user's own account: the profile, Connected apps (listing and revoking), the device list, and reading email addresses;
- for admins, every Admin page read, revoking grants, and the device list.

These need a fresh Access sign-in, even in the installed app: creating a link token and linking accounts, removing an email or making one primary, creating, changing, removing or merging users, creating or removing service identities and OAuth clients, creating a trip invite, and linking a trip participant to an account. In the installed app, such an action shows "Sign in again to do this" with a "Sign in" button that returns to the same page. Without this, someone holding a stolen or unlocked phone could link their own email to the account or make themselves an admin, and keep that access after the device is signed out. Starting a link ends the device first (5.6).

Each entrance takes exactly one kind of credential. An Access token presented at the device entrance is ignored, and so is a session cookie at the Access entrance. Neither is a fallback for the other.

### 6.2 Components

| Component | Where | Responsibility |
|---|---|---|
| Cloudflare Access | Dashboard | "Trips" narrowed to `/api/*`. New Bypass application for `/api/device/*`. |
| Login address | `api/`, Access entrance | `/api/auth/login`: returns the browser to the app after the Access login. |
| Device store | `api/`, D1 | One row per device: user, label, hashes of the two secrets, times, how it ended. |
| Device service | `api/` | Enroll, exchange, check a session, end a device, list. |
| Entrance handling | `api/` | Tells the two entrances apart and picks the credential check. |
| Session addresses | `api/`, device entrance | Exchange, sign out. Enrollment is on the Access entrance. |
| Device list | `api/` and `web/` | Account and Admin sections. |
| App client | `web/` | In the installed app: which entrance to use, exchange on a refused session, enroll, sign out. |

### 6.3 The two secrets

| | Device token | Session |
|---|---|---|
| Purpose | Get a session | Authorize API requests |
| Form | 256 random bits | 256 random bits |
| Kept by the server as | A SHA-256 hash | A SHA-256 hash |
| Cookie | `HttpOnly`, `Secure`, `SameSite=Strict` | The same |
| Sent to | `/api/device/session/*` only | `/api/device/*` only |
| Lifetime | 5.2 | 24 hours |

Neither secret is ever in a response body, a URL, a log line or an audit record. The page's scripts cannot read either. The app knows only that it has enrolled, through a flag of its own.

### 6.4 Rotation and reuse

- Every exchange replaces the device token. The old one stops working once the device has shown that it received the new one.
- If the reply to an exchange is lost on the way, the device still has the old token. It may use it once more, and gets a fresh pair.
- A token that was already replaced and retired, presented again, means two parties hold the same device. The device is ended at once, and whoever uses it next has to sign in.
- An exchange also replaces the session, so a session obtained with a stolen token dies at the owner's next exchange.

### 6.5 Records

- Enrolling a device and ending one are recorded in the audit history, with who, when, the device label and the reason it ended (signed out, ended from the list, ended by an admin, idle, absolute limit, reuse, device limit). Exchanges are not recorded one by one. The device row holds the last activity time.
- Changes to trip data made through a device carry a channel of their own in the audit history, with the device's id.

## 7. Security and Privacy

| Threat | What limits it |
|---|---|
| A script injected into the page tries to steal the token | Both secrets are `HttpOnly`. The script cannot read them. It can act while the page is open, as it can today with the Access cookie. |
| Another site makes the browser send requests | `SameSite=Strict` keeps the cookies off cross-site requests. The device entrance and enrollment also demand a header that only same-origin scripts can send, and check the request's origin. |
| The token is copied off the device | It works only at the exchange address. Each use replaces it, so the owner's next exchange either shuts the thief out or exposes the reuse and ends the device. |
| A phone is lost | Idle limit, absolute limit, "Sign out" from another device, removal by an admin. The phone's own lock is the first barrier. Saved trips on it are a separate matter, covered in `specs/PWA_FDD.md` 7. |
| A long session on a shared computer | A browser used only through tabs never holds a device token. |
| Guessing | 256-bit secrets. The exchange and enrollment addresses are rate limited per address. |
| The device entrance is not behind Access | The Worker authenticates every request there and reaches only the routes in 6.1. This is how the MCP hostname already works. Access keeps guarding the Access entrance and every sign-in. |
| A former user | The user row is checked on every request. Removing the user ends their devices. |
| The server's copy leaks | Only hashes are stored. A hash cannot be used as a token. |
| The app's files are public | They contain no data and no secret, and the source is public already. |
| A device is used to create lasting access (added 2026-11-30) | Linking, email changes, user and credential management, trip invites and linking a participant to an account need a fresh Access sign-in, not a device session (6.1). Accepted: an Owner's device can still change the role of a participant who is already linked to an account, raising access someone already has; it creates no new access. |
| A device is ended while the feature is off (added 2026-11-30) | Sign-out clears the cookies even then, and every device is signed out before the feature is switched on again. |

Further points:

- **Who you are is still decided by Access.** A device can only be created by a request that carries a valid Access token for a known user.
- **The server cannot tell an installed app from a tab** (4.3). On Android and desktop Chrome, someone with developer tools can use the installed app's device from a tab of the same browser profile. That is the same person on the same device.
- **Offline sign-out is delayed.** The cookie cannot be removed by the page, and the server cannot be told. The device ends at the next start with a connection (5.6).
- **Privacy.** A device row holds the label and three times. It holds no IP address and no location.
- **No configuration in source.** No key or secret is added. The lifetimes and the on/off switch are Worker variables.

## 8. Configuration and Operator Changes

**Cloudflare Access**

| Application | Path | Policy | Change |
|---|---|---|---|
| Trips | `<host>/api/*` | Allow, External Evaluation; Service Auth | Path narrowed from the whole hostname |
| Trips - Device sessions | `<host>/api/device/*` | Bypass | New |
| Trips - Eval | `<host>/api/eval/*` | Bypass | Unchanged |
| Trips - Invites & Linking | `<host>/api/auth/invite/*`, `<host>/api/auth/link*`, optionally `<host>/invite/*` | Allow, Everyone | Unchanged |

Session durations in Access are not changed.

**Worker**

- Variables: device sessions on or off (off by default), session length in hours, idle limit in days, absolute limit in days (0 turns it off).
- A fourth rate limiter binding for the session addresses.
- One D1 migration: the device table.
- No new secret.

**README**: the Access table, a "Device sessions" section, and the rollout notes.

## 9. Delivery Plan

The order across both features:

| Order | Work | Specified in |
|---|---|---|
| 1 | Hosting change: narrow the "Trips" application, add the login address, make the app go to it for sign-in | 5.1 here, TDD 4 |
| 2 | The offline PWA | `specs/PWA_FDD.md` 9 |
| 3 | Device sessions, steps 3 to 5 below | This document |

Steps for this feature:

1. **Verify.** Section 12. Items 1 and 5 before the hosting change, the rest before step 3.
2. **Hosting change.** Ships alone and first.
3. **API.** Device table, service, entrance handling, session addresses, audit, rate limit. Deployed switched off.
4. **App.** The installed app enrolls, uses the device entrance and exchanges. Switched on.
5. **Device lists and docs.** Account and Admin sections, README.

Steps 3 to 5 need the installed app of `specs/PWA_FDD.md` to exist.

## 10. Acceptance Criteria

A marks a criterion that can be covered by an automated test, M one that is checked by hand.

1. (M) With the hosting change, a signed-out browser loads the app's files and is sent to the Access login. After sign-in it returns to the page it asked for.
2. (A) `/api/auth/login` refuses to redirect anywhere but a path on the app.
3. (M) The installed app, opened signed in for the first time, appears in "Signed-in devices" without any prompt. A browser tab never appears there.
4. (A) Enrollment needs a valid Access token of a known user. A service token cannot enroll.
5. (A) With an expired session and a valid device token, a request to the device entrance succeeds after one exchange. Both cookies are replaced.
6. (M) The installed app, opened after more than 24 hours and less than 30 days, shows the app without a login.
7. (A) A device last active 31 days ago cannot exchange. One last active 29 days ago can, and afterwards expires 30 days from now.
8. (A) Activity moves the idle limit forward. The time is written at most once an hour.
9. (A) A device past the absolute limit cannot exchange, however recently it was active. With the limit off, it can.
10. (A) The previous device token works once more if the new one was never used. After the new session has been used, presenting the previous token ends the device.
11. (A) Sign-out ends the device: its session and its token are refused from then on, and both cookies are cleared.
12. (A) Ending a device from the Account list or by an admin makes its next request fail. A user can end only their own devices.
13. (A) Removing a user ends their devices.
14. (A) The device entrance ignores an Access token and the development header. The Access entrance ignores the session cookie.
15. (A) The device entrance answers "not found" for evaluation, invite, linking, MCP and documentation paths, and for everything when the feature is off.
16. (A) Both cookies are `HttpOnly`, `Secure` and `SameSite=Strict`, with the paths in 6.3. Neither secret nor its hash appears in any response body or audit record.
17. (A) A request to the device entrance or to enrollment without the client header, or with a foreign origin, is refused.
18. (A) Enrolling and ending a device each produce one audit record with the reason. A change made through a device is recorded with the device channel. *(Amended 2026-11-30: devices removed with their user, by a removal or a merge, are covered by that user's record; a device that idles out unobserved, and the operator's sign-everyone-out statement, write none. TDD 9.)*
19. (M) Signing out in a browser tab on desktop Chrome ends the installed app's device in that browser.
20. (M) With device sessions switched off, the installed app works on the Access session, as a tab does.
21. (M) After a deploy, the installed app runs the new build at its next launch with a connection, without a login.
22. (A) *(Added 2026-11-30.)* On the device entrance, the actions listed in 6.1 as needing a fresh sign-in are refused, and they work on the Access entrance. (M) In the installed app, such an action leads to the Access login and back to the same page.

## 11. Changes to the Offline PWA Design

The hosting change in 5.1 was accepted on 2026-11-28, and `specs/PWA_FDD.md` and `specs/PWA_TDD.md` were revised the same day to assume it: public app files, sign-in through `/api/auth/login`, no credentials on the manifest link, and a shorter verify list.

What this feature itself still changes in the offline design, when steps 3 to 5 are built:

| Offline PWA | Change |
|---|---|
| FDD 5.7, TDD 10.1: sign-out | Also ends the device (5.6 here). The connectivity check becomes the sign-out call itself. |
| FDD 5.7, TDD 10.1: a tab that wipes the store for a different user | Also ends the device. |
| TDD 5: API client | Chooses the entrance, and exchanges once on a refused session. |
| TDD 10.2: identity at start | Comes from the device entrance first, then from the Access entrance, followed by enrollment. |
| TDD 6.2: flags | One more: "this app has enrolled". |

*Amended 2026-11-30 (device swarm, Phase 0).* As built after the offline app's reviews, three more rows, specified in `specs/DEVICE_SESSION_TDD.md` 10.2 to 10.4:

| Offline PWA | Change |
|---|---|
| TDD 10.1, step 1: a pending sign-out | Ends the device first, then asks the Access entrance only. Never enrolls. |
| TDD 10.3: the link flow (`endForLink`) | Also ends the device. |
| TDD 6.2: flags | A second one: "do not try to enroll before this time", set for 24 hours when the operator has switched the feature off or the device's cookies did not stick. |

Enrollment runs at the end of a start that is about to show the app, after the checks that a sign-out did not begin meanwhile, and a sign-out waits for a running enrollment or exchange before it ends the device.

## 12. To Verify Before Build

1. **Narrowed Access application.** With "Trips" on `<host>/api/*`: the app's files load without a session, `/api/auth/login` shows the Access login and returns with a cookie that later `/api/*` requests carry, and `/cdn-cgi/access/logout` still works on the hostname.
2. **Bypass precedence.** `<host>/api/device/*` with a Bypass policy wins over `<host>/api/*`, and requests reach the Worker without a login.
3. **Cookies in the installed app on iOS.** `HttpOnly`, `SameSite=Strict`, path-scoped cookies set by the API are kept by the installed app across restarts and for longer than 7 days without a visit. Safari's 7-day limit applies to storage written by scripts. This confirms it does not touch these.
4. **Cookies set by a background request.** On iOS, Android and desktop the cookies set by the reply to the enrollment and exchange requests are stored and sent on the next request.
5. **Pages and `index.html`.** Cloudflare Pages serves the app's files the same way once they are public, including the service worker file with its headers.
6. **D1.** A conditional `UPDATE ... RETURNING` behaves atomically, which the exchange relies on. *Verified on local D1, 2026-11-30 (`specs/DEVICE_SESSION_SPIKE_RESULTS.md` item 1); not run on production D1.*

*Added 2026-11-30 to item 3:* the app's own flag that it has enrolled (script storage, which Safari may delete after 7 days) is also checked. If it is lost while the cookies stay, the app enrolls again and ends the orphaned device first, so the cost is one extra enrollment, not a second active device.

## 13. Decisions and Open Questions

| Question | Decision | Where |
|---|---|---|
| Long session for whom? | The installed app only. Tabs keep the Access session. | 5.9 |
| Mechanism | A device token exchanged for sessions of standard length. | 6 |
| Expiry | 30 days without activity, sliding. | 5.2, 5.5 |
| Separate from the offline PWA? | Yes: its own FDD and TDD. | |
| The app's files leave Access | Yes. The source is already public, and without it installed apps would not get new builds. | 5.1 |
| Absolute limit | 180 days after enrollment. An operator setting. | 5.2 |
| Order of work | Hosting change, then the offline PWA, then device sessions. | 9 |

Not yet confirmed. The draft's choice stands until someone says otherwise:

| Question | This draft | Alternative |
|---|---|---|
| Device list for admins (5.7) | Included. | Account page only in the first version. |
| Binding the token to a key kept on the device | Not in this version. It would make a copied cookie useless by itself, at the cost of a signing step in every exchange. | Add later if wanted. |

## 14. References

- `specs/PWA_FDD.md`, `specs/PWA_TDD.md`: the installed app, connection states, sign-in at launch, sign-out.
- `README.md`, "Authentication & Access Control": the Access applications.
- `api/src/middleware/auth.ts` (`authMiddleware`), `api/src/index.ts` (routing, the `/api` prefix), `api/src/db/schema.ts`, `api/wrangler.toml`.
- `specs/AUDIT_TDD.md`: audit events, channels, snapshot allow-lists.
- `specs/MCP_TDD.md`: the MCP hostname, where the Worker is already the only guard.
- Cloudflare: Access session management, application paths, Bypass policies.
