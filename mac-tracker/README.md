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

**Projects** (v1.52; plan: `docs/PLAN_PROJECT_TRACKING.md`): once projects
exist in the dashboard, the same submenu lists them in place of **Work**:
each project (the default one marked "(default)"), **No project**, then
Leisure and As defined on server. Picking the default project *follows* the
default, so a later change in the dashboard is followed without a click; any
other project is pinned. Over five projects move into a nested submenu. The
active project's short name sits next to the menu-bar icon. Like the work
type, the choice is stamped on each event at capture time, so it works
offline and is never retroactive. The list is cached in `projects.json`
(never in `config.json`), fetched at launch, hourly and when the menu opens
with a copy over a minute old; the default also arrives with every accepted
batch. A pinned project that gets archived or deleted falls back to the
default, with a one-line notice in the menu.

For the Stream Deck switch key the tracker also offers **local control**:
`project-state.json` (next to `config.json`, written on every change,
removed on quit; holds the choice, the resolved project, the work type, the
list and the tracker's pid, never a key or activity data), and the URL scheme
`worktracker://project?choice=default|none|leisure|<project id>`, applied
exactly like a menu click (ids not on the list are ignored). Try it with
`open "worktracker://project?choice=none"`.

**Open Dashboard** (v1.42) opens the configured server URL in the default browser.

**Meetings** (v1.41): talking produces no keyboard or mouse input, so two
other signals count as activity. *Calls*: while Teams or a browser (for Teams
in the browser) has the microphone open, the tracker records activity as usual.
It reads only which processes use the microphone, never audio; matching
happens on the Mac and nothing about it is sent. This needs macOS 14.2 and no
permission, stops after 4 hours without input, and can be switched off in the
**Meeting** submenu. Any browser microphone use counts. *In person*: choose
"In a meeting for … minutes" there; time asleep (lid closed) is filled in on
wake, up to the chosen end. Quitting the tracker ends it. Meeting time is
stamped with the tracking mode, never with an AI tool.

**AI tools menu** (v1.39): "Mark frontmost app as AI tool…" adds the app you
were just in (name and bundle id) to the server's list after a confirmation;
this is the only time a bundle id leaves the Mac. "Install Claude Code
hook…" merges the same heartbeat hooks as `scripts/install-claude-code-hook.sh`
into `~/.claude/settings.json` (backup first, existing hooks kept, a file it
can't parse is left alone; restart running Claude Code sessions afterwards).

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
("AI tool: …") and warns if the server is too old to store it. Without the
Claude Code hook (next section) only the listed apps count.

### Claude Code hook (once per Mac)

Claude Code time is recognized through three user-level Claude Code hooks
(`UserPromptSubmit`, `PreToolUse`, `Stop`) that only touch
`~/Library/Application Support/WorkTracker/claude-code-heartbeat`. They read
nothing from the session and make no network calls. Being user-level, they
apply to the CLI, the IDE extensions and the Claude desktop app's Code tab.
Install them on every Mac that runs the tracker:

```sh
sh scripts/install-claude-code-hook.sh --dry-run   # show what would change
sh scripts/install-claude-code-hook.sh             # install; safe to re-run
sh scripts/install-claude-code-hook.sh --uninstall # remove exactly these hooks
```

The script merges into `~/.claude/settings.json`, keeps everything already in
it (other hooks included), backs the file up first
(`settings.json.bak-<timestamp>`) and refuses a file that isn't valid JSON.
It needs `python3` (Xcode command line tools). Restart running Claude Code
sessions afterwards; `/hooks` in Claude Code lists what's active.

Without the script, add this to the `hooks` object in `~/.claude/settings.json`
(merge it into an existing `Stop` list rather than replacing it):

```json
"hooks": {
  "UserPromptSubmit": [{ "matcher": "", "hooks": [{ "type": "command", "command": "mkdir -p \"$HOME/Library/Application Support/WorkTracker\" && touch \"$HOME/Library/Application Support/WorkTracker/claude-code-heartbeat\" || true" }] }],
  "PreToolUse":       [{ "matcher": "", "hooks": [{ "type": "command", "command": "mkdir -p \"$HOME/Library/Application Support/WorkTracker\" && touch \"$HOME/Library/Application Support/WorkTracker/claude-code-heartbeat\" || true" }] }],
  "Stop":             [{ "matcher": "", "hooks": [{ "type": "command", "command": "mkdir -p \"$HOME/Library/Application Support/WorkTracker\" && touch \"$HOME/Library/Application Support/WorkTracker/claude-code-heartbeat\" || true" }] }]
}
```

To check it: send a prompt in Claude Code, then `ls -l ~/Library/Application\ Support/WorkTracker/claude-code-heartbeat`
shows a fresh modification time; with a host app (Terminal, iTerm2, Ghostty,
VS Code, Cursor, the Claude app) in front, the tracker's menu says
"AI tool: Claude Code" for as long as the freshness window (default 10
minutes, set in the dashboard) lasts.

Configuration and the pending-events queue are stored at
`~/Library/Application Support/WorkTracker/`.

## Structure

- `AITracking.swift` — the AI tool list (`AITrackingConfig`, with its `ai-config.json` cache), the pure detection rule (`AIToolDetector`) and its sources (frontmost app, hook heartbeat file).
- `scripts/install-claude-code-hook.sh` — installs/removes the Claude Code heartbeat hooks (tested in `../test/scripts/claudeCodeHook.test.ts`).
- `Config.swift` — `TrackerConfig` (server URL, API key, poll interval, work type setting) and its JSON persistence.
- `IdleMonitor.swift` — the pure "was the user active during this poll window" decision (`shouldRecordActivity`), plus the real `CGEventSource`-backed timer loop.
- `MeetingDetection.swift` — microphone-use source, the call rule and the announced in-person meeting.
- `ActivityQueue.swift` — persisted queue of not-yet-sent timestamps (each with its work type and AI tool); survives quits and network blips.
- `APIClient.swift` — `POST /api/events`, batched, Bearer-authenticated, with the batch's work type and per-event AI tools; `GET /api/tracker/mode`; `GET /api/tracker/ai-config`.
- `ProjectTracking.swift` — project choice, the cached list (`projects.json`), the pure menu/stamping rules (`ProjectTracking`), the `worktracker://` URL parser and the Stream Deck state file.
- `TrackingMode.swift` — the work type setting, the server's tracking-mode values and `TrackingModeController` (mirrors the server mode for the menu: startup read, server-reported updates).
- `StatusBarController.swift` / `AppDelegate.swift` / `main.swift` — the menu-bar UI shell wiring the above together.

`Config`, `IdleMonitor`'s decision function, `AIToolDetector`, `ActivityQueue`, `TrackingModeController` and the API client's request/response handling are unit
tested (`Tests/WorkTrackerTrackerTests/`) against fakes — no real network or
system input state involved. The UI shell is intentionally thin and not
unit-tested, same split as the server side (`packages/core` vs.
`src/server`).
