# WorkTracker Mac Tracker

A native macOS menu-bar app (Swift Package Manager, AppKit). Polls input
activity via `CGEventSource` (timing only — never key content or window
titles) and pushes timestamps to the WorkTracker server. See
`../docs/API_CONTRACT.md` for the wire protocol shared with the Windows
tracker, and `../docs/NOTES_FOR_MAC_BUILD.md` for why this only builds here.

## Build & test

```sh
swift build
swift test
```

`swift test` requires the full Xcode toolchain's `XCTest.framework`, which
the Command Line Tools alone don't include. If `xcode-select -p` points at
`/Library/Developer/CommandLineTools` rather than an `Xcode.app`, run tests
with:

```sh
DEVELOPER_DIR=/Applications/Xcode.app/Contents/Developer swift test
```

## Run

Run it as a proper `.app` bundle, not the raw `swift run`/`.build/` binary —
a bundle-less process has no `CFBundleIdentifier`, and AppKit logs "missing
main bundle identifier" for it. In practice this means Control Center often
fails to render the menu-bar icon at all, even though the process is alive
and the status item registration technically succeeds.

```sh
./build-app.sh          # builds a release binary and packages dist/WorkTrackerTracker.app
open dist/WorkTrackerTracker.app
```

To stop it: `pkill -f WorkTrackerTracker` (there's no Dock icon to quit
from — `LSUIElement` in `Info.plist` hides it from the Dock and app
switcher — but the **Quit WorkTracker** menu-bar item works too).

`swift run` still works for quick local iteration on non-UI logic, but
don't rely on it to actually verify the menu-bar icon shows up — only the
bundled `.app` reliably does.

On first launch the menu-bar icon shows "Not configured". Open
**Settings…** and enter the server URL (e.g.
`https://your-project.vercel.app`) and the device API key issued once by
`POST /api/devices` in the dashboard's Devices panel.

The **Tracking mode** submenu decides how the time captured from now on
counts: **Work**, **Leisure**, or **As defined on server**, which uses the
device's mode set in the dashboard (Auto = weekdays work, weekends leisure;
Work; Leisure) and shows it in the entry's label. The choice is local and
instant, works offline (each queued event carries the setting it was
captured under), survives restarts, and never changes time already tracked.
The dashboard's mode only applies while this is on "As defined on server".

**AI tools** (v1.36): on every captured event the tracker also stamps which
AI tool you were working in, so the dashboard can show how much of your time
was spent in AI tools. The list of apps is maintained in the dashboard and
fetched from the server at launch and then hourly; the last copy is cached in
`ai-config.json`, and built-in defaults apply until the server has been
reached once. The tracker reads the frontmost app's bundle id and matches it
against that list **on the Mac**; only the label of a match (e.g. "ChatGPT")
is sent. The bundle id of any other app, window titles and URLs are never
read or sent. Claude Code runs inside other apps, so it counts when its hook
has touched `claude-code-heartbeat` (same folder) within the configured
window and one of the configured host apps (a terminal, an editor, the
Claude app) is in front. The menu shows the tool of the most recent event
("AI tool: …") and warns if the server is too old to store it. Hook setup:
see the Claude Code hook section below once it exists; without the hook only
the listed apps count.

Configuration and the pending-events queue are stored at
`~/Library/Application Support/WorkTracker/`.

## Structure

- `AITracking.swift` — the AI tool list (`AITrackingConfig`, with its `ai-config.json` cache), the pure detection rule (`AIToolDetector`) and its sources (frontmost app, hook heartbeat file).
- `Config.swift` — `TrackerConfig` (server URL, API key, poll interval, work type setting) and its JSON persistence.
- `IdleMonitor.swift` — the pure "was the user active during this poll window" decision (`shouldRecordActivity`), plus the real `CGEventSource`-backed timer loop.
- `ActivityQueue.swift` — persisted queue of not-yet-sent timestamps (each with its work type and AI tool); survives quits and network blips.
- `APIClient.swift` — `POST /api/events`, batched, Bearer-authenticated, with the batch's work type and per-event AI tools; `GET /api/tracker/mode`; `GET /api/tracker/ai-config`.
- `TrackingMode.swift` — the work type setting, the server's tracking-mode values and `TrackingModeController` (mirrors the server mode for the menu: startup read, server-reported updates).
- `StatusBarController.swift` / `AppDelegate.swift` / `main.swift` — the menu-bar UI shell wiring the above together.

`Config`, `IdleMonitor`'s decision function, `AIToolDetector`, `ActivityQueue`, `TrackingModeController` and the API client's request/response handling are unit
tested (`Tests/WorkTrackerTrackerTests/`) against fakes — no real network or
system input state involved. The UI shell is intentionally thin and not
unit-tested, same split as the server side (`packages/core` vs.
`src/server`).
