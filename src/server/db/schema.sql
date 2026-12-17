-- WorkTracker schema (Postgres, via Vercel Marketplace / Neon).
--
-- Deviation from the original handoff package's DATA_MODEL.md: idleThreshold
-- and pollInterval moved from the global `settings` table to per-device
-- columns on `devices`, so each tracker installation can be tuned
-- independently. See docs/IMPLEMENTATION_NOTES.md.
--
-- This file is only applied in full to a fresh database (`npm run
-- db:apply-schema`, a plain `CREATE TABLE` with no `IF NOT EXISTS`). An
-- already-provisioned database needs the corresponding ALTER statement
-- instead — see `scripts/migrations/` for one-off scripts that were actually
-- run against the real (Neon) database, in the order they were added.

CREATE TABLE devices (
  id                      uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name                    text NOT NULL,
  platform                text NOT NULL CHECK (platform IN ('windows', 'mac')),
  api_key_hash            text NOT NULL,
  idle_threshold_minutes  integer NOT NULL DEFAULT 30 CHECK (idle_threshold_minutes > 0),
  poll_interval_seconds   integer NOT NULL DEFAULT 30 CHECK (poll_interval_seconds > 0),
  -- Work/leisure classification override for this device's logged time.
  -- 'auto' derives it from the calendar (weekday = work, weekend = leisure);
  -- 'alwaysWork'/'alwaysLeisure' pin it regardless of day, e.g. a company PC
  -- that should count as work even on a weekend. See classifyDay() in
  -- packages/core/src/time.ts.
  tracking_mode           text NOT NULL DEFAULT 'auto' CHECK (tracking_mode IN ('auto', 'alwaysWork', 'alwaysLeisure')),
  created_at              timestamptz NOT NULL DEFAULT now(),
  last_seen_at            timestamptz,
  revoked_at              timestamptz
);

CREATE UNIQUE INDEX devices_api_key_hash_idx ON devices (api_key_hash);

-- Every tracking_mode a device has had, and from when. Work/leisure
-- classification uses the mode in effect when the activity happened (see
-- classifySlices() in packages/core/src/classification.ts), so changing a
-- device's mode never reclassifies its past. devices.tracking_mode stays the
-- current value; both are written together (setTrackingMode in
-- postgresRepositories.ts). A device's first row is effective from its
-- created_at.
CREATE TABLE device_tracking_mode_history (
  id             bigserial PRIMARY KEY,
  device_id      uuid NOT NULL REFERENCES devices (id) ON DELETE CASCADE,
  tracking_mode  text NOT NULL CHECK (tracking_mode IN ('auto', 'alwaysWork', 'alwaysLeisure')),
  effective_from timestamptz NOT NULL,
  created_at     timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX device_tracking_mode_history_device_idx ON device_tracking_mode_history (device_id, effective_from);

-- Projects (docs/PLAN_PROJECT_TRACKING.md): a sub-level of work time,
-- maintained in the dashboard. Archived instead of deleted, so their time
-- stays theirs; a hard delete (only of an archived project) turns its events
-- into "no project".
CREATE TABLE projects (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name        text NOT NULL CHECK (char_length(name) BETWEEN 1 AND 40),
  color       text NOT NULL CHECK (color ~ '^#[0-9a-f]{6}$'),
  sort_order  integer NOT NULL DEFAULT 0,
  archived_at timestamptz,
  created_at  timestamptz NOT NULL DEFAULT now()
);

CREATE UNIQUE INDEX projects_active_name_idx ON projects (lower(name)) WHERE archived_at IS NULL;

-- Every change of the default project, from the server's receive time on.
-- project_id NULL = no default from then on; no row at all = never a default,
-- so all time before the first row is "no project". The current default is
-- the latest row. Work time without an explicit project choice belongs to the
-- default in effect when it happened (see attributeProjects() in
-- packages/core/src/projectAttribution.ts).
CREATE TABLE default_project_history (
  id             bigserial PRIMARY KEY,
  project_id     uuid REFERENCES projects (id) ON DELETE SET NULL,
  effective_from timestamptz NOT NULL,
  created_at     timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX default_project_history_effective_idx ON default_project_history (effective_from);

CREATE TABLE activity_events (
  id            bigserial PRIMARY KEY,
  -- Nullable: permanently deleting a device (as opposed to soft-revoking it)
  -- sets its events' device_id to NULL rather than deleting them, so
  -- historical activity survives the device row itself. These "orphaned"
  -- events still count toward the aggregated totals/timeline (see
  -- getOrphanedEventsInRange in sessionsService.ts), just without a device
  -- name/color to attribute them to.
  device_id     uuid REFERENCES devices (id) ON DELETE SET NULL,
  timestamp_utc timestamptz NOT NULL,
  -- The work type chosen in the tracker when this event was captured:
  -- 'work'/'leisure', or NULL for "as defined on the server" (the device's
  -- tracking_mode history decides). Stamped per event because events can sit
  -- in a tracker's offline queue for days before they're sent. See
  -- classifySlices() in packages/core/src/classification.ts.
  work_type     text CHECK (work_type IN ('work', 'leisure')),
  -- The AI tool the user was working in when this event was captured (a label
  -- from the tracker's AI tool list, e.g. 'Claude Code', 'ChatGPT'), or NULL
  -- for none / a tracker that doesn't report it. A free label, not an enum:
  -- the list of tools is maintained in the dashboard. See aiIntervalsByTool()
  -- in packages/core/src/aiAttribution.ts.
  ai_tool       text CHECK (char_length(ai_tool) BETWEEN 1 AND 40),
  -- The project chosen in the tracker when this event was captured:
  -- project_mode NULL = follow the default project (every event before the
  -- rollout), 'none' = explicitly no project, 'project' = project_id. A
  -- hard-deleted project leaves 'project' with project_id NULL, which reads
  -- as no project. Per event for the same offline-queue reason as work_type.
  project_mode  text CHECK (project_mode IN ('none', 'project')),
  project_id    uuid REFERENCES projects (id) ON DELETE SET NULL,
  created_at    timestamptz NOT NULL DEFAULT now()
);

ALTER TABLE activity_events ADD CONSTRAINT activity_events_project_chk
  CHECK (project_id IS NULL OR project_mode = 'project');

CREATE INDEX activity_events_device_timestamp_idx ON activity_events (device_id, timestamp_utc);
CREATE INDEX activity_events_timestamp_idx ON activity_events (timestamp_utc);

-- Makes tracker retries idempotent: a batch re-sent after a timeout or a
-- partially applied insert can't create duplicate rows (inserts use
-- ON CONFLICT DO NOTHING). Orphaned rows (device_id NULL) are never
-- considered equal by Postgres, which is fine — nothing re-sends for them.
CREATE UNIQUE INDEX activity_events_device_timestamp_uniq ON activity_events (device_id, timestamp_utc);

-- Global settings: only dashboard-display preferences remain global.
-- idleThresholdMinutes / pollIntervalSeconds live on `devices` (see above).
-- startWithWindows was dropped entirely (ambiguous in a multi-device model;
-- autostart is now a purely local, per-OS tracker concern).
CREATE TABLE settings (
  key   text PRIMARY KEY,
  value text NOT NULL
);
