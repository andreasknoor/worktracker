# WorkTracker Stream Deck plugin

One Stream Deck key ("Today") that shows today's tracked **work** time as an
hour ring: one segment per hour of the daily target, time in the center,
percentage below, overtime as a red second lap, and time in AI tools as a thin
inner ring (same scale, full = daily target) with its value above the time. The
dot in the top-left corner is green while a session is running. A short press switches
between work (blue), leisure (orange) and total (both colors) and refreshes;
holding the key for half a second opens the dashboard. Percentage and overtime
exist for work only; the other modes show their name instead and a ring that
stays full beyond the daily target. The mode is remembered per key. Total counts
overlapping work and leisure devices once, so it can be less than their sum, and
the split of its ring is then approximate. A server before v1.47 only offers work. macOS only; a standalone npm project, not part of the
root workspace. Design and decisions: `docs/PLAN_STREAM_DECK_PLUGIN.md`.

## Setup

1. Server side: set `WIDGET_API_TOKEN` in Vercel (production) and redeploy.
   Generate it with
   `node -e "console.log(require('node:crypto').randomBytes(32).toString('base64url'))"`.
   The token only grants `GET /api/widget/today` (see `docs/API_CONTRACT.md`).
2. Install the plugin (below), drag **WorkTracker → Today** onto a key.
3. In the key's inspector enter server URL, token, daily target (1-16 h, half-hour
   steps, default 8), refresh interval (15-900 s, default 60) and the text sizes of
   time, AI time and percentage (upper limits: text that would touch the ring is
   shrunk, e.g. from 10 h on). The settings are
   global (one server) and the token is stored in plain text in Stream Deck's
   settings on this Mac.

## Build and install

Requires Node 24+, the Elgato CLI (`npm i -g @elgato/cli`) and Stream Deck 7.1+.

```sh
./build-plugin.sh   # npm ci, build, validate, pack
open dist/com.worktracker.today.streamDeckPlugin   # installs it
```

Development: `streamdeck dev` (once, enables developer mode), then
`streamdeck link com.worktracker.today.sdPlugin`, `npm run watch`. Logs are in
`com.worktracker.today.sdPlugin/logs/`.

```sh
npm run typecheck
npm test
```

## Behavior

- Fetches only while the key is visible, once on appear / settings change / key
  press, then every refresh interval.
- No scheduled requests while the Mac has had no input for more than 5 minutes
  (`HIDIdleTime` via `ioreg`); the key keeps the last value and fetches again
  within 15 s of input. If idle time can't be read, the Mac counts as active.
  Work on another device while the Mac is idle shows up once the Mac is used
  again or the key is pressed.
- Keys: unconfigured ("Einrichten"), token rejected ("Token prüfen"), server
  unreachable (last value in grey with a red badge).

## Limitation: time zone

After midnight the key shows `0:00` as soon as the last value's date is no
longer the Mac's local date. That assumes the Mac runs in the same time zone as
the server's `APP_TIME_ZONE`.

## Version

`com.worktracker.today.sdPlugin/manifest.json` `Version` (four parts, `x.y.0.0`)
mirrors the app version and is bumped with it.
