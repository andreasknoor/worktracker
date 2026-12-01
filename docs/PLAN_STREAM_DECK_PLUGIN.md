# Plan: Stream Deck plugin "Today"

Status: implemented (server v1.33, plugin v1.34); Windows is out of scope. Visual prototype (all four variants
that were considered, with the chosen one marked):
https://claude.ai/artifact/PkbGGU4Ld8N4GTouaPrFoM

## Goal

A locally built and installed Elgato Stream Deck plugin with one key action
that shows how much **work** time has been tracked today. Pressing the key
opens the dashboard in the browser. The plugin reads its number from the
production server; it does not compute sessions itself.

## Decisions

| Topic | Decision |
|---|---|
| Authentication | New read-only token (`WIDGET_API_TOKEN` env var), not the dashboard password and not a device API key |
| What is counted | Work only (`workType=work`), merged across all devices |
| Key visual | Variant D, "hour ring": one ring segment per hour of the daily target, time in the center, percentage below, status dot above |
| Daily target | Plugin setting, default 8 h (= 100 %) |
| Overtime | Second lap of the ring in **red**, label below shows `+h:mm` in red |
| Key press | Opens the dashboard (same origin as the configured server URL) |
| Hardware | Standard Stream Deck (keys only, 144 × 144 px key image); no dial/touch strip support |
| Refresh interval | Plugin setting, default 60 s |
| Idle handling | No server requests while the Mac has been idle for > 5 min (local `HIDIdleTime`); immediate fetch on return |
| Platform | macOS only (built, tested and installed on the Mac) |
| Repo | `streamdeck-plugin/` in this repo, own CI workflow, shares the global app version |

## Architecture

```
Stream Deck app (Mac)
  └─ plugin (Node.js, @elgato/streamdeck SDK)
       ├─ every N s while the key is visible:
       │    and the Mac isn't idle (> 5 min):
       │    GET https://<server>/api/widget/today
       │    Authorization: Bearer <WIDGET_API_TOKEN>
       ├─ renders an SVG (144 × 144) → action.setImage(...)
       └─ on key press → openUrl(<server>/)
```

## Phase 1: Server endpoint

### `GET /api/widget/today`

```json
{
  "date": "2026-10-09",
  "workSeconds": 20520,
  "isActive": true,
  "currentSessionSeconds": 1830
}
```

- `date`: today's date in `APP_TIME_ZONE`. The plugin can use it to tell a
  stale value from yesterday apart when it's offline across midnight.
- `workSeconds`: today's work time, merged across devices. Computed like
  `/api/stats/live`, but from `getClassifiedSessionsInRange(..., "work")`
  instead of the unclassified merge, so it matches the dashboard's
  `?workType=work` totals.
- `isActive` / `currentSessionSeconds`: from `liveView` over the same
  work-only sessions. Known nuance: `classifySlices` cuts a session at a
  tracking-mode / work-type change, so `currentSessionSeconds` restarts at
  such a cut. Acceptable; the key doesn't show it prominently.
- The daily target is **not** part of the response; it's a plugin setting.

### Authentication

- New env var `WIDGET_API_TOKEN` (long random string, set in Vercel and in
  the plugin). Read in `src/server/config.ts`.
- New middleware `requireWidgetToken` in `src/server/auth.ts`: compares
  `sha256(submitted)` with `sha256(expected)` via `timingSafeEqual` (no
  length leak). Unset env var → every request gets `401`, so the endpoint is
  off by default.
- Registered on **both** `/api/widget` and `/api/widget/*` (see the Hono
  glued-wildcard pitfall in `CLAUDE.md`). The prefix lies outside every
  dashboard-gated prefix, and is deliberately not `/api/status`, which is
  one letter away from the dashboard-gated `/api/stats`.
- The token grants exactly this read; rotating it means changing the Vercel
  env var, redeploying, and pasting the new value into the plugin.

### Tests (`test/routes/widget.test.ts`)

- 401 without/with a wrong token, and when `WIDGET_API_TOKEN` is unset.
- Not reachable with the dashboard session cookie alone, and the token does
  not open `/api/stats/*`.
- Work-only: leisure-classified events don't count; a session in progress
  reports `isActive: true`; day boundary in `APP_TIME_ZONE` (session that
  started before midnight only counts from 00:00). Uses the injectable clock.

### Docs

`docs/API_CONTRACT.md` (new section), `CLAUDE.md` (auth note),
`.env.example` (`WIDGET_API_TOKEN=`).

## Phase 2: Plugin skeleton

Directory layout (standalone npm project, not part of the root workspace,
so the root `npm ci` / vitest / tsc stay untouched):

```
streamdeck-plugin/
  package.json             # @elgato/streamdeck, rollup, typescript, vitest
  rollup.config.mjs        # bundles src/ → <uuid>.sdPlugin/bin/plugin.js
  tsconfig.json
  src/
    plugin.ts              # registers the action, connects
    actions/today.ts       # SingletonAction: appear/disappear, keyDown, settings
    api.ts                 # fetch with timeout, Bearer header, response validation
    render.ts              # pure: state → SVG string (ported from the prototype)
    state.ts               # pure: ok / offline / unauthorized / unconfigured, last value
    settings.ts            # defaults + validation of the plugin settings
    idle.ts                # Mac idle time via ioreg (parser pure, process call injected)
  test/                    # vitest: render, state, settings, idle parser, api (mocked fetch)
  com.worktracker.today.sdPlugin/
    manifest.json          # UUID, action, Nodejs version, OS: mac
    ui/today.html          # property inspector
    imgs/                  # plugin/action/category icons (static)
  build-plugin.sh          # build → streamdeck validate → streamdeck pack
  README.md
```

- Tooling: Elgato CLI (`npm i -g @elgato/cli`, command `streamdeck`) for
  `link` during development and `validate` / `pack` for the installable
  `.streamDeckPlugin` file.
- Plugin UUID: `com.worktracker.today` (reverse-DNS form required by the
  SDK; only has to be unique on this machine).
- **Early spike:** confirm that the Stream Deck app renders SVG `<text>`
  with the system font as expected. If it doesn't, render the text as
  paths or switch to a PNG via a canvas library.

### Settings (property inspector)

Stored as **global** plugin settings (one key, one server):

| Setting | Default | Validation |
|---|---|---|
| Server URL | empty | `https://` URL (allow `http://localhost` for dev) |
| Token | empty | non-empty; shown as a password field |
| Daily target (h) | 8 | 1–16, step 0.5 |
| Refresh interval (s) | 60 | 15–900 |

The token ends up in plain text in the Stream Deck app's settings store on
the Mac. Acceptable because it's read-only and scoped to one number.

## Phase 3: Behavior and rendering

- **Polling only while visible:** start the timer on `willAppear`, stop it
  on `willDisappear` (another profile/page, Stream Deck unplugged). Fetch
  once immediately on appear and on settings change. Mirrors the
  dashboard's "pause in background tabs" rule. On top of that, no
  requests while the Mac is idle (see "Idle handling" below).
- **Rendering** (`render.ts`, ported 1:1 from the prototype's ring
  variant): ring with one segment per target hour (a half-hour target
  such as 7.5 h gets a final half-size segment, as in the prototype); work color `#3987e5`
  (the dashboard's dark-theme work color); overtime as a second lap in
  `#e5534b`, label `+h:mm` in red; status dot above the time, green while a
  session is running, grey otherwise. Static images only, no animation.
- **States:**
  - `ok`: as above.
  - `offline` (network error, timeout, 5xx): keep the last value, rendered
    grey with a small red "x" badge. If the last value's `date` isn't
    today anymore, show `0:00` grey instead. Retry on the normal interval.
  - `unauthorized` (401): lock icon + "Token prüfen".
  - `unconfigured` (URL or token missing): gear icon + "Einrichten".
- **Key press:** `streamDeck.system.openUrl(serverUrl)`; additionally
  triggers an immediate refresh.
- `fetch` timeout 10 s; overlapping fetches are skipped, not queued.

## Phase 4: Build, install, CI, docs

- `build-plugin.sh`: `npm ci && npm run build && streamdeck validate && streamdeck pack`
  → `dist/com.worktracker.today.streamDeckPlugin`; double-click installs
  it. Analogous to `mac-tracker/build-app.sh`.
- Development: `streamdeck link com.worktracker.today.sdPlugin` +
  `npm run watch`, `streamdeck restart com.worktracker.today`.
- **CI** `.github/workflows/streamdeck-plugin.yml`: path-filtered to
  `streamdeck-plugin/**` and the workflow file; runs on `ubuntu-latest`
  (pure Node, no Mac needed for tests): `npm ci`, typecheck, `vitest run`,
  `npm run build`. `streamdeck validate` too if the CLI runs headless.
- **Versioning:** the manifest's `Version` (four-part, e.g. `1.34.0.0`)
  becomes a fourth place that mirrors the app version → add it to the
  versioning section in `CLAUDE.md`.
- Docs: `streamdeck-plugin/README.md` (setup, token, build, install),
  `CLAUDE.md` (component list, commands, CI), this plan → status
  "implemented".

## Rollout

1. Phase 1 as its own commit (v1.33): endpoint + tests + docs.
2. Set `WIDGET_API_TOKEN` in Vercel (production), deploy, check with
   `curl -H "Authorization: Bearer …" https://<server>/api/widget/today`.
3. Phases 2–4 as a second commit (v1.34): plugin, CI, docs.
4. Build and install on the Mac, enter URL + token in the property
   inspector, compare with the dashboard (work filter, today).

## Idle handling (decided: skip polling while the Mac is idle)

With a plain 60 s interval the plugin would query the server whenever the
Mac is awake and the key is visible, including long idle stretches. Every
request hits Neon, so Neon would never auto-suspend while the Mac is awake
(the dashboard avoids this by pausing in background tabs). Alternatives
considered: accepting the load, or backing off after the server reports
`isActive: false` for a while.

Decision:

- Every 15 s the plugin reads the Mac's own input idle time locally:
  `HIDIdleTime` (nanoseconds) from `ioreg -c IOHIDSystem -d 4`. No network,
  no server load.
- Idle > 5 min → no server requests. The key keeps the last value and
  stays in the normal (not grey) rendering, since nothing is wrong.
- Idle drops back below the threshold → fetch immediately, then resume the
  normal interval.
- A key press always fetches, idle or not.
- Across midnight while idle: once the last value's `date` is no longer the
  Mac's local date, the key shows `0:00` instead of yesterday's total
  (assumes the Mac runs in the same time zone as `APP_TIME_ZONE`).
- Accepted trade-off: work tracked on another device (Windows) while the
  Mac is idle appears only once the Mac is used again or the key is pressed.
- If `ioreg` can't be run or parsed, the plugin treats the Mac as active
  (i.e. falls back to plain interval polling) and logs it once.
- The idle threshold is a constant (5 min), not a setting.
- `idle.ts` gets its own module: the `ioreg` output parser is pure and
  unit-tested with captured sample output; the process call is injected.
