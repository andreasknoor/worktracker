# Implementation Notes — Deviations From the Handoff Package

This file tracks decisions made during implementation that deviate from, or
resolve open questions in, `README.md`, `CONCEPT.md`, `DATA_MODEL.md`,
`SESSION_LOGIC_SPEC.md`, and `API_CONTRACT.md`. Those files describe the
original plan; this file describes what actually got built and why, where it
differs.

## Per-device settings (idle threshold, poll interval)

**Decision:** `idleThresholdMinutes` and `pollIntervalSeconds` moved from the
global `settings` table to per-device columns on `devices`. Each tracker
installation can now be tuned independently.

**Why:** Requested during implementation — the original handoff package
assumed one global idle threshold. `CoreHoursStart`/`CoreHoursEnd` remain
global (dashboard-display concerns), and `startWithWindows` was dropped
entirely (see below).

**Consequence — session merging changed.** `CONCEPT.md`'s multi-device note
says to "merge overlapping/adjacent raw events across devices before running
the session calculator." That only works if all devices share one idle
threshold. With per-device thresholds, there's no single threshold a merged
raw-timestamp stream could be evaluated under. Instead:

1. Sessions are computed **per device**, each using that device's own idle
   threshold and its own effective resume-confirmation window
   (`effectiveResumeConfirmationWindow`, based on that device's poll interval).
2. The resulting per-device session lists are merged via
   `mergeSessions()` (`packages/core/src/sessionCalculator.ts`), which unions
   overlapping or touching (`gap <= 0`) session intervals across devices.

This still satisfies the "no double-counting when both devices are active
simultaneously" requirement (see the `mergeSessions` tests and
`test/routes/devices.test.ts`'s multi-device overlap test), just at the
session level instead of the raw-event level.

## D1 — Time zone

Single `APP_TIME_ZONE` env var (IANA, e.g. `Europe/Berlin`), threaded
explicitly through every day-boundary computation in `packages/core` (never
relying on the process's local time zone, since Vercel Functions run in a
fixed region). Defaults to `Europe/Berlin` in `src/server/config.ts` if unset.

## D2 — `startWithWindows`

Dropped entirely from `GET/PUT /api/settings/` and the dashboard UI.
Autostart is a purely local, per-OS tracker concern with no server-side
meaning in a multi-device model.

## D3 — Dashboard auth

**Verified against current Vercel docs:** Password Protection is not
available on the Hobby plan at all (Enterprise, or a paid Pro add-on only),
and Hobby's free "Vercel Authentication" never covers the production domain
— only preview/deployment URLs. So there is no platform-level way to gate a
Hobby production dashboard.

**Implementation:** hand-rolled gate in `src/server/auth.ts` — a single
shared secret (`DASHBOARD_PASSWORD` env var) compared in constant time,
backed by a stateless HMAC-signed session cookie (`DASHBOARD_SESSION_SECRET`
env var, `wtk_session` cookie, 30-day TTL). `/api/events` (device ingestion)
and `/api/auth/login` are excluded from the gate; every other `/api/*` route
requires a valid session cookie. The frontend (`public/js/app.js`) probes
`/api/stats/first-activity` on load and shows a login overlay on `401`.

## D4 — Sessions spanning midnight in `/api/stats/sessions`

Reused the same day-clipping logic as the timeline chart
(`dailySegments`): a session spanning midnight is split into one row per
day it touches, each with its own clipped `start`/`end`. A session ending
exactly at midnight formats as `"24:00"` for that day's row.

## 12-Function limit (Hobby)

Verified against current Vercel docs: real, and it applies specifically to
"one file in `api/` = one Function" deployments without a meta-framework —
Hobby caps that at 12. Rather than approach that ceiling with one file per
endpoint, all routes are bundled into a single Hono app served by one
catch-all Vercel Function (`api/index.ts`, see below for why it isn't
`api/[[...path]].ts`), which removes the limit entirely and lets all
endpoints share a warm instance (relevant since the dashboard polls
`/api/stats/live` every 15s).

## Multi-device double-counting test coverage

`test/routes/devices.test.ts`'s "Multi-device overlap handling" test seeds
two devices with fully overlapping 09:00–10:00 activity and asserts the
summed total reads as ~1 hour, not ~2 — directly covering the risk called
out in `CONCEPT.md`.

## Bugs found only by testing the live deployment (not caught by the test suite)

The route tests exercise the Hono app in-process (`app.request(...)`) and
never caught these — they're specific to how Vercel routes real HTTP
requests to the deployed function, or to using a real Postgres instance
instead of the in-memory fakes. Recorded here because they're easy to
reintroduce if the routing or middleware setup changes again.

- **`@worktracker/core` had no build step.** Its `package.json` pointed
  `main`/`types` at raw `.ts` source. Vercel's function bundler leaves
  workspace dependencies for Node's runtime `import` resolution instead of
  inlining them, and Node can't load `.ts` files — every request that
  touched core logic crashed with `ERR_MODULE_NOT_FOUND`. Fixed by adding a
  `build` script (`tsc`) to `packages/core` and a root `build` script that
  Vercel now runs before bundling `api/`.
- **GET requests to multi-segment `/api/*` paths never reached the
  function.** The file was originally `api/[[...path]].ts`. In this
  zero-config (no meta-framework) deployment mode, Vercel's auto-generated
  route for that filename only matched a single path segment
  (`^/api/([^/]+)$`), so e.g. `/api/stats/first-activity` fell through to
  Vercel's own 404 page while single-segment paths like `/api/events`
  worked. Fixed by renaming to `api/index.ts` and adding an explicit
  `vercel.json` rewrite (`/api/:path*` → `/api`) whose destination now
  resolves to a real function.
- **Auth bypass on `/api/devices/:id`.** The dashboard-session middleware
  was registered as `app.use("/api/devices*", ...)` — without a slash before
  the wildcard, Hono only matches that pattern against the *exact* base
  path, not sub-paths. `PATCH`/`DELETE /api/devices/:id` silently skipped
  the middleware and ran fully unauthenticated. Found by `curl`-testing the
  live deployment without a session cookie and watching a device actually
  get revoked. Fixed by registering both the exact path and the `/*`
  sub-path form for `stats`, `settings`, and `devices`, with regression
  tests added in `test/routes/devices.test.ts`.
- **Malformed device IDs crashed with a raw Postgres error (500).** A
  non-UUID `:id` reached `PostgresDevicesRepository` and Postgres rejected
  the query with `invalid input syntax for type uuid`. Fixed with a UUID
  format check before hitting the repository, returning a normal 404.
- **`/api/settings/` (trailing slash) 404'd, silently breaking the Settings
  dialog.** The endpoint's path came straight from the original .NET
  reference implementation's ASP.NET Core convention. `vercel.json`'s
  rewrite (`/api/:path*` → `/api`) compiles to a regex
  (`^/api(?:/((?:[^/]+?)(?:/(?:[^/]+?))*))?$`) that requires every path
  segment to be non-empty — a trailing slash implies an empty final
  segment, so it never matches and falls through to Vercel's own 404,
  before the request ever reaches the Hono app. Every other endpoint
  (`/api/devices`, `/api/stats/*`, `/api/events`) never had a trailing
  slash and was unaffected — confirmed by curling `/api/settings` (no
  slash) vs `/api/settings/` (slash) against the live deployment and
  getting `401` vs `404` respectively. Neither the in-process route tests
  nor the local dev server (`devServer.ts`, no Vercel rewrite layer in
  front of it) could have caught this — both bypass the exact routing
  layer where the bug lives. Likely present since the very first
  deployment; only surfaced once a user tried to open Settings against the
  real production URL and it silently failed (`fetchSettings()` threw,
  caught, "Could not load settings" toast, modal never opened — easy to
  misread as "the feature is broken" rather than "the route 404s").
  Fixed by dropping the trailing slash everywhere (`GET`/`PUT
  /api/settings`, `docs/API_CONTRACT.md`, the frontend's `fetchSettings`/
  `saveSettings`) rather than trying to make Vercel's rewrite regex accept
  trailing slashes. **Lesson: any future endpoint must not end in `/`** —
  this rewrite pattern can't support it, and nothing in the test suite
  will catch a violation.

## D5 — Per-device stats filtering

Added after v1: all `/api/stats/*` endpoints accept an optional `?deviceId=`
query param, scoping the session calculation to a single device instead of
the merged all-devices view. `resolveDeviceIdFilter` in `src/server/app.ts`
validates the id against the devices repository (not just uuid syntax), so a
stale id — e.g. a device just revoked/removed, still cached in the
dashboard's `localStorage` — surfaces as a `404` the frontend can react to,
rather than silently returning an empty "all zeros" result. The dashboard
header has a matching device dropdown backed by `GET /api/devices`.

## D6 — Weekly target/balance: rolling window, not a stored start date

Added after v1: the dashboard's weekly-target card (`weeklyTargetHours`,
`balanceWindowWeeks` in the global `settings` table) needed a "carried
balance" figure — the flex-time surplus/deficit accumulated over past weeks.
The original prototype considered persisting a fixed "balance tracking
started here" date, but that needs a real decision (when did tracking
start? does a day off zero it out?) with no good default, and once picked
it's awkward to change later without the number jumping. Using a rolling
window of `balanceWindowWeeks` complete weeks ending at the current week
instead sidesteps the question entirely: it's just `sum(weekTotal -
weeklyTargetHours)` over the last N *complete* weeks (the current, partial
week is shown separately as its own "this week's balance" tile, pro-rated
against elapsed weekdays so it doesn't read as a false deficit on a Tuesday
morning). Both the target/balance card and the daily-rhythm card
(`renderTargetBalance`/`renderRhythm` in `public/js/app.js`) are computed
entirely client-side from the existing `/api/stats/week` and
`/api/stats/week-timeline` endpoints — no new stats endpoints were added,
since both derive from data those endpoints already return.

**Update (v1.32): optional start date on top of the window.** The rolling
window had no way to start over: weeks before tracking began (or a fresh
start on a new machine) counted as zero hours, so the carried balance
started at roughly `-balanceWindowWeeks × weeklyTargetHours`. The open
question above ("when did tracking start?") now has a natural answer: the
user picks it. `balanceStartDate` (global setting, `null` by default, so
existing behavior is unchanged) only *narrows* the window: weeks ending
before it are dropped from the chart, and inside a partially covered week
both hours and the Mon–Fri target count only from that date on. "Reset"
is just setting it to today (the settings dialog has a "Today" button). It
can't extend the window past `balanceWindowWeeks` — once the window has
moved past the start date, the date stops mattering. The calculation stays
client-side in `renderTargetBalance`; the server only stores and validates
the date. `PUT /api/settings` keeps the stored date when the field is
omitted, so a dashboard tab still running pre-v1.32 JS can't clear it.

## D7 — Filter scope: one period, one rule (replaced in v1.54)

Until v1.53 the filter row (seven date-range chips, day type, work type, AI
toggles) applied unevenly: some cards obeyed all of it, one obeyed part of
it, two ignored it. That was made visible with `.scope-badge` tiers, side
stripes and per-card scope lines, which turned out to be more to read than the
filters themselves.

v1.54 replaces that with one rule: **everything below the filter bar follows
it, no exceptions.** The bar holds a single calendar period (Day / Week /
Month, stepped with ‹ › via `state.periodUnit` + `state.periodOffset`,
resolved by `periodBounds()` in `public/js/app.js`), the Work / Leisure /
Both switch, and a "Filters" popover (project, day type, AI toggles) whose
active entries show as removable chips under the bar. The device picker stays
in the header because it applies to the whole page. A running period ends
today, so averages never count days that haven't happened; "vs prior period"
compares with the same stretch of the previous day/week/month.

The two cards that must stay independent of it, Flex-time balance and Daily
rhythm (see D6 for why the balance stays work-time-only), bypass
`withStatsParams` as before and say so in one caption line ("Not affected by
the period or filters above"). The rhythm card lost its own Work/Leisure/Both
switch and is always work time.

The rolling "Last 7/30/90 days" and "All time" ranges are gone; the
`?range=` URL parameter was replaced by `?period=day|week|month&offset=-n`.
`GET /api/stats/first-activity` is still served but the dashboard no longer
calls it.

Every titled box (this-week card, overview, AI tools, trend, balance,
rhythm, session log) folds to its header; which ones are folded is kept per
browser under `wtk_collapsed_boxes` (default: only the session log is
folded). The ring and the key-figure tiles have no title and don't fold.

## Mac tracker: menu-bar icon invisible when run via `swift run`

Not caught by the unit test suite (it only exercises `Config`,
`shouldRecordActivity`, and `ActivityQueue` against fakes — no real AppKit
UI). Found by actually running the app: launching the raw SwiftPM
executable (`swift run` / the binary in `.build/`) starts the process fine,
but the menu-bar icon often doesn't render. The unified system log showed
`[com.apple.AppKit:WindowTab] Cannot index window tabs due to missing main
bundle identifier` — a bundle-less process has no `CFBundleIdentifier`, and
Control Center's status-item scene registration can silently fail to draw
an icon without one, even though the XPC handshake with
`com.apple.controlcenter.statusitems` completes. Fixed by adding
`mac-tracker/Info.plist` and `mac-tracker/build-app.sh`, which packages the
built binary into a proper `dist/WorkTrackerTracker.app` (`LSUIElement` true
to stay out of the Dock). Run via `open dist/WorkTrackerTracker.app`, not
`swift run`. Confirmed fixed via `lsappinfo`, which now shows the process
registered under `com.worktracker.tracker` / "WorkTracker" instead of
anonymously.

## Settings dialog: NSAlert accessory view breaks paste and key repeat

Not caught by anything automated — this is real AppKit interaction
behavior, only found by actually using the settings window. The original
settings UI was an `NSAlert` with a custom accessory view containing
editable `NSScrollView`/`NSTextView` fields. Two real bugs traced back to
that choice: Cmd+V silently did nothing (AppKit dispatches Cmd+V by
matching it against a menu item's key equivalent in the app's main menu,
which this app never set — `NSApp.mainMenu` was never assigned, so there
was no Edit menu for the shortcut to match, and the first responder's own
`paste:` was never reached), and holding a character key didn't
auto-repeat like a normal text field (a known rough edge of NSAlert's modal
accessory views hosting complex interactive controls, not something
tunable via the text view's own configuration). Fixed by adding a minimal
main menu with a standard Edit submenu (`AppDelegate.buildMainMenu()`) and
replacing the alert with a real `NSWindow` (`SettingsWindowController`).
Separately: the wrapping `NSScrollView` fields initially rendered as
invisible/zero-size inside the `NSStackView`, because `NSScrollView` (unlike
`NSTextField`) has no meaningful intrinsic content size — `NSStackView`'s
Auto Layout collapses views without one unless given explicit width/height
`NSLayoutConstraint`s.

## `vercel dev` doesn't work for local development

`vercel dev` doesn't reliably route requests in this project's zero-config
(no meta-framework) layout — even the bare `/api` path 404s locally despite
the identical code routing correctly once actually deployed, and
`.vercel/output` isn't created despite the CLI logging "Build completed".
Rather than fight `vercel dev`'s emulation, local development runs a plain
Node HTTP server directly (`src/server/devServer.ts`, via
`@hono/node-server`, started with `npm run dev`) that reuses the exact same
`createApp()` and Postgres repositories as the real deployment — just
without Vercel's dev-mode routing layer in between. `.env.local` (via
`vercel env pull`) points it at the same Neon database as production/preview,
so local testing exercises real data, not a separate sandboxed DB.

## Windows tracker: scaffolded and partially verified from the Mac

`docs/NOTES_FOR_MAC_BUILD.md`'s split held up in practice: the platform-
independent half (`WorkTrackerTracker.Core` — config persistence, the
activity queue, the HTTP client, the idle/poll decision function) was
written and unit-tested here (21 xUnit tests, `dotnet test`), same as
`packages/core` and the Mac tracker's testable pieces. The Windows-only
half (`WorkTrackerTracker.App` — `NotifyIcon`, the `GetLastInputInfo`
P/Invoke wrapper, the settings dialog, Registry-based autostart) compiles
cleanly on macOS via `<EnableWindowsTargeting>true</EnableWindowsTargeting>`
(the exact escape hatch that doc predicted), but has never been run — that
needs a real Windows machine, See `windows-tracker/README.md` for the list
of things that still need interactive verification there (tray icon
visibility, actual idle detection, the Registry autostart entry, and a
real end-to-end event-post test).

No .NET SDK was preinstalled on this Mac, and `brew install dotnet-sdk`
needs an interactive sudo password the agent can't supply — worked around
with Microsoft's official `dotnet-install.sh`, which installs into
`~/.dotnet` without admin rights (the same approach CI runners use).

## Dashboard polling exceeded Neon's free-tier network transfer allowance

**What happened:** the Neon project backing this app hit its 5 GB/month
network transfer allowance in ~13 days. Neon's query-performance view showed
~176,000 raw `activity_events` range-scan calls over that window against
only 487 real tracker event inserts — the load was entirely dashboard
polling, not tracker ingestion.

**Root causes, found by inspecting `public/js/app.js`:**

1. Both polling intervals (`syncLive` every 15s, `renderAllWithAuthHandling`
   every 60s, the latter added when dashboard auto-refresh was introduced)
   ran unconditionally, including while the tab was hidden/backgrounded —
   only a `visibilitychange` listener existed to catch a *returning* tab up
   immediately, nothing paused the background polling itself.
2. `renderTargetBalance()` fanned out into `state.balanceWindowWeeks + 1`
   (9, by default) separate `/api/stats/week` requests on every single
   refresh, each triggering its own from-scratch raw-event range scan per
   device server-side — even though 8 of those 9 weeks are already-elapsed
   and never change between refreshes.

**Fix:**

- Both intervals now check `document.visibilityState !== "visible"` and
  skip when backgrounded; `syncLive` slowed to 30s and
  `renderAllWithAuthHandling` to 5 minutes while visible (the
  `visibilitychange` immediate-refresh on tab return is unchanged, so
  perceived staleness on return is still ~0).
- Added `GET /api/stats/weeks` (`src/server/app.ts`), which computes the
  entire multi-week balance-window range in one pass per device (one
  `getEventsInRangeForDevice` call instead of nine overlapping ones) and
  buckets the result into per-week day arrays server-side, reusing the same
  `dailyHours`/`filterDailyHours` logic `/api/stats/week` already used.
  `renderTargetBalance()` now calls this once instead of fanning out
  `Promise.all` over every week individually. See `docs/API_CONTRACT.md`.
- Not done (deliberately, for now): no server-side caching layer, no
  materialized aggregate table. At this app's single-user scale, removing
  the background-tab polling and the N+1 week fan-out should be enough
  headroom; adding a cache would be premature complexity unless usage data
  after this fix says otherwise.

## Not yet implemented

- Everything under "Windows tracker" above that requires an actual Windows
  machine to verify.

## Tracker outage resilience (v1.20)

Both trackers' `ActivityQueue` were reworked to lose no data during long
server outages, and made behaviorally identical:

- **Chunked flush** (1000 per request) with per-chunk removal. Before, the
  whole queue went out as one request; above 5000 entries the server's
  `400` made the Windows queue (unbounded) permanently stuck.
- **Remove only what was sent** (sequence-number based). Before, success
  cleared the whole list, dropping events enqueued during the request.
- **Exponential backoff** (15 s → 300 s) on Windows too; single-flight guard;
  30 s request timeout.
- **Cap raised to 100 000** entries (was 5000 on Mac, unbounded on Windows);
  overflow drops the oldest and is counted (`droppedEventCount`).
- **Poison chunks** (400/413/422) are dropped, never retried forever; `401`
  keeps the data and surfaces "API key invalid or revoked".
- **Atomic, debounced persistence** on Windows (temp file + move, 5 s
  debounce, `PersistNow()` on exit); write errors no longer crash the tray.
- **Corrupt `queue.json`** is moved to `queue.json.corrupt` instead of being
  overwritten by an empty queue.
- **Status UI**: both show last sync and the last error. Mac gained a
  single-instance `flock`.
- **Server**: unique `(device_id, timestamp_utc)` index +
  `ON CONFLICT DO NOTHING` makes retries idempotent.

The on-disk `queue.json` format is unchanged (`{"pending": [...],
"lastSuccessfulSyncAt": ...}`, plus the legacy bare array), so existing
queues load as-is after an upgrade; covered by tests with a 3000-entry file.

## Dashboard CPU spike + DB-outage crash risk (v1.21)

Two related fixes, found while investigating "extreme Fluid Active CPU" usage:

- **`public/js/app.js`'s `window.addEventListener("resize", ...)` was
  undebounced** and re-ran the full `renderAll()` cascade (~10 independent
  backend requests, each re-fetching raw events and recomputing sessions
  from scratch — no caching or cross-request sharing) on every `resize`
  event. On mobile Safari/Chrome, the address bar hiding/showing while
  scrolling fires `resize` repeatedly (height-only changes), so a single
  scroll gesture could trigger dozens of full re-renders. Now debounced
  (300ms) and skipped entirely when only height changed (charts are
  width-driven SVGs). The underlying redundancy — every render independently
  re-fetching and recomputing overlapping date ranges — is not yet fixed;
  see the `/api/stats/weeks` precedent above for the pattern to extend.
- **`src/server/db/client.ts`'s `pg.Pool` had no `error` listener or
  `connectionTimeoutMillis`.** node-postgres emits `"error"` on the pool
  when an idle client's connection is dropped server-side — exactly what
  happens when Neon suspends a project for exceeding its free-tier limits.
  Unhandled, that's an uncaught exception that kills the warm process this
  app's single-warm-instance design depends on (see "Single catch-all
  Vercel Function" above), forcing a cold start (module load, TLS/JIT
  warmup — real active-CPU cost) on the next request. A DB outage could
  therefore *increase* CPU usage instead of just failing fast. Fixed with a
  `pool.on("error", ...)` handler (logs, doesn't rethrow) and a 5s
  `connectionTimeoutMillis` so an unreachable database fails a request
  quickly instead of hanging.

## Mac tracker build toolchain + test clock (v1.22)

- **`mac-tracker/build-app.sh` builds with the Xcode toolchain** whenever
  `xcode-select -p` points at CommandLineTools and Xcode is installed (an
  explicit `DEVELOPER_DIR` still wins). A CommandLineTools build, linked
  against an older SDK, showed empty Server URL / API key fields in Settings
  although `config.json` was intact; the Xcode build didn't. As a second
  safeguard, `SettingsWindowController` now sizes its zero-frame
  `NSTextView`s explicitly (frame, min/max size, container size) instead of
  relying on the enclosing scroll view.
- **Injectable server clock**: `AppDependencies.now` (default `Date.now`)
  replaces the direct `Date.now()` calls in `src/server/app.ts`. Preparation
  for tracking-mode history, whose changes take effect at the time they're
  received (see `docs/PLAN_TRACKER_MODE_TOGGLE.md`).
- **Offline golden-numbers check** (`scripts/golden-numbers.ts`): exports
  `devices`, `activity_events` and the tracking-mode history with one read
  each, then compares per-day work/leisure/all hours between a frozen copy
  of the v1.21 classification and the current service code, entirely
  locally. Used as the acceptance check when classification changes, so
  verifying doesn't cost repeated full-history stats scans on Neon.

## Tracking-mode history: classification by the mode in effect at the time (v1.23)

Phase 1 of `docs/PLAN_TRACKER_MODE_TOGGLE.md`. Before, `classifyDay()` ran
against each device's *current* `trackingMode`, so changing it reclassified
the device's entire history. Now:

- New table `device_tracking_mode_history` (see `DATA_MODEL.md`), written
  with the device on `create()` and on every actual change by
  `setTrackingMode()`. Both Postgres writes are single statements with
  data-modifying CTEs rather than `BEGIN … COMMIT` transactions: equally
  atomic, one round trip instead of four. `updateSettings()` no longer
  touches `tracking_mode`.
- `classifySlices()` (`packages/core/src/classification.ts`) cuts day-slices
  at mode changes and classifies each piece by the mode in effect at its
  start.
- `listWithTrackingModeHistory()` returns the history inside the device-list
  query (correlated `json_agg` subquery), bounded per device: from the
  change in effect at the device's own buffered range start (range start
  minus its idle threshold) up to the range end, plus its first-ever row.
  That first row matters: without it, a range lying entirely before all of a
  device's history rows got an empty history, and the classifier fell back
  to the device's *current* mode instead of its oldest one. The existing
  route tests passed only because of that bug (their events predate the
  device's creation in real time), which is how it was caught.
- The SQL was verified against PGlite (Postgres compiled to WASM), comparing
  `listWithTrackingModeHistory` with the in-memory implementation over 294
  ranges, plus the migration's seed/reconcile/re-run behavior. Neither is
  part of the test suite: the project has no local Postgres in CI.
- The golden-numbers check now loads the history too. Its own test fixture
  first hid a mismatch: activity bursts 20 minutes apart are dropped as
  noise after an idle gap by the resume-confirmation rule (a confirming event
  within 60 s is required), so the fixture now includes one.

**Rollout:** run `scripts/migrations/2026-10-01-tracking-mode-history.mjs`
before deploying (the v1.22 code ignores the new table, so this is safe), deploy,
run the migration once more to reconcile any mode change made through the
old server in between, then export and run
`scripts/golden-numbers.ts check`. It must report no mismatches.

## Switching the tracking mode from the trackers (v1.24)

Phase 2 of `docs/PLAN_TRACKER_MODE_TOGGLE.md`:

- **Server**: the device-key check of `POST /api/events` became the
  `requireDeviceKey` middleware, also guarding the new `GET`/`PUT
  /api/tracker/mode`. The earlier plan's `/api/devices/me/tracking-mode`
  would have been caught by the dashboard gate on `/api/devices/*`, so a
  tracker would always have gotten `401`. `POST /api/events` now answers
  `201 { trackingMode }`. That costs no extra query (the device row is
  already loaded for auth) and is how trackers follow dashboard changes
  without polling.
- **Trackers** (Mac `TrackingMode.swift`, Windows `Core/TrackingMode.cs`, kept
  behaviorally identical): a "Tracking mode" submenu with a checkmark on the
  current mode. `TrackingModeController` reads the mode once at startup, PUTs
  on selection, and accepts the mode reported with each event batch, except
  while a switch is in flight or when the reporting request started before
  the last completed switch (it would carry the pre-switch mode). A failed
  switch shows an error line and is **not** queued or retried. Opening the
  menu triggers no request.
- Mac: `swift test` (52 tests) covers the controller and the URLSession
  client via a `URLProtocol` stub. Windows: `Core` tests (55) cover the
  controller and the `HttpClient` path via a stub `HttpMessageHandler`. The
  menus themselves (`StatusBarController.swift`, `TrayIconController.cs`)
  remain manually verified only; the Windows one needs a check on a real
  Windows machine (see `windows-tracker/README.md`).
- `Core` tests target net8.0; on a machine with only a newer .NET runtime,
  run them with `DOTNET_ROLL_FORWARD=Major`.

## Tracking-mode labels without "always" (v1.25)

The menus and dashboard buttons now read **Auto / Work / Leisure** instead of
"Always work" / "Always leisure". The "always" came from the first version,
where the mode was a fixed per-device setting and meant "on every day of the
week, regardless of the weekday rule". Since a mode can be switched any time
and only applies from that moment on, "always" read like "forever". Only the
display labels changed. The wire and database values stay `alwaysWork` /
`alwaysLeisure`, so the API, the history table and existing data are
untouched.

## Overview chart colored by work / leisure / mixed instead of by device (v1.26)

At the user's request, the Weekly/Monthly overview no longer shows which
device tracked the time. It shows what kind of time it was:

- **Server**: `mergeClassifiedSessions` (core) merges each device's
  classified pieces into disjoint `work` / `leisure` / `mixed` intervals,
  coalescing across device handovers. `/api/stats/week`, `/weeks` and
  `/month` add `workHours` / `mixedHours` / `leisureHours` per day, and
  `/week-timeline` segments carry `workType`. Everything is computed in one
  pass from the same per-device sessions: never three requests (all, work,
  leisure), which would triple the raw-event scans (see the Neon transfer
  overage above). The overview endpoints now always load the tracking-mode
  history, but that rides along in the device-list query, so it's no extra
  round trip.
- **Dashboard**: Totals bars are stacked work (bottom) / mixed / leisure, with
  2px gaps and the rounded end only on top. The comparison ghost bars stay
  totals. The Timeline is colored by type. One legend lists the types that
  occur. Tooltips and tables show the split; device names stay as tooltip
  text (all devices for a mixed segment, since they explain it).
- **Colors**: work = `--series-1` (blue), leisure = `--series-2` (orange),
  aliased as `--work` / `--leisure`. Checked with the dataviz palette
  validator in both themes. Every candidate third hue for "mixed" failed:
  gray fails the chroma floor, and violet is CVD-indistinguishable from the
  dark-theme blue. So mixed is drawn as diagonal stripes of both colors (SVG
  `<pattern>`, `.swatch-mixed` gradient), which reads as "both" and is
  separable by texture alone.
- Under `?workType=work|leisure` everything is one type (no mixed), matching
  the filtered totals.
- Verified visually against a local preview server with in-memory synthetic
  data (no Neon load), in both themes, week/month, Totals/Timeline and
  comparison on.

## Choosing the work type in the tracker (v1.30)

Implements `docs/PLAN_TRACKER_LOCAL_WORK_TYPE.md`. Each tracker's menu now
offers **Work**, **Leisure** and **As defined on server (currently: …)**.
This replaces the v1.24 submenu that switched the device's server-side mode;
that mode is now set in the dashboard only.

- **Why per event, not a second history table**: the choice must apply to
  the moment of capture, and events can sit in the offline queue for days.
  So the tracker stamps each queued event with its current setting, and the
  server stores it in the new nullable `activity_events.work_type`
  (`NULL` = as defined on the server). Migration
  `scripts/migrations/2026-10-02-event-work-type.mjs` was run against Neon
  on 2026-10-02 before the deploy (20,172 events, all `NULL`; a re-run is a
  no-op).
- **Wire**: `POST /api/events` takes an optional batch-level `workType`; the
  queues split chunks where it changes. The response's new
  `acceptsWorkType: true` lets a tracker detect a pre-v1.30 server that
  silently dropped the field; the menu then shows a warning.
- **Classification** (core): `workTypeChangesFromEvents` compresses the
  events into change points, `classifySlices` cuts at them as well as at
  mode-history changes and prefers a non-null stamped work type. With only
  `NULL`s the result is identical to v1.29, so existing numbers can't move.
- **Load**: the work type is only read when classifying, in the same query
  as the timestamps (`getStamped…` repository methods). Since v1.26 the
  overview endpoints always classify, so they now read one extra, almost
  always `NULL`, column per event; no extra round trip.
- **Trackers** (Mac and Windows, same design, same queue file format with a
  parallel `workTypes` array): the setting is stored in `config.json`.
  Both config loaders fall back to an empty config on a decode error, which
  would drop the API key, so the new field decodes tolerantly (missing or
  unknown → "as defined on server"). The settings dialog doesn't edit it;
  saving the dialog keeps the current setting. `TrackingModeController`
  lost its switching logic (and the stale-response guard that only existed
  because of it); it now only mirrors the server mode for the menu label.
- Tests: server 235, Mac 57, Windows `Core` 63. The menus remain manually
  verified only.
