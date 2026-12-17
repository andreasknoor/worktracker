# Plan: Tracking Time per Project

Status: **phase 1 (server and core) implemented in v1.50, phase 2
(dashboard) in v1.51, phase 3 (Mac tracker) in v1.52, phase 4 (Stream
Deck) in v1.53**. Written 2026-12-17 against v1.48.
Prototype of the Stream Deck keys (ring variants for the view key, states of
the switch key, both side by side, the switch key clickable):
https://claude.ai/artifact/5tZBRbG6Tc7fcoRiHPyBzG

## Decisions (2026-12-17)

| Topic | Decision |
|---|---|
| Model | Projects are a **sub-level of work** (not a replacement for work/leisure, not an independent dimension). Leisure time never has a project. |
| Project list | Maintained centrally on the server, in the dashboard. Events refer to a stable project **id**, never to a name. |
| Backward compatibility | Every existing event counts as "no project". No existing answer changes. |
| Default project | Optional, set in the dashboard settings. Applies to work time captured **without an explicit project choice**, on every device, **only from the moment it is set** (timestamped history, never retroactive). Unset = "no project". |
| Tracker menu | One radio group: the projects (the default one marked "(default)", choosing it means "follow the default"), "No project", "Leisure", "As defined on server". |
| Leisure projects | Not now. Added only if a real one shows up (the server already allows it, see "Core"). |
| Stream Deck | **Two actions**: (a) the **view key**: the existing "Today" action, its cycle extended by projects and "No project"; it only shows times. (b) a new **switch key**: changes the tracker's active project, cycling default → other projects → "No project" (→ "Leisure" if enabled, default off). |
| Switching path | **Local, on the same Mac**: the plugin tells the Mac tracker directly, the tracker reports its state back through a file. No new write access on the server. |
| Switch key, long press | Back to the default project immediately. |
| Dashboard target line | Hidden while a project filter is active. |
| Ring of the view key for a project | **Variant 1** of the prototype: ring against the shared daily target with hour marks, as on "Today", in the project's color, the project's name below the time. |

## Goal

Several employers or clients ("projects": P1, P2, later more) share the same
Mac. The user wants to:

- switch the current project **quickly**, from the tracker menu or a Stream
  Deck key;
- **filter the dashboard by project**;
- **see each project's time today** on the Stream Deck.

Work/leisure classification and the AI overlay stay as they are.

## Functional view

### Which project a moment of work time belongs to

For each moment of tracked time, in this order:

1. If it's classified as **leisure**: no project.
2. If the tracker stamped an **explicit choice** (a project or "No
   project"): that.
3. Otherwise the **default project in effect at that moment** (from its
   history), or "no project" if none was set then.

Step 3 covers the tracker's "follow the default" choice, the "As defined on
server" choice, the Windows tracker, old trackers and orphaned events alike.
Since the default has a history, changing it never moves past time: all time
before the first default was set stays "no project".

### Tracker menu (Mac)

```
✓ P1 (default)
  P2
  P3
  No project
  ─────────────
  Leisure
  As defined on server (currently: Auto)
```

| Choice | Work type stamped | Project stamped |
|---|---|---|
| P1 (default) | work | "follow the default" |
| P2 | work | P2 |
| No project | work | explicitly none |
| Leisure | leisure | – (irrelevant) |
| As defined on server | none (server decides) | "follow the default" |

- **Never retroactive**, works offline, survives a restart (as for the work
  type, `PLAN_TRACKER_LOCAL_WORK_TYPE.md`).
- Choosing the default project means **following** the default: if the
  default changes in the dashboard, the tracker follows without a click.
  Choosing any other project pins it.
- **Visible at a glance:** the active project's short name sits next to the
  menu-bar icon (nothing for "No project" or leisure). Under "As defined on
  server", the default project is shown as well.
- More than ~5 projects: they move into a "Project" submenu.

### Project list and default (dashboard)

- Project editor (modal, like the AI tool list): create, rename, recolor,
  reorder, archive. Name 1–40 characters, unique among active projects;
  color from a fixed palette that keeps the dashboard's contrast rules.
- **Archive, don't delete.** Archived projects leave the menus, the Stream
  Deck cycle and the filter's default list; their time stays theirs. A
  second step deletes an archived project for good; its events then become
  "no project".
- The default project is chosen in the same editor ("Default: none / P1 /
  …"). An archived project can't be the default; archiving the default
  resets the default to none (recorded in the history like any change).
- **Project filter** next to the other filters: "All", each project, "No
  project". Persisted like other view state; `?project=` in the URL wins.
  Hidden while no project exists. The 8 h target line is hidden while a
  project is selected.
- Later phase: a per-project breakdown card, a project column in the
  session log.

### Stream Deck

**(a) View key**, the existing "Today" action:

- Today's cycle is work → leisure → total. A per-key setting adds the
  projects and "No project" to it. Default: off, so an existing key looks
  exactly as before.
- With projects on, the cycle is: work → each active project in the
  dashboard's order (default first) → No project → leisure → total.
- Short press: next entry. Hold: open the dashboard (as today). It never
  changes anything in the tracker.
- A project entry: ring against the shared daily target in the project's
  color, the name below the time (prototype, section A, variant 1).

**(b) Switch key**, a new action:

- Shows the tracker's **active** project: name, "default" marker, and its
  time today. It looks clearly different from the view key (colored tile
  instead of a ring, "▶ ACTIVE" label; prototype, section B).
- **Short press:** next entry in the cycle default project → other projects
  in order → No project (→ Leisure, if the per-key setting is on; default
  off). The choice is applied once **~2 s** have passed without another
  press, so stepping from P1 to P3 never stamps P2. Until then the key shows
  "SWITCHING TO P3", with a countdown and a dashed frame.
- **Hold:** back to the default project, immediately.
- The cycle starts from the tracker's active entry, so switching in the
  tracker menu and on the key never get out of step.
- **Tracker not running, or too old to switch:** the key says so and a press
  does nothing (never pretends to switch). **Server offline:** switching
  still works (it's local), only the time shows "–:––" with the red offline
  badge used on "Today".

## Assessment

Points that shaped the plan:

1. **Forgetting to switch** is the main risk to the numbers, and nothing
   can be corrected afterwards. Three things counter it: the default
   project (the usual case needs no switching), the menu-bar label, and the
   switch key that always shows what's being tracked. A dashboard tool to
   reassign past time stays out: it would break the "never retroactive"
   rule all classification is built on.
2. **A default resolved at query time would rewrite history.** That's why
   the default has a timestamped history (like `tracking_mode`), and why the
   tracker must distinguish "follow the default" from "explicitly no
   project".
3. **Two Stream Deck keys separate reading from writing.** The view key can
   be pressed freely without changing anything; the switch key is the only
   place on the Stream Deck that changes state. It also maps onto two
   different paths: the view key reads from the server with the read-only
   widget token, the switch key writes locally to the tracker.
4. **Local switching only reaches the tracker on the Mac the Stream Deck is
   plugged into.** That's the setup here (all projects on one Mac). The
   gain: instant, offline, no new server credential.
5. **Projects on parallel devices** (e.g. the Windows PC working while the
   Mac is on P2): each device's time is attributed on its own, and overlaps
   count for both, as with `mixed`. The Windows tracker can only follow the
   default, which is good enough.

## Technical design

### Data model

```sql
CREATE TABLE projects (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name        text NOT NULL CHECK (char_length(name) BETWEEN 1 AND 40),
  color       text NOT NULL CHECK (color ~ '^#[0-9a-f]{6}$'),
  sort_order  integer NOT NULL DEFAULT 0,
  archived_at timestamptz,
  created_at  timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX projects_active_name_idx ON projects (lower(name)) WHERE archived_at IS NULL;

-- Every change of the default project, and from when (server receive time).
-- project_id NULL = no default from then on. No row at all = no default ever.
CREATE TABLE default_project_history (
  id             bigserial PRIMARY KEY,
  project_id     uuid REFERENCES projects (id) ON DELETE SET NULL,
  effective_from timestamptz NOT NULL,
  created_at     timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX default_project_history_effective_idx ON default_project_history (effective_from);

-- The tracker's project choice at capture time:
--   project_mode NULL      → follow the default (all existing rows)
--   project_mode 'none'    → explicitly no project
--   project_mode 'project' → project_id
ALTER TABLE activity_events
  ADD COLUMN project_mode text CHECK (project_mode IN ('none', 'project')),
  ADD COLUMN project_id   uuid REFERENCES projects (id) ON DELETE SET NULL,
  -- an id only with mode 'project'; mode 'project' without an id is allowed,
  -- because hard-deleting a project sets its events' id to NULL
  ADD CONSTRAINT activity_events_project_chk
    CHECK (project_id IS NULL OR project_mode = 'project');
```

- Existing rows: both columns `NULL` = "follow the default", and since the
  history is empty they resolve to "no project". Numbers stay identical.
- A hard-deleted project leaves `project_mode = 'project'` with
  `project_id NULL`. Such rows read as **no project**, not as "follow the
  default", which would hand them to whatever default was set back then.
- Adding nullable columns without a default is metadata-only in Postgres.
- Migration `scripts/migrations/2026-12-xx-projects.mjs` (`IF NOT EXISTS`,
  re-runnable, harmless for the old server code). Runs before the deploy.
- The current default is the latest history row; there's no separate
  settings key, so the two can't disagree.

### API

Dashboard-gated (middleware on **both** the exact path and `/*`, see
`CLAUDE.md`):

- `GET /api/projects?includeArchived=true|false` → `{ projects: [...],
  defaultProjectId: string | null }`.
- `POST /api/projects` `{ name, color }` → `201`; `409` on a duplicate active
  name.
- `PATCH /api/projects/:id` `{ name?, color?, sortOrder?, archived? }`;
  archiving the default also appends "no default" to the history.
- `DELETE /api/projects/:id` → hard delete, only if archived (`409`
  otherwise).
- `PUT /api/projects/default` `{ projectId: string | null }` → appends to
  the history only on an actual change (same pattern as
  `setTrackingMode`). `400` for an archived or unknown project.

Tracker-facing (device key, `/api/tracker/*`):

- `GET /api/tracker/projects` → `{ projects: [{ id, name, color }],
  defaultProjectId }`, active projects in sort order.

`POST /api/events`:

- Optional batch-level `"project": { "mode": "default" } | { "mode": "none" }
  | { "mode": "project", "id": "<uuid>" }`. Missing = default, so old
  trackers are unaffected. Malformed → `400`.
- A well-formed but **unknown id is stored as "none", not rejected**: a
  `400` would make the tracker drop the chunk and lose time. An unknown id
  can only come from a project deleted while the events sat in the queue,
  and deletion means "no project". Archived ids are accepted as they are.
- One project choice per request; trackers split chunks where it changes
  (together with the work type).
- `201` response adds `"acceptsProject": true` and `"defaultProjectId"`, so
  the tracker's "(default)" label follows dashboard changes without polling.

Stats endpoints (all that take `workType`):

- `?project=<uuid>|none`. Applied per device **before merging** (like
  `aiOnly`), so it combines with every other filter. Unknown id → `404`
  (like `deviceId`), so a stale id cached by the dashboard shows as an
  error, not as empty data. `none` = work time resolved to no project.
- Without `?project=` the project columns and the default history aren't
  loaded, so existing views cost nothing extra.
- Target-balance and rhythm fetches ignore the filter (as for AI).

Widget (`GET /api/widget/today`):

- `?projects=true` adds, from the same single load:

```json
{
  "projects": [
    { "id": "…", "name": "P1", "color": "#2bb3a3", "isDefault": true, "seconds": 12000 },
    { "id": "…", "name": "P2", "color": "#e0a030", "isDefault": false, "seconds": 6300 }
  ],
  "noProjectSeconds": 2400
}
```

  Active projects in sort order, including those at 0. Combines with
  `modes=true` and `aiOverlay=true`. The read-only token now also reveals
  project names; noted in `API_CONTRACT.md`.

### Core (`packages/core`)

- `projectChoiceChangesFromEvents(events)`: compresses a device's events into
  change points of the stamped choice (`default` / `none` / a project id),
  like `workTypeChangesFromEvents`.
- `attributeProjects(classifiedSlices, choiceChanges, defaultHistory)`: cuts
  the device's already classified slices at choice changes **and** at
  default-history changes, then tags each piece: leisure → `null`; explicit
  choice → that; `default` → the default in effect at the piece's start.
  Pure, no I/O.
- The filter keeps matching pieces per device, before
  `mergeSessions` / `mergeClassifiedSessions`.
- For the widget breakdown each project's pieces are unioned across devices
  on their own.
- The leisure rule lives only in step 1 of `attributeProjects`; a later
  "leisure project" would change only the tracker's stamping and this one
  rule.

### Server

- `ProjectsRepository` (Postgres + in-memory): CRUD, default history.
- `insertEvents(…, projectChoice)`. Unknown ids are turned into `none` by
  the route before the insert (one primary-key lookup, only when a project
  is stamped), so both repositories behave the same.
- The default history is loaded by the route, only for a `?project=` filter
  or `?projects=true`; it's a handful of rows.
- The stamped-event loaders also return the project choice; its change
  points are only computed when a project filter or breakdown is requested.
- `getPerDeviceSessions` applies the attribution per device, orphaned
  events included.

### Mac tracker

- **Cache** `projects.json` (list + default), next to `ai-config.json`,
  **never inside `config.json`** (a decode error there drops the API key).
  Fetched at launch, periodically (AI-config cadence) and when the menu
  opens with a cache older than a minute; the default also arrives with
  every `POST /api/events` answer.
- `config.json` gains an optional `projectChoice` (`default` / `none` /
  project id), decoded with `try?`. A project choice always also sets
  `workTypeSetting = work`; "As defined on server" stores `default`.
- A pinned project that disappears from the fetched list (archived or
  deleted): the tracker switches to "follow the default" and shows a one-line
  notice in the menu.
- Queue entries gain the choice; the persisted queue gains a parallel
  array (missing = all `default`, which is right for old entries). `flush()`
  sends the longest prefix sharing work type **and** choice.
- Menu-bar label: the resolved project's short name (truncated to ~8
  characters).
- **Local control for the Stream Deck:**
  - **State file** `~/Library/Application Support/WorkTracker/project-state.json`
    (next to `config.json`), written atomically on every change of choice,
    list or default and removed on quit:
    `{ "version": 1, "pid": …, "choice": "default"|"none"|<id>,
    "resolvedProjectId": …, "workType": "work"|"leisure"|"server",
    "projects": [ { id, name, color, isDefault } ], "updatedAt": … }`. It
    holds no key and no activity data. The plugin treats a missing file or
    a dead `pid` as "tracker not running".
  - **URL scheme** `worktracker://project?choice=default|none|<uuid>` (and
    `…?choice=leisure` for the optional leisure entry), registered in the
    app's `Info.plist`. The tracker applies it exactly like a menu click, so
    the same rules hold (offline, never retroactive). Unknown ids are
    ignored. A URL scheme is the smallest channel that's local only, needs
    no open port and no extra permission; any local app could also trigger
    it, which at worst changes the project stamp — acceptable for this
    setting, and the menu shows it.
- Warning line when `acceptsProject` is missing in the server's answer.

### Windows tracker

Unchanged. It sends no choice, so its work time follows the default. A menu
can come later if needed.

### Stream Deck plugin

- **View key** ("Today", `com.worktracker.today.show`): new per-key setting
  `includeProjects` (default `false`). When on, the plugin requests
  `?projects=true` and inserts the project entries into the cycle. The cycle
  position is stored as the entry's id (`work`, `leisure`, `total`, `none` or
  a project id), so reordering or archiving doesn't jump the key to another
  project; a vanished id falls back to `work`.
- **Switch key** (new action `com.worktracker.today.project`):
  - Watches the tracker's state file (`fs.watch`, plus a re-read every few
    seconds as a fallback); missing, unreadable or an unknown `version` →
    "Tracker not running".
  - Short press: advances a **pending** entry and restarts a 2 s timer; on
    expiry, opens `worktracker://project?choice=…` and waits for the state
    file to confirm. No confirmation within ~5 s → error state.
  - Hold (`LONG_PRESS_MS`, as today): opens `…?choice=default` at once.
  - Per-key setting `includeLeisure` (default `false`).
  - Time today from the same widget request (`?projects=true`), shared with
    the view keys so several keys don't multiply requests.
- Rendering in `render.ts`, new functions for the switch tile; the view
  key's project entry is `renderRing` with the project's color and name
  (variant 1).

## Compatibility

| Component | Without an update |
|---|---|
| Existing events | follow the default; no history yet → no project; numbers unchanged |
| Dashboard | unchanged unless `?project=` is set |
| Old Mac tracker / Windows tracker | follow the default |
| New Mac tracker, old server | `acceptsProject` missing → menu warning; tracking itself unaffected |
| Old Stream Deck plugin | never sends `?projects=true`; same answers as today |
| Today key after the plugin update | `includeProjects` defaults to off: unchanged |

Order: migration → server → dashboard → Mac tracker → Stream Deck plugin.

## Phases

Each bumps the minor version.

1. **Server and core:** migration, projects and default history, CRUD,
   `project` on `POST /api/events`, `GET /api/tracker/projects`,
   `?project=` on stats, `?projects=true` on the widget. After the deploy:
   golden-numbers check, everything identical.
2. **Dashboard:** project editor with default, project filter, target line
   hidden under a filter.
3. **Mac tracker:** menu, cache, stamping, menu-bar label, state file, URL
   scheme.
4. **Stream Deck plugin:** projects in the view key, switch key.
5. **Later, optional:** per-project breakdown card, session-log column,
   Windows tracker menu, leisure projects.

## Known limits

- No retroactive correction of a wrong project.
- Parallel devices on different projects count for both.
- A project created while the Mac is offline reaches its menu once online.
- The switch key reaches only the tracker on its own Mac.

## Docs to update with the implementation

`API_CONTRACT.md`, `DATA_MODEL.md`, `SESSION_LOGIC_SPEC.md`,
`IMPLEMENTATION_NOTES.md`, `CLAUDE.md`, `mac-tracker/README.md`,
`streamdeck-plugin/README.md`.

## Decided after the prototype

- The view key draws a project entry as **variant 1**: the ring measures the
  project's time against the shared daily target (the plugin's "target
  hours", default 8 h), with the hour marks of "Today", in the project's
  color; the name, in the same color, replaces the percentage line. No
  percentage and no overtime lap for projects. A per-project target is not
  planned.
- The switch key looks as in section B of the prototype.
