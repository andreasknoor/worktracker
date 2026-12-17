# Data Model

This is the target schema for the new Postgres database. It is a new design (informed by the old SQLite schema) — not a migration, since no historical data is being carried over.

## `devices`

One row per tracker installation (one Windows laptop, one Mac laptop, etc.).

| Column | Type | Notes |
|---|---|---|
| `id` | uuid / serial PK | |
| `name` | text | user-chosen label, e.g. "Work Laptop (Windows)" |
| `platform` | text | `"windows"` \| `"mac"` — informational only |
| `api_key_hash` | text | hash of the device's API key (never store the raw key) |
| `idle_threshold_minutes` | integer | per-device, not global — see `IMPLEMENTATION_NOTES.md` |
| `poll_interval_seconds` | integer | per-device, not global — see `IMPLEMENTATION_NOTES.md` |
| `tracking_mode` | text | `"auto"` (default) \| `"alwaysWork"` \| `"alwaysLeisure"` — the device's **current** work/leisure mode (overrides the default weekday=work/weekend=leisure classification). Classification itself uses `device_tracking_mode_history` below, so changing this never reclassifies past time; see `API_CONTRACT.md`'s "Work/leisure filtering" |
| `created_at` | timestamptz | |
| `last_seen_at` | timestamptz, nullable | updated on each successful event ingest |
| `revoked_at` | timestamptz, nullable | soft-revoke (`DELETE /api/devices/{id}`) — key stops working, row and history stay intact. A device can additionally be hard-deleted (`?permanent=true`, only once already revoked) via `DevicesRepository.delete`; see `activity_events.device_id` below for what happens to its events. |

## `device_tracking_mode_history`

Every `tracking_mode` a device has had, and from when. Work/leisure
classification uses the mode **in effect when the activity happened**
(`classifySlices` in `packages/core/src/classification.ts`).

| Column | Type | Notes |
|---|---|---|
| `id` | bigserial PK | tie-breaker for two rows with the same `effective_from` (the later row wins) |
| `device_id` | uuid FK → `devices.id`, `ON DELETE CASCADE` | a permanently deleted device's history goes with it; its orphaned events fall back to `auto` |
| `tracking_mode` | text | same values as `devices.tracking_mode` |
| `effective_from` | timestamptz | server time when the change was received — never client-supplied and never in the past, so a classified time slice never changes afterwards |
| `created_at` | timestamptz | insert time (ops/debugging only) |

Index: `(device_id, effective_from)`. A device's first row is written with
the device itself (`auto`, effective from `created_at`); existing devices
were seeded with their mode at migration time, effective from `created_at`
(`scripts/migrations/2026-10-01-tracking-mode-history.mjs`). A new row is
only written when the mode actually changes, together with
`devices.tracking_mode` in one atomic statement. Activity before a device's
first row uses that first row's mode; a device without rows uses
`devices.tracking_mode`.

## `activity_events`

Raw activity timestamps only — never key content or window titles. The one exception (v1.35/v1.36, Mac tracker): the label of an **AI tool** from the dashboard's AI tool list when the frontmost app matches it (`ai_tool`, below); the name or bundle id of any other app is never sent. This is the single source of truth; work sessions are always derived from this table, never persisted.

| Column | Type | Notes |
|---|---|---|
| `id` | bigserial PK | |
| `device_id` | uuid/int FK → `devices.id`, **nullable**, `ON DELETE SET NULL` | Null means the owning device was permanently deleted (see above) — the event row itself is never deleted, so historical hours keep counting, just without a device to attribute them to (`getOrphanedEventsInRange` in `sessionsService.ts`, folded into the aggregated view using default idle-threshold/poll-interval/`auto`-tracking-mode settings). |
| `timestamp_utc` | timestamptz | when the input event occurred (client-observed time, sent as UTC) |
| `work_type` | text, **nullable**, `'work'` / `'leisure'` | the work type chosen in the tracker's menu when the event was captured (v1.30); `NULL` = "as defined on the server", i.e. the device's tracking-mode history decides. Every event before v1.30 is `NULL`. Stamped per event because events can sit in a tracker's offline queue for days (`scripts/migrations/2026-10-02-event-work-type.mjs`). |
| `ai_tool` | text, **nullable**, 1–40 chars | the AI tool the user was working in when the event was captured (v1.35), a label from the AI tool list such as `Claude Code` or `ChatGPT`; `NULL` = none, or a tracker that doesn't report it (every event before v1.35). A free label, not an enum, since the list is maintained in the dashboard. Stamped per event for the same offline-queue reason as `work_type` (`scripts/migrations/2026-12-02-event-ai-tool.mjs`). |
| `project_mode` | text, **nullable**, `'none'` / `'project'` | the project choice in the tracker's menu when the event was captured (v1.50): `NULL` = follow the default project (every event before v1.50), `'none'` = explicitly no project, `'project'` = `project_id`. `'project'` without an id (the project was hard-deleted) reads as no project. Per event for the same offline-queue reason as `work_type` (`scripts/migrations/2026-12-17-projects.mjs`). |
| `project_id` | uuid FK → `projects.id`, **nullable**, `ON DELETE SET NULL` | only with `project_mode = 'project'` (check constraint) |
| `created_at` | timestamptz | server insert time (for debugging/ops, not used in calculations) |

Index: `(device_id, timestamp_utc)` and a plain index on `timestamp_utc` for cross-device range queries.

## `projects`

A sub-level of work time (v1.50, `docs/PLAN_PROJECT_TRACKING.md`),
maintained in the dashboard.

| Column | Type | Notes |
|---|---|---|
| `id` | uuid | primary key |
| `name` | text | 1–40 characters; unique (case-insensitive) among active projects |
| `color` | text | `#rrggbb`, lower case |
| `sort_order` | integer | order in menus, filter and Stream Deck cycle |
| `archived_at` | timestamptz, nullable | archived projects keep their time but leave all menus |
| `created_at` | timestamptz | |

## `default_project_history`

Every change of the default project, effective from the server's receive
time. `project_id` NULL means "no default from then on"; with no row at all
there has never been one, so time before the first row has no project. The
current default is the latest row. Work time without an explicit project
choice belongs to the default in effect when it happened (`attributeProjects`
in `packages/core/src/projectAttribution.ts`).

| Column | Type | Notes |
|---|---|---|
| `id` | bigserial | tie-breaker for equal `effective_from` |
| `project_id` | uuid, nullable | `ON DELETE SET NULL` |
| `effective_from` | timestamptz | |
| `created_at` | timestamptz | |

## `settings`

Global key/value store, same shape as the original SQLite `Settings` table — single source of truth for tracker + dashboard configuration. (If multi-user support is ever added later, this would need a `user_id` column; out of scope for v1, which is single-user/multi-device.)

| Key | Type | Default | Meaning |
|---|---|---|---|
| `IdleThresholdMinutes` | number | `30` | gap size (minutes) that ends a session |
| `PollIntervalSeconds` | number | `30` | how often trackers poll for new input |
| `CoreHoursStart` | `"HH:mm"` string | `"09:00"` | highlighted band start in the timeline chart |
| `CoreHoursEnd` | `"HH:mm"` string | `"18:00"` | highlighted band end in the timeline chart |
| `DeviceStaleThresholdHours` | number | `24` | hours since a device's `lastSeenAt` before the dashboard's health banner warns about it |
| `AiTrackingConfig` | JSON string | the defaults in `src/server/aiTrackingConfig.ts` | which apps count as AI tools (name + macOS bundle ids) and the Claude Code settings; edited in the dashboard, fetched by the Mac tracker (v1.35). An unreadable value falls back to the defaults. |

Note: `StartWithWindows` and `TrackerExePath` from the original schema were tracker-local concerns (Windows registry autostart, tracked via the dashboard talking to the same local machine). In the client/server model, autostart is configured locally per tracker installation (each OS's own mechanism) and is no longer something the server needs to store or broker — the dashboard no longer has a way to reach into a specific device's OS to toggle it. If per-device autostart status still needs to be visible in the dashboard, model it as a per-device field (e.g. `devices.autostart_enabled`, reported by the tracker itself), not a global setting.

## Derived, never persisted

- **Work sessions** — computed from `activity_events` + `IdleThresholdMinutes` via the session-calculation logic (`SESSION_LOGIC_SPEC.md`). Recomputing from raw data means changing the idle threshold retroactively recalculates all history with no migration.
- **Daily/weekly/monthly aggregates, "live" today/current-session state** — all computed on read from sessions, exactly as in the original `StatisticsService`.
