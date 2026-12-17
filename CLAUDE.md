# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## What this is

WorkTracker is a personal work-time tracker: lightweight desktop trackers record
keyboard/mouse activity timestamps only (never key content or window titles; the
Mac tracker alone also stamps the label of a matched AI tool and counts meetings, see below), a
Node.js/TypeScript server turns those timestamps into work sessions, and a
dashboard visualizes them.

```
Windows tracker ─┐
                  ├─ HTTPS, Authorization: Bearer <api-key> ─▶ Vercel Functions (Hono) ─▶ Postgres
Mac tracker      ─┘                                                   │
                                                                       ▼
                                                        Dashboard (static HTML/CSS/JS)
```

- **`packages/core/`** — pure, framework-free business logic: turning raw activity
  timestamps into sessions, daily/weekly/monthly aggregation, statistics. No I/O.
  See `docs/SESSION_LOGIC_SPEC.md` for the session-detection rules.
- **`src/server/`** + **`api/index.ts`** — a single Hono app bundled into one
  catch-all Vercel Function, covering event ingestion, stats, settings, and device
  management. See `docs/API_CONTRACT.md` for exact endpoint shapes.
- **`public/`** — the dashboard: static HTML/CSS/JS, no framework or build step,
  served by Vercel and talking to the API via `fetch()`. Password-protected.
- **`mac-tracker/`** — native Swift/AppKit menu-bar app. Buildable and testable on
  macOS only.
- **`streamdeck-plugin/`** — Elgato Stream Deck plugin (macOS, Node/TypeScript,
  standalone npm project outside the root workspace): one key showing today's
  work time from `GET /api/widget/today`. See `streamdeck-plugin/README.md`.
- **`windows-tracker/`** — native .NET/WinForms tray app. `Core` (config
  persistence, activity queue, HTTP client, idle/poll decision) is
  platform-independent and built/tested cross-platform; the `App` shell
  (`GetLastInputInfo` P/Invoke, tray icon, settings dialog) compiles on
  macOS but has only run on Windows. See `windows-tracker/README.md`.

## Commands

```sh
npm install
npm run build        # compiles packages/core (must happen before api/ can import it)
npm test              # runs the vitest suite (packages/core + src/server)
npm run test:watch
npm run typecheck     # tsc --noEmit on both the root project and packages/core
npx vitest run test/routes/devices.test.ts   # single test file
npx vitest run -t "test name substring"      # single test by name
```

Local dev environment:

```sh
cp .env.example .env.local   # or: vercel env pull .env.local (if linked to Vercel)
npm run db:apply-schema      # applies src/server/db/schema.sql to DATABASE_URL
npm run dev                  # local server + dashboard at http://localhost:3000
```

`npm run dev` runs `src/server/devServer.ts` (a plain Node HTTP server via
`@hono/node-server`), **not** `vercel dev` — `vercel dev` doesn't reliably route
requests in this project's zero-config (no meta-framework) layout (see
`docs/IMPLEMENTATION_NOTES.md`). It reuses the exact same `createApp()` and
Postgres repositories as production. Pointing `.env.local`'s `DATABASE_URL` at
the same Neon database as production means local testing writes real rows
there.

Mac tracker (run from `mac-tracker/`):

```sh
swift build
swift test    # requires the full Xcode toolchain's XCTest.framework; if
               # `xcode-select -p` points at CommandLineTools, prefix with
               # DEVELOPER_DIR=/Applications/Xcode.app/Contents/Developer
./build-app.sh && open dist/WorkTrackerTracker.app   # run as a real .app bundle,
               # not `swift run` — a bundle-less process has no
               # CFBundleIdentifier and the menu-bar icon often fails to render;
               # the script switches to the Xcode toolchain by itself when
               # `xcode-select -p` points at CommandLineTools
```

Stream Deck plugin (run from `streamdeck-plugin/`; needs `npm i -g @elgato/cli`
for build/pack):

```sh
npm ci && npm run typecheck && npm test
./build-plugin.sh   # build, validate, pack → dist/com.worktracker.today.streamDeckPlugin
```

Windows tracker (run from `windows-tracker/`):

```powershell
dotnet test test\WorkTrackerTracker.Core.Tests\WorkTrackerTracker.Core.Tests.csproj
dotnet build WorkTrackerTracker.slnx
dotnet run --project src\WorkTrackerTracker.App\WorkTrackerTracker.App.csproj
```

`Core` and its tests also build on macOS (`dotnet test`), but `App` (the
tray shell) has never been run outside Windows — see
`windows-tracker/README.md` for what still needs verifying there.

## Architecture notes worth knowing before changing code

- **Session calculation** (`packages/core/src/sessionCalculator.ts`,
  `calculateSessions`): a gap between consecutive timestamps larger than
  `idleThreshold` ends a session; the event after such a gap only starts a new
  session if a further event confirms it within `resumeConfirmationWindow`,
  otherwise it's dropped as noise without moving the idle-gap anchor. Full rule
  set in `docs/SESSION_LOGIC_SPEC.md`.
- **Per-device settings, not global.** `idleThresholdMinutes` and
  `pollIntervalSeconds` live on each `devices` row, not in the global
  `settings` table — each tracker installation is tuned independently.
  Consequently sessions are computed **per device** (each with its own idle
  threshold and effective resume-confirmation window) and then merged across
  devices via `mergeSessions()`, which unions overlapping/touching (`gap <= 0`)
  session intervals — this is what prevents double-counting when two devices
  are active simultaneously.
- **`?deviceId=` filter** on all `/api/stats/*` endpoints scopes results to one
  device instead of the merged all-devices view (`resolveDeviceIdFilter` in
  `src/server/app.ts`). It validates the id against the devices repository, not
  just uuid syntax, so a stale id (e.g. a just-revoked device still cached in
  the dashboard's `localStorage`) returns `404` instead of silently-empty data.
- **Repositories are an interface** (`src/server/repositories/types.ts`):
  `PostgresDevicesRepository`/`PostgresActivityEventsRepository`/`PostgresSettingsRepository`
  for real use, `InMemory*` equivalents for tests — route tests exercise the
  Hono app in-process via `app.request(...)` against the in-memory repos.
- **Single catch-all Vercel Function.** All routes are bundled into one Hono
  app served by `api/index.ts`, not one file per endpoint — Vercel Hobby caps
  "one file = one Function" deployments at 12 Functions, and a single warm
  instance matters since the dashboard polls `/api/stats/live` every 30s
  while the tab is visible (paused in background tabs — see
  `docs/IMPLEMENTATION_NOTES.md`).
  `vercel.json` rewrites `/api/:path*` → `/api`.
- **Time zone**: a single `APP_TIME_ZONE` env var (IANA, e.g. `Europe/Berlin`)
  is threaded explicitly through every day-boundary computation in
  `packages/core` — never rely on the process's local time zone, since Vercel
  Functions run in a fixed region. Defaults to `Europe/Berlin` in
  `src/server/config.ts`.
- **Dashboard auth** is hand-rolled, not a Vercel platform feature (Password
  Protection isn't available on Hobby; free "Vercel Authentication" never
  covers the production domain). `src/server/auth.ts`: constant-time compare
  against `DASHBOARD_PASSWORD`, backed by an HMAC-signed session cookie
  (`DASHBOARD_SESSION_SECRET`, `wtk_session`, 30-day TTL). `/api/events` and
  `/api/auth/login` are excluded from the gate; every other `/api/*` route
  requires it — note the middleware must be registered on **both** the exact
  path and its `/*` sub-path form (`app.use("/api/devices", ...)` and
  `app.use("/api/devices/*", ...)`), since Hono's glued-wildcard form
  (`"/api/devices*"`) only matches the exact base path, not sub-paths — a real
  auth bypass was previously shipped this way on `PATCH`/`DELETE
  /api/devices/:id`.
- Sessions spanning midnight in `/api/stats/sessions` are split into one row
  per day touched (reusing the timeline chart's `dailySegments` clipping
  logic); a session ending exactly at midnight formats as `"24:00"`.
- **Two attribution dimensions on top of the merged timeline**, both in
  `src/server/services/sessionsService.ts` + `packages/core`:
  **work/leisure classification** (`classifySlices`, then
  `getWorkTypeSegmentsInRange` / `mergeClassifiedSessions` → `work` /
  `leisure` / `mixed`) colors the overview chart (Totals stacked bars and
  Timeline, since v1.26) and feeds `?workType=`. **Device identity**
  (`getAttributedSessionsInRange` / `mergeSessionsWithDeviceIds`) is now text
  only: live "active on …" and the session log. Classifying happens *before*
  merging (`splitByDay`, then `classifySlices` per device), since a device
  left on `auto` can contribute both work and leisure time within the same
  query range. `mixed` only exists where two differently classified devices
  overlap. See `docs/API_CONTRACT.md`'s "Work/leisure attribution".
- **Classification uses the mode in effect at the time, not the current
  one.** `devices.tracking_mode` is only the current value; every change is
  also appended to `device_tracking_mode_history` with the server's receive
  time (`setTrackingMode`, one atomic statement, only on an actual change),
  and sessions are cut at each change (`classifySlices`). So a mode change
  never reclassifies past time — there's deliberately no way to backdate one.
  The history is loaded only for `?workType=` requests and in the same query
  as the device list (`listWithTrackingModeHistory`), to keep Neon load flat.
  Tests that classify must set the mode *before* their events' timestamps —
  route tests do this via the injectable clock (`AppDependencies.now`,
  `ctx.clock.nowMs`).
- **Trackers authenticate with their device API key, not the dashboard
  session.** `requireDeviceKey` guards `/api/events` and `/api/tracker/*`
  (registered on both `/api/tracker` and `/api/tracker/*`). The tracker-facing
  routes must stay outside the dashboard-gated prefixes: a path like
  `/api/devices/me/...` would be caught by the dashboard gate. `POST
  /api/events` answers with the device's current mode, which is how the
  menus follow dashboard changes without polling.
- **Two sources classify work/leisure, both by their value at capture
  time.** (1) The work type the tracker stamps on each event
  (`activity_events.work_type`, chosen in the tracker's menu: Work /
  Leisure / As defined on server = `NULL`); it's per event because events
  sit in the offline queue for days. (2) If that's `NULL`, the device's
  server-side tracking mode at the time (set only in the dashboard; the
  trackers' `PUT /api/tracker/mode` is unused since v1.30). `classifySlices`
  cuts at changes of either. On the trackers, the setting lives in
  `config.json` (decoded tolerantly: a decode error there drops the API
  key), each queue entry carries its work type, and a request never mixes
  two. `TrackingModeController` only mirrors the server mode for the menu
  label. See `docs/PLAN_TRACKER_LOCAL_WORK_TYPE.md`.
- **AI-tool time is an overlay, never a session type** (v1.35, Mac tracker
  only; plan: `docs/PLAN_AI_TOOL_TRACKING.md`). Events carry an optional
  `activity_events.ai_tool` label stamped by the tracker at capture time
  (like `work_type`, because of the offline queue). `aiIntervalsByTool`
  (`packages/core/src/aiAttribution.ts`) turns it into per-tool intervals,
  which are **clipped to each device's sessions** and then unioned across
  devices, so AI time is always a subset of tracked time. Two opt-in query
  params on the stats endpoints: `?aiOnly=true` (filter: applied per device
  before classification) and `?aiOverlay=true` (adds `aiHours`/`aiSegments`/
  `aiByTool`/`aiMinutes`). Without them the AI stamp isn't loaded, so
  existing views cost nothing extra. The list of AI apps lives on the
  server (`settings.AiTrackingConfig`, `/api/settings/ai-tracking`) and is
  fetched by trackers from `/api/tracker/ai-config`; the server itself never
  needs it, since the tool name on an event is a free label. The Mac tracker
  (`AITracking.swift`) matches the frontmost app's bundle id against that list
  **locally** and sends only the matched label; the cached list is its own
  `ai-config.json`, never part of `config.json` (a decode error there would
  drop the API key). Claude Code time = fresh hook heartbeat file + a host app
  in front.
  Dashboard (v1.38): two persisted toggles, "AI overlay" (`?aiOverlay=true`, KPI tile, per-tool
  card, neutral lane beside the bars/timeline tracks, never on them) and "AI time only" (`?aiOnly=true`), both added in
  `withStatsParams`; the target-balance and rhythm fetches deliberately ignore them. The
  list editor is the sparkles modal (`/api/settings/ai-tracking`).
- **Projects are a sub-level of work time (v1.50+; plan:
  `docs/PLAN_PROJECT_TRACKING.md`).** Events carry the tracker's project
  choice (`activity_events.project_mode`/`project_id`: NULL = follow the
  default, `'none'`, or a project), stamped at capture time like `work_type`.
  `attributeProjects` (`packages/core/src/projectAttribution.ts`) resolves
  each piece of *classified* time: leisure → no project; explicit choice
  wins; else the default project in effect at the time
  (`default_project_history`, never backdated, so all pre-v1.50 time is "no
  project"). `?project=<id>|none` on the stats endpoints filters per device
  before merging (only then is the stamp loaded); the widget adds per-project
  time with `?projects=true`. The list is maintained in the dashboard
  (`/api/projects`, archive before hard delete) and read by trackers from
  `/api/tracker/projects`. Dashboard (v1.51): folder-icon modal for the list
  and the default, a header `<select>` for the filter (persisted, `?project=`
  in the URL, added in `withStatsParams`; target-balance and rhythm ignore
  it), and the 8h target line is hidden while it's set. Mac tracker (v1.52,
  `ProjectTracking.swift`): projects in the tracking submenu, the list cached
  in its own `projects.json`, and for the Stream Deck a `project-state.json`
  state file plus a `worktracker://project?choice=…` URL scheme. Stream Deck
  (v1.53): the Today key's opt-in project entries and a "Switch project"
  action (`com.worktracker.today.project`) that switches locally through
  that file and URL, never via the server.
- **Meetings count as activity (v1.41, Mac tracker only).** `MeetingDetection.swift`:
  microphone use by Teams/browsers (CoreAudio process list, no audio read) and
  in-person meetings announced in the menu (backfilled after sleep) enqueue
  ordinary timestamps without an AI tool; the server can't tell them apart.
- **Widget API for the Stream Deck plugin.** `GET /api/widget/today` is
  guarded by `requireWidgetToken` (shared `WIDGET_API_TOKEN` env var, sha256 +
  `timingSafeEqual`; unset = every request `401`), registered on **both**
  `/api/widget` and `/api/widget/*`. The prefix is deliberately outside the
  dashboard-gated ones and is not `/api/status` (one letter from the gated
  `/api/stats`). The token grants only this read (since v1.47 with
  `?modes=true` also leisure and total time, from one load via `getSessionBucketsInRange`). Plan:
  `docs/PLAN_STREAM_DECK_PLUGIN.md`.
- **Two-step device deletion.** `DELETE /api/devices/:id` soft-revokes
  (unchanged); `DELETE /api/devices/:id?permanent=true` hard-deletes the row,
  but only once already revoked (a safety gate, not a data-integrity
  requirement). `activity_events.device_id` is nullable with `ON DELETE SET
  NULL` specifically so hard-deleting a device never has to touch its
  historical events — they become "orphaned" (`getOrphanedEventsInRange`)
  and keep counting in the aggregated view under default settings, since the
  deleted device's own tuning is gone. This is why `getPerDeviceSessions` in
  `sessionsService.ts` folds in a synthetic orphaned-events entry only when
  there's no `?deviceId=` filter.

- **The dashboard is one hand-written file.** `public/js/app.js` (~2400 lines,
  plain script, no modules/bundler/lint step) plus `public/index.html` and
  `public/css/styles.css`; charts are hand-built SVG, not a charting library.
  View state (period, device filter, day/work type, theme) is persisted through a
  guarded `localStorage` wrapper — it can throw in private browsing — and URL
  query params deliberately override the stored value so a shared or bookmarked
  link wins.

## Versioning

The app version (`package.json`'s `version` field, mirrored in
`APP_VERSION` in `src/server/config.ts`, served at `GET /api/version`, and
shown in the dashboard header) started at `1.0`.

**When making a "normal" change to this project, bump the minor number**
(`1.0` → `1.1` → `1.2` → ...) as part of that change — this is standing
instruction, not something to ask about each time, and applies regardless of
which part of the project the change touches (server, dashboard, Windows
tracker, Mac tracker, docs, ...) — there is one global version, not one per
component. **Only bump the major number** (`1.x` → `2.0`, resetting minor to
`0`) when the user explicitly asks for a major-version bump. Keep
`package.json`, `src/server/config.ts`'s `APP_VERSION`, and
`windows-tracker/src/WorkTrackerTracker.App/AppVersion.cs`'s `Current`
(shown in the Windows tracker's Settings dialog) and the Stream Deck plugin's
`streamdeck-plugin/com.worktracker.today.sdPlugin/manifest.json` `Version`
(four-part, `x.y.0.0`) and `streamdeck-plugin/package.json` all equal — they're
separate constants (not one shared import) because each runs in an
independent build (`src/server/*.ts` in Vercel's per-file Node Function
build without a guaranteed working-directory-relative read of
`package.json`; the Windows tracker as its own .NET project outside the npm
workspace).

Commit titles of version-bumping changes end with the new version in
parentheses, e.g. `Label the overview's 8h line as a work target (v1.28)`.

## Repo layout gotchas

- **`handoff-package/` is a frozen pre-implementation snapshot**, not live code:
  the specs as they stood before the rewrite, plus `reference-tests/*.cs` (C#
  xUnit files kept only so test scenarios weren't lost) and the original
  `dashboard-frontend/`. Its copies of the docs have drifted from `docs/` —
  `docs/` is the only live version. Don't edit or "fix" anything under it.
- **CI** (`.github/workflows/`): `node.yml` runs `npm ci && npm run build &&
  npm run typecheck && npm test` on every push/PR; `mac-tracker.yml` runs
  `swift build`/`swift test` on macOS, and `windows-tracker.yml` runs
  `dotnet test` for `WorkTrackerTracker.Core` only, and `streamdeck-plugin.yml`
  runs typecheck, tests and build for the plugin — all path-filtered to their
  own directory. There is no linter or formatter in this project; typecheck plus
  the vitest suite are the whole gate.

## Documentation

- `docs/CONCEPT.md` — architecture and stack rationale.
- `docs/DATA_MODEL.md` — entities and settings.
- `docs/SESSION_LOGIC_SPEC.md` — the business rules for turning raw activity
  timestamps into work sessions.
- `docs/API_CONTRACT.md` — REST endpoint shapes used by the dashboard.
- `docs/IMPLEMENTATION_NOTES.md` — decisions made during implementation,
  including deviations from the original design docs and bugs that were only
  caught by testing the live deployment (worth reading before touching
  routing, auth middleware, or the Mac tracker's UI shell).
- `docs/PLAN_TRACKER_LOCAL_WORK_TYPE.md` — the tracker-side work type
  (v1.30): functional spec and design.
- `docs/PLAN_TRACKER_MODE_TOGGLE.md` — effort/risk assessment and phased
  rollout (v1.22–v1.24) of the per-device work/leisure mode switchable from
  the trackers; adopts the design of `docs/PLAN_TIMESTAMPED_WORK_LEISURE.md`.
- `docs/NOTES_FOR_MAC_BUILD.md` — why the Windows tracker's `App` can't be
  verified on the Mac.
- `docs/README.md` is the original handoff briefing for the rewrite, not a
  README for the current project.
