# Plan: Tracking Time Spent in AI Tools

Status: **Phase 1 (server + core) implemented in v1.35, phase 2 (Mac
tracker) in v1.36, phase 3 (Claude Code hook) in v1.37, phase 4 (dashboard:
overlay and filter toggles, KPI tile, per-tool card, bar/timeline overlay,
session-log column, live "in <tool>", AI tool list editor behind the sparkles
button, `aiTool` on `/api/stats/live`, `aiSeconds` on the widget, and
`POST /api/tracker/ai-apps` for phase 5) in v1.38**, written 2026-12-01
against v1.34; phase 5 (tracker menu items "Mark frontmost app as AI tool…"
and "Install Claude Code hook…", AI share on the Stream Deck key) in v1.39. Decisions taken on 2026-12-02: the Claude Code
heuristic below is good enough; the AI app list lives on the server and is
edited in the dashboard; the dashboard gets an optional AI **overlay** and a
separate **"AI time only" filter**.
Platform: **macOS only.** The Windows tracker is out of scope and stays
unchanged (it simply never sends AI attribution, see "Compatibility").

## Goal

On top of "was there activity on this device", record **which AI tool the
activity happened in**, as an overlay on the existing sessions:

- **Claude Code** (CLI in any terminal or IDE, and the Code tab of the
  Claude desktop app), detected through Claude Code hooks.
- **Any number of AI desktop apps** (Claude chat, ChatGPT, Perplexity, ...),
  detected by the frontmost app. The list of apps is **configuration, not
  code**: it can be extended without a new tracker build.

The dashboard shows how much of the tracked time was spent in AI tools, in
total and per tool. AI time never adds to the total: it is always a subset
of time that is already counted.

Out of scope: AI tools used in a browser tab (claude.ai, chatgpt.com, ...).
Detecting them requires reading window titles or URLs, which needs the
Accessibility permission and breaks the tracker's "no window titles"
boundary. Claude Code running remotely (SSH, cloud sessions) is also out of
scope, since the hook does not fire on this Mac.

## Functional view

| Situation at a poll tick with activity | Event is attributed to |
|---|---|
| Frontmost app is in the AI app list (e.g. ChatGPT) | that app's name, e.g. `ChatGPT` |
| Frontmost app is a Claude Code host (Terminal, iTerm, Ghostty, VS Code, Cursor, Claude desktop) **and** a Claude Code hook fired within the freshness window | `Claude Code` |
| Anything else | nothing (plain activity, as today) |

The Claude Code rule wins over the app list, so the Code tab inside the
Claude desktop app counts as Claude Code, while chatting in the same app
counts as `Claude` (as long as no Claude Code session was active in the last
few minutes; see "Known inaccuracies").

Behavior:

- **Not retroactive.** Like the work type, the AI tool is stamped on each
  event at capture time and travels with it through the offline queue.
- **Configured in the dashboard, not on the Mac.** The app list and the
  Claude Code settings live on the server (`GET/PUT /api/settings/ai-tracking`)
  and the tracker fetches them (`GET /api/tracker/ai-config`) at launch and
  periodically, caching the last copy in its `config.json` so it keeps
  working offline. The built-in defaults apply until something is saved.
  Missing or broken AI settings never break the rest of the config (the API
  key must survive, see the work type's tolerant decoding).
- **Visible in the menu.** The tracker menu shows the current attribution,
  e.g. "AI: ChatGPT" / "AI: –", so the configuration can be checked at a
  glance.
- **Per device, merged like everything else.** Two Macs using AI tools at the
  same time count once in the AI total (union), and in each tool's own total.

## Privacy

The tracker reads the frontmost app's **bundle identifier** locally on every
poll tick and matches it against the configured list. Only the configured
**display name of a matched AI tool** is ever sent; the bundle id of
non-matching apps never leaves the Mac. No window titles, URLs, prompt
content or key content are read. `docs/CONCEPT.md` and the comment in
`IdleMonitor.swift` are updated to state the new, slightly wider boundary
precisely ("frontmost app, matched locally against an allowlist").

The Claude Code hook only touches a file; it reads nothing from the session.

## Technical design

### 1. Claude Code heartbeat (hook)

A user-level hook in `~/.claude/settings.json` (merged into the existing
`hooks` block, next to the `Stop` sound hook):

```json
"UserPromptSubmit": [{ "matcher": "", "hooks": [{ "type": "command", "command": "~/Library/Application\\ Support/WorkTracker/claude-code-heartbeat.sh" }] }],
"PreToolUse":       [{ "matcher": "", "hooks": [{ "type": "command", "command": "..." }] }],
"Stop":             [{ "matcher": "", "hooks": [{ "type": "command", "command": "..." }] }]
```

There is no script file: the hook command itself is the one-liner
`mkdir -p "$HOME/Library/Application Support/WorkTracker" && touch "$HOME/Library/Application Support/WorkTracker/claude-code-heartbeat" || true`
(the `mkdir` covers a Mac whose tracker hasn't created the folder yet,
`|| true` keeps a failure from ever disturbing a Claude Code session). So
installing means only merging a JSON snippet into `~/.claude/settings.json`.
The tracker reads the file's modification time; "fresh" means newer than
`freshnessSeconds` (default 600 s, covering reading a long answer before the
next prompt).

Why a file and not a direct HTTP call from the hook: it needs no API key in
the hook, works offline, adds no latency to Claude Code, and keeps a single
pipeline (the tracker) as the only writer of events. User-level hooks apply
to the CLI, the IDE extensions and the desktop app's Code tab alike.

Setup is `mac-tracker/scripts/install-claude-code-hook.sh` (idempotent;
merges into the settings, keeping everything in them; backs the file up;
`--dry-run` and `--uninstall`), or the snippet in `mac-tracker/README.md` by
hand. A menu item "Install Claude Code hook…" in the tracker is an optional
later phase.

### 2. Mac tracker

- **Config** (`AITracking.swift`): a cached copy of the server's AI tracking
  config (same shape as below, see `GET /api/tracker/ai-config`) in its own
  `ai-config.json`, not in `config.json`, so a problem with it can never cost
  the API key. A missing or unreadable file means the built-in defaults. The
  tracker refreshes it at launch and then hourly. The heartbeat file's path
  is fixed (`claude-code-heartbeat` next to `config.json`), so the server's
  config doesn't carry it:

  ```json
  "aiTracking": {
    "enabled": true,
    "apps": [
      { "name": "Claude",     "bundleIds": ["com.anthropic.claudefordesktop"] },
      { "name": "ChatGPT",    "bundleIds": ["com.openai.chat", "com.openai.codex"] },
      { "name": "Perplexity", "bundleIds": ["ai.perplexity.macv3", "ai.perplexity.mac"] }
    ],
    "claudeCode": {
      "enabled": true,
      "heartbeatFile": "~/Library/Application Support/WorkTracker/claude-code-heartbeat",
      "freshnessSeconds": 600,
      "hostBundleIds": [
        "com.apple.Terminal", "com.googlecode.iterm2", "com.mitchellh.ghostty",
        "com.microsoft.VSCode", "com.todesktop.230313mzl4w4u92",
        "com.anthropic.claudefordesktop"
      ]
    }
  }
  ```

  Bundle ids verified on this Mac on 2026-12-01: Claude
  `com.anthropic.claudefordesktop`, Perplexity `ai.perplexity.macv3`, the
  installed `ChatGPT.app` reports `com.openai.codex`, VS Code
  `com.microsoft.VSCode`, Terminal `com.apple.Terminal`. The others are
  unverified defaults. `mdls -name kMDItemCFBundleIdentifier -raw /Applications/X.app`
  gives the id of any app.

- **Detection** (new `AIToolDetector.swift`): a pure function
  `detectAITool(frontmostBundleId:, heartbeatAge:, settings:) -> String?`
  implementing the table above, unit tested without AppKit. The real inputs
  come from `NSWorkspace.shared.frontmostApplication?.bundleIdentifier` (no
  permission needed) and the heartbeat file's mtime, behind a protocol like
  `SystemIdleTimeSource`.
- **Capture** (`AppDelegate.recordActivity`): `enqueue(Date(), workType:,
  aiTool: detector.current())`.
- **Queue** (`ActivityQueue.swift`): `Entry` gets `aiTool: String?`; the
  persisted state gets a parallel `aiTools` array, loaded as all-`nil` when
  missing (same pattern as `workTypes`). Chunks are still split only by work
  type; the AI tool goes per event (see wire format), because it changes far
  more often than the work type.
- **API client**: sends `aiTools` alongside `timestamps`.
- **Menu**: a read-only line "AI: <name>" / "AI: –", plus "Open config file"
  and "Reload config". Optional: "Mark '<frontmost app>' as AI tool", which
  appends the app that was frontmost before the menu opened to the list.

### 3. Wire format (`POST /api/events`)

New optional field, parallel to `timestamps`:

```json
{ "timestamps": ["...", "..."], "workType": "work", "aiTools": ["ChatGPT", null] }
```

- Missing → all `null` (old trackers, the Windows tracker).
- Must have the same length as `timestamps`, otherwise `400`.
- Each entry is `null` or a trimmed string of 1–40 printable characters,
  otherwise `400`.

The tool name is a free label from the tracker config, not an enum: the list
is dynamic, so the server keeps no registry of tools. Renaming a tool in the
config splits its history under two names; that's accepted.

### 4. Data model

- `activity_events.ai_tool text NULL` (`CHECK (char_length(ai_tool) BETWEEN 1 AND 40)`).
- Migration `scripts/migrations/2026-12-xx-event-ai-tool.mjs` (one
  `ALTER TABLE ... ADD COLUMN`), plus the same column in `schema.sql`.
- Inserts keep `ON CONFLICT DO NOTHING`; the first stored value wins, as with
  `work_type`.
- `InMemory*` and `Postgres*` repositories return `aiTool` with each event.
  No extra query: it's one more column in the event selects that already run.

### 5. Core: the AI overlay (`packages/core`)

New module `aiAttribution.ts`, pure and unit tested:

1. **Events → AI intervals, per device.** An event at `t` means "input during
   `(t - pollInterval, t]`" (that's what `shouldRecordActivity` reports), so
   an AI event becomes the interval `[t - pollInterval, t]` for its tool.
   Two consecutive events of the same tool no further apart than the idle
   threshold are also bridged: that gap is session time anyway (reading an
   answer, waiting for a run). It isn't bridged across an event of another
   tool or without one. Adjacent/overlapping intervals of the same tool are
   unioned.
2. **Clip to sessions.** Each device's AI intervals are intersected with that
   device's sessions from `calculateSessions`, so AI time can never exceed
   tracked time and noise events dropped by the resume-confirmation rule
   don't count.
3. **Merge across devices.** Per tool: union over devices. Overall AI time:
   union over all tools. A minute in which two tools were used on two Macs
   counts once in the AI total and once in each tool.
4. **Respect the existing filters.** With `?workType=`, the AI intervals are
   intersected with the classified segments of that type; `?deviceId=` limits
   the input as it already does. Day splitting reuses `splitByDay`.

The poll interval comes from each device row (orphaned events use the
default, like their session calculation).

### 6. API (stats)

Two independent, opt-in query parameters on `week`, `weeks`, `month`,
`week-timeline`, `summary` and `sessions` (without them the AI stamp isn't
even loaded, so nothing gets slower):

- `?aiOnly=true`: the **filter**. Each device's sessions are intersected with
  its AI intervals (any tool) before work/leisure classification, so every
  number of the response then covers AI time only.
- `?aiOverlay=true`: the **overlay**. Numbers stay as they are; the response
  adds the AI part of them, after all other filters. Always a subset.

| Endpoint | Added with `aiOverlay=true` |
|---|---|
| `summary` | `aiHours`, `aiByTool: [{ "tool": "Claude Code", "hours": 6.2 }, ...]` (sorted descending), `aiHours` per `daily` entry |
| `week`, `weeks`, `month` | `aiHours` per day |
| `week-timeline` | per day `aiSegments: [{ startMinutes, endMinutes, tools: [...] }]` |
| `sessions` | `aiMinutes` per row |

Not in phase 1: `live` (`aiTool` of the most recent event) comes with the
dashboard phase. The widget endpoint (Stream Deck) is unchanged; an AI share
on the key can be a later phase. Exact shapes: `docs/API_CONTRACT.md`, "AI
time (overlay and filter)".

### 7. Dashboard (`public/`)

- KPI card "AI time" with share of total and delta vs. prior period.
- Breakdown per tool (small horizontal bar list) for the selected period.
- Timeline: a thin band under each day's bars (or hatching) for
  `aiSegments`; tooltip names the tools.
- Totals: optional AI line/marker per bar.
- Live: "active on <device> · in Claude Code".
- Colors per tool: derived deterministically from the name (stable without a
  registry); the AI overlay must stay readable on top of the work/leisure
  colors in light and dark theme.

## Known inaccuracies (accepted)

- **Sampling.** The frontmost app is checked at the tick, while the input
  happened somewhere in the preceding poll interval. With 30 s polling the
  error per app switch is at most one interval.
- **Claude Code in a host app is a heuristic.** Plain shell work in a
  terminal within 10 minutes of a Claude Code prompt counts as Claude Code;
  chatting in the Claude desktop app shortly after using its Code tab counts
  as Claude Code too. `freshnessSeconds` tunes this.
- **Reading without input isn't counted**, exactly like all other tracked
  time: an AI answer read for longer than the idle threshold ends the
  session.
- **Background agents aren't counted**: a long Claude Code run while working
  in another app is attributed to that app, not to Claude Code. This is
  intentional — the tracker measures the user's time, not the agent's.

## Compatibility

- Existing rows get `ai_tool = NULL`: no AI time before the rollout.
- **Run `scripts/migrations/2026-12-02-event-ai-tool.mjs` before deploying
  v1.35**: the server's INSERT and SELECTs name `ai_tool`.
- Old Mac trackers and the Windows tracker keep working and send no
  `aiTools`.
- A new tracker talking to an old server: the server ignores unknown fields
  today, so the attribution is lost silently. Deploy the server first.

## Rollout (each phase bumps the minor version)

1. **Server + core** (done, v1.35): migration (run before deploy),
   ingestion, overlay computation and filter, stats fields, the server-side
   AI tool list with its dashboard and tracker endpoints, tests (core unit
   tests in `packages/core/test/aiAttribution.test.ts`, route tests in
   `test/routes/aiTools.test.ts`), `API_CONTRACT.md`, `DATA_MODEL.md`.
2. **Mac tracker** (done, v1.36): cached config with defaults, detector,
   queue/API client, menu line, tests (`AIToolTrackingTests.swift`,
   `ActivityQueueTests`, `APIClientTests`). Rebuild and install the app
   after the v1.35+ server is deployed, otherwise the menu warns that the
   server ignores AI tools.
3. **Claude Code hook** (done, v1.37): installer script with tests
   (`test/scripts/claudeCodeHook.test.ts`), README section, installed on the
   development Mac. Still to verify there, once the tracker with phase 2 is
   running: the menu line says "AI tool: Claude Code" after a prompt, with
   a host app in front.
4. **Dashboard**: an "AI overlay" toggle (KPI, per-tool breakdown, timeline
   band, AI share in the bars) and a separate "AI time only" toggle, both
   persisted like the other view state; an editor for the AI tool list
   (apps with bundle ids, Claude Code settings); live text ("in Claude
   Code") with `aiTool` on `/api/stats/live`.
5. **Optional**: "Install Claude Code hook…" and "Mark frontmost app as AI
   tool" menu items; AI share on the Stream Deck key.

## Decisions (2026-12-02)

- The Claude Code heuristic (fresh hook + host app frontmost) is the
  definition. The more precise variant (the hook reporting its host via
  `$TERM_PROGRAM`) isn't needed.
- The AI app list is maintained in the dashboard and stored on the server.
  Trackers fetch it (`GET /api/tracker/ai-config`) instead of getting it on
  every `POST /api/events` response, which would have cost a settings read
  per flush.
- No per-tool filter (`?aiTool=`). The dashboard offers an optional overlay
  (`aiOverlay`) and a separate on/off filter for AI time only (`aiOnly`); the
  per-tool breakdown is part of the overlay.
