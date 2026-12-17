import type { Pool } from "pg";
import { NO_PROJECT, type DefaultProjectChange, type ProjectChoice, type StampedEvent, type TrackingMode, type TrackingModeChange, type WorkType } from "@worktracker/core";
import {
  parseStoredAiTrackingConfig,
  type AiTrackingConfig,
} from "../aiTrackingConfig.js";
import type {
  ActivityEventsRepository,
  Device,
  DeviceSettingsUpdate,
  DeviceWithModeHistory,
  DevicesRepository,
  GlobalSettings,
  NewDevice,
  NewProject,
  Platform,
  Project,
  ProjectUpdate,
  ProjectsRepository,
  SettingsRepository,
} from "./types.js";
import { DEFAULT_GLOBAL_SETTINGS } from "./types.js";

interface DeviceRow {
  id: string;
  name: string;
  platform: Platform;
  api_key_hash: string;
  idle_threshold_minutes: number;
  poll_interval_seconds: number;
  tracking_mode: TrackingMode;
  created_at: Date;
  last_seen_at: Date | null;
  revoked_at: Date | null;
}

function toDevice(row: DeviceRow): Device {
  return {
    id: row.id,
    name: row.name,
    platform: row.platform,
    apiKeyHash: row.api_key_hash,
    idleThresholdMinutes: row.idle_threshold_minutes,
    pollIntervalSeconds: row.poll_interval_seconds,
    trackingMode: row.tracking_mode,
    createdAt: row.created_at.getTime(),
    lastSeenAt: row.last_seen_at?.getTime() ?? null,
    revokedAt: row.revoked_at?.getTime() ?? null,
  };
}

export class PostgresDevicesRepository implements DevicesRepository {
  constructor(private readonly pool: Pool) {}

  async create(device: NewDevice): Promise<Device> {
    // One statement, so the device and its initial history row are atomic.
    const result = await this.pool.query<DeviceRow>(
      `WITH created AS (
         INSERT INTO devices (name, platform, api_key_hash)
         VALUES ($1, $2, $3)
         RETURNING *
       ), initial_mode AS (
         INSERT INTO device_tracking_mode_history (device_id, tracking_mode, effective_from)
         SELECT id, tracking_mode, created_at FROM created
       )
       SELECT * FROM created`,
      [device.name, device.platform, device.apiKeyHash],
    );
    return toDevice(result.rows[0]!);
  }

  async list(): Promise<Device[]> {
    const result = await this.pool.query<DeviceRow>(`SELECT * FROM devices ORDER BY created_at ASC`);
    return result.rows.map(toDevice);
  }

  async listWithTrackingModeHistory(rangeStartMs: number, endExclusiveMs: number): Promise<DeviceWithModeHistory[]> {
    // The history is aggregated per device inside the device-list query
    // (no extra round trip), selecting only the two columns classification
    // needs. The lower bound is the change in effect at the device's own
    // buffered range start, which depends on its idle threshold.
    const result = await this.pool.query<DeviceRow & { mode_history: { effectiveFrom: number; mode: TrackingMode }[] }>(
      `SELECT d.*,
         COALESCE((
           SELECT json_agg(
                    json_build_object(
                      'effectiveFrom', round(extract(epoch FROM h.effective_from) * 1000)::bigint,
                      'mode', h.tracking_mode
                    ) ORDER BY h.effective_from, h.id)
           FROM device_tracking_mode_history h
           WHERE h.device_id = d.id
             -- The device's very first row is always included, even after
             -- the range: activity predating all history is classified with
             -- the oldest known mode, not the current one.
             AND (h.effective_from < $2 OR h.id = (
               SELECT f.id FROM device_tracking_mode_history f
               WHERE f.device_id = d.id
               ORDER BY f.effective_from, f.id
               LIMIT 1
             ))
             AND h.effective_from >= COALESCE((
               SELECT max(g.effective_from) FROM device_tracking_mode_history g
               WHERE g.device_id = d.id
                 AND g.effective_from <= $1::timestamptz - make_interval(mins => d.idle_threshold_minutes)
             ), '-infinity'::timestamptz)
         ), '[]'::json) AS mode_history
       FROM devices d
       ORDER BY d.created_at ASC`,
      [new Date(rangeStartMs), new Date(endExclusiveMs)],
    );
    return result.rows.map((row) => ({
      ...toDevice(row),
      modeHistory: row.mode_history.map((c) => ({ effectiveFrom: Number(c.effectiveFrom), mode: c.mode })),
    }));
  }

  async getById(id: string): Promise<Device | null> {
    const result = await this.pool.query<DeviceRow>(`SELECT * FROM devices WHERE id = $1`, [id]);
    return result.rows[0] ? toDevice(result.rows[0]) : null;
  }

  async getByApiKeyHash(apiKeyHash: string): Promise<Device | null> {
    const result = await this.pool.query<DeviceRow>(`SELECT * FROM devices WHERE api_key_hash = $1`, [apiKeyHash]);
    return result.rows[0] ? toDevice(result.rows[0]) : null;
  }

  async updateSettings(id: string, update: DeviceSettingsUpdate): Promise<Device | null> {
    const result = await this.pool.query<DeviceRow>(
      `UPDATE devices
       SET idle_threshold_minutes = COALESCE($2, idle_threshold_minutes),
           poll_interval_seconds = COALESCE($3, poll_interval_seconds)
       WHERE id = $1
       RETURNING *`,
      [id, update.idleThresholdMinutes ?? null, update.pollIntervalSeconds ?? null],
    );
    return result.rows[0] ? toDevice(result.rows[0]) : null;
  }

  async setTrackingMode(id: string, mode: TrackingMode, atMs: number): Promise<Device | null> {
    // A single statement is atomic without an explicit transaction (and
    // costs one round trip instead of four). `FOR UPDATE` serializes
    // concurrent switches of the same device; the history row is only
    // written when the value actually changes. Data-modifying CTEs aren't
    // visible to the outer SELECT, which therefore reads the pre-update
    // row — `tracking_mode` is patched to the new value below.
    const result = await this.pool.query<DeviceRow>(
      `WITH current AS (
         SELECT id, tracking_mode FROM devices WHERE id = $1 FOR UPDATE
       ), changed AS (
         UPDATE devices d SET tracking_mode = $2
         FROM current
         WHERE d.id = current.id AND current.tracking_mode <> $2
         RETURNING d.id
       ), history AS (
         INSERT INTO device_tracking_mode_history (device_id, tracking_mode, effective_from)
         SELECT id, $2, $3 FROM changed
       )
       SELECT d.* FROM devices d JOIN current ON current.id = d.id`,
      [id, mode, new Date(atMs)],
    );
    return result.rows[0] ? { ...toDevice(result.rows[0]), trackingMode: mode } : null;
  }

  async getCurrentTrackingModeChange(id: string): Promise<TrackingModeChange | null> {
    const result = await this.pool.query<{ effective_from: Date; tracking_mode: TrackingMode }>(
      `SELECT effective_from, tracking_mode FROM device_tracking_mode_history
       WHERE device_id = $1
       ORDER BY effective_from DESC, id DESC
       LIMIT 1`,
      [id],
    );
    const row = result.rows[0];
    return row ? { effectiveFrom: row.effective_from.getTime(), mode: row.tracking_mode } : null;
  }

  async touchLastSeen(id: string, atMs: number): Promise<void> {
    await this.pool.query(`UPDATE devices SET last_seen_at = $2 WHERE id = $1`, [id, new Date(atMs)]);
  }

  async revoke(id: string, atMs: number): Promise<boolean> {
    const result = await this.pool.query(`UPDATE devices SET revoked_at = $2 WHERE id = $1 AND revoked_at IS NULL`, [
      id,
      new Date(atMs),
    ]);
    return (result.rowCount ?? 0) > 0;
  }

  async restore(id: string): Promise<boolean> {
    const result = await this.pool.query(`UPDATE devices SET revoked_at = NULL WHERE id = $1 AND revoked_at IS NOT NULL`, [
      id,
    ]);
    return (result.rowCount ?? 0) > 0;
  }

  async delete(id: string): Promise<boolean> {
    const result = await this.pool.query(`DELETE FROM devices WHERE id = $1`, [id]);
    return (result.rowCount ?? 0) > 0;
  }
}

// Keeps each INSERT well under Postgres's ~65535-bind-parameter limit
// (2 params/row plus the shared device id and work type) regardless of how
// large a batch the caller passes in.
const INSERT_CHUNK_SIZE = 1000;

interface StampedEventRow {
  timestamp_utc: Date;
  work_type: WorkType | null;
  ai_tool: string | null;
  project_mode: "none" | "project" | null;
  project_id: string | null;
}

const STAMPED_COLUMNS = "timestamp_utc, work_type, ai_tool, project_mode, project_id";

function toStampedEvent(row: StampedEventRow): StampedEvent {
  // 'project' without an id: the project was deleted, which means no project.
  const projectChoice: ProjectChoice =
    row.project_mode === null ? null : row.project_mode === "none" ? NO_PROJECT : (row.project_id ?? NO_PROJECT);
  return { timestamp: row.timestamp_utc.getTime(), workType: row.work_type, aiTool: row.ai_tool, projectChoice };
}

/** The two columns a project choice is stored in. */
function projectColumns(choice: ProjectChoice): [mode: "none" | "project" | null, id: string | null] {
  if (choice === null) return [null, null];
  if (choice === NO_PROJECT) return ["none", null];
  return ["project", choice];
}

export class PostgresActivityEventsRepository implements ActivityEventsRepository {
  constructor(private readonly pool: Pool) {}

  async insertEvents(
    deviceId: string,
    timestampsMs: readonly number[],
    workType: WorkType | null = null,
    aiTools: readonly (string | null)[] = [],
    projectChoice: ProjectChoice = null,
  ): Promise<void> {
    const [projectMode, projectId] = projectColumns(projectChoice);
    for (let offset = 0; offset < timestampsMs.length; offset += INSERT_CHUNK_SIZE) {
      const chunk = timestampsMs.slice(offset, offset + INSERT_CHUNK_SIZE);

      const values: string[] = [];
      const params: unknown[] = [deviceId, workType, projectMode, projectId];
      chunk.forEach((ts, i) => {
        values.push(`($1, $${params.length + 1}, $2, $${params.length + 2}, $3, $4)`);
        params.push(new Date(ts), aiTools[offset + i] ?? null);
      });

      await this.pool.query(
        `INSERT INTO activity_events (device_id, timestamp_utc, work_type, ai_tool, project_mode, project_id)
         VALUES ${values.join(", ")}
         ON CONFLICT (device_id, timestamp_utc) DO NOTHING`,
        params,
      );
    }
  }

  async detachProject(_projectId: string): Promise<void> {
    // Nothing to do: the foreign key's ON DELETE SET NULL detaches the events
    // when the project row is deleted, and a 'project' row without an id
    // reads as no project (toStampedEvent).
  }

  async getEventsInRangeForDevice(deviceId: string, startMs: number, endExclusiveMs: number): Promise<number[]> {
    const result = await this.pool.query<{ timestamp_utc: Date }>(
      `SELECT timestamp_utc FROM activity_events
       WHERE device_id = $1 AND timestamp_utc >= $2 AND timestamp_utc < $3
       ORDER BY timestamp_utc ASC`,
      [deviceId, new Date(startMs), new Date(endExclusiveMs)],
    );
    return result.rows.map((r) => r.timestamp_utc.getTime());
  }

  async getStampedEventsInRangeForDevice(deviceId: string, startMs: number, endExclusiveMs: number): Promise<StampedEvent[]> {
    const result = await this.pool.query<StampedEventRow>(
      `SELECT ${STAMPED_COLUMNS} FROM activity_events
       WHERE device_id = $1 AND timestamp_utc >= $2 AND timestamp_utc < $3
       ORDER BY timestamp_utc ASC`,
      [deviceId, new Date(startMs), new Date(endExclusiveMs)],
    );
    return result.rows.map(toStampedEvent);
  }

  async getLatestEvent(deviceId?: string): Promise<{ timestamp: number; aiTool: string | null } | null> {
    const result = await this.pool.query<{ timestamp_utc: Date; ai_tool: string | null }>(
      deviceId
        ? `SELECT timestamp_utc, ai_tool FROM activity_events WHERE device_id = $1 ORDER BY timestamp_utc DESC LIMIT 1`
        : `SELECT timestamp_utc, ai_tool FROM activity_events ORDER BY timestamp_utc DESC LIMIT 1`,
      deviceId ? [deviceId] : [],
    );
    const row = result.rows[0];
    return row ? { timestamp: row.timestamp_utc.getTime(), aiTool: row.ai_tool } : null;
  }

  async getFirstEventTimestamp(deviceId?: string): Promise<number | null> {
    const result = await this.pool.query<{ timestamp_utc: Date | null }>(
      deviceId
        ? `SELECT MIN(timestamp_utc) AS timestamp_utc FROM activity_events WHERE device_id = $1`
        : `SELECT MIN(timestamp_utc) AS timestamp_utc FROM activity_events`,
      deviceId ? [deviceId] : [],
    );
    const value = result.rows[0]?.timestamp_utc;
    return value ? value.getTime() : null;
  }

  async orphanEventsForDevice(deviceId: string): Promise<void> {
    await this.pool.query(`UPDATE activity_events SET device_id = NULL WHERE device_id = $1`, [deviceId]);
  }

  async getOrphanedEventsInRange(startMs: number, endExclusiveMs: number): Promise<number[]> {
    const result = await this.pool.query<{ timestamp_utc: Date }>(
      `SELECT timestamp_utc FROM activity_events
       WHERE device_id IS NULL AND timestamp_utc >= $1 AND timestamp_utc < $2
       ORDER BY timestamp_utc ASC`,
      [new Date(startMs), new Date(endExclusiveMs)],
    );
    return result.rows.map((r) => r.timestamp_utc.getTime());
  }

  async getStampedOrphanedEventsInRange(startMs: number, endExclusiveMs: number): Promise<StampedEvent[]> {
    const result = await this.pool.query<StampedEventRow>(
      `SELECT ${STAMPED_COLUMNS} FROM activity_events
       WHERE device_id IS NULL AND timestamp_utc >= $1 AND timestamp_utc < $2
       ORDER BY timestamp_utc ASC`,
      [new Date(startMs), new Date(endExclusiveMs)],
    );
    return result.rows.map(toStampedEvent);
  }
}

interface ProjectRow {
  id: string;
  name: string;
  color: string;
  sort_order: number;
  created_at: Date;
  archived_at: Date | null;
}

function toProject(row: ProjectRow): Project {
  return {
    id: row.id,
    name: row.name,
    color: row.color,
    sortOrder: row.sort_order,
    createdAt: row.created_at.getTime(),
    archivedAt: row.archived_at?.getTime() ?? null,
  };
}

export class PostgresProjectsRepository implements ProjectsRepository {
  constructor(private readonly pool: Pool) {}

  async list(includeArchived: boolean): Promise<Project[]> {
    const result = await this.pool.query<ProjectRow>(
      `SELECT * FROM projects ${includeArchived ? "" : "WHERE archived_at IS NULL"} ORDER BY sort_order, created_at, id`,
    );
    return result.rows.map(toProject);
  }

  async getById(id: string): Promise<Project | null> {
    const result = await this.pool.query<ProjectRow>(`SELECT * FROM projects WHERE id = $1`, [id]);
    return result.rows[0] ? toProject(result.rows[0]) : null;
  }

  async create(project: NewProject): Promise<Project> {
    const result = await this.pool.query<ProjectRow>(
      `INSERT INTO projects (name, color, sort_order)
       VALUES ($1, $2, (SELECT COALESCE(MAX(sort_order) + 1, 0) FROM projects))
       RETURNING *`,
      [project.name, project.color],
    );
    return toProject(result.rows[0]!);
  }

  async update(id: string, update: ProjectUpdate): Promise<Project | null> {
    const sets: string[] = [];
    const params: unknown[] = [id];
    const set = (column: string, value: unknown) => {
      params.push(value);
      sets.push(`${column} = $${params.length}`);
    };
    if (update.name !== undefined) set("name", update.name);
    if (update.color !== undefined) set("color", update.color);
    if (update.sortOrder !== undefined) set("sort_order", update.sortOrder);
    if (update.archivedAt !== undefined) set("archived_at", update.archivedAt === null ? null : new Date(update.archivedAt));
    if (sets.length === 0) return this.getById(id);
    const result = await this.pool.query<ProjectRow>(
      `UPDATE projects SET ${sets.join(", ")} WHERE id = $1 RETURNING *`,
      params,
    );
    return result.rows[0] ? toProject(result.rows[0]) : null;
  }

  async delete(id: string): Promise<boolean> {
    const result = await this.pool.query(`DELETE FROM projects WHERE id = $1`, [id]);
    return (result.rowCount ?? 0) > 0;
  }

  async getDefaultHistory(): Promise<DefaultProjectChange[]> {
    const result = await this.pool.query<{ effective_from: Date; project_id: string | null }>(
      `SELECT effective_from, project_id FROM default_project_history ORDER BY effective_from, id`,
    );
    return result.rows.map((r) => ({ effectiveFrom: r.effective_from.getTime(), projectId: r.project_id }));
  }

  async getDefaultProjectId(): Promise<string | null> {
    const result = await this.pool.query<{ project_id: string | null }>(
      `SELECT project_id FROM default_project_history ORDER BY effective_from DESC, id DESC LIMIT 1`,
    );
    return result.rows[0]?.project_id ?? null;
  }

  async setDefaultProject(projectId: string | null, atMs: number): Promise<void> {
    // One statement, appending only on an actual change (like setTrackingMode).
    await this.pool.query(
      `INSERT INTO default_project_history (project_id, effective_from)
       SELECT $1::uuid, $2
       WHERE (SELECT project_id FROM default_project_history ORDER BY effective_from DESC, id DESC LIMIT 1)
             IS DISTINCT FROM $1::uuid`,
      [projectId, new Date(atMs)],
    );
  }
}

const AI_TRACKING_SETTINGS_KEY = "AiTrackingConfig";

export class PostgresSettingsRepository implements SettingsRepository {
  constructor(private readonly pool: Pool) {}

  async getAiTracking(): Promise<AiTrackingConfig> {
    const result = await this.pool.query<{ value: string }>(`SELECT value FROM settings WHERE key = $1`, [
      AI_TRACKING_SETTINGS_KEY,
    ]);
    return parseStoredAiTrackingConfig(result.rows[0]?.value);
  }

  async saveAiTracking(config: AiTrackingConfig): Promise<AiTrackingConfig> {
    await this.pool.query(
      `INSERT INTO settings (key, value) VALUES ($1, $2) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`,
      [AI_TRACKING_SETTINGS_KEY, JSON.stringify(config)],
    );
    return config;
  }

  async get(): Promise<GlobalSettings> {
    const result = await this.pool.query<{ key: string; value: string }>(`SELECT key, value FROM settings`);
    const stored = Object.fromEntries(result.rows.map((r) => [r.key, r.value]));
    const staleThreshold = Number(stored["DeviceStaleThresholdHours"]);
    const weeklyTargetHours = Number(stored["WeeklyTargetHours"]);
    const balanceWindowWeeks = Number(stored["BalanceWindowWeeks"]);
    return {
      coreHoursStart: stored["CoreHoursStart"] ?? DEFAULT_GLOBAL_SETTINGS.coreHoursStart,
      coreHoursEnd: stored["CoreHoursEnd"] ?? DEFAULT_GLOBAL_SETTINGS.coreHoursEnd,
      deviceStaleThresholdHours: Number.isFinite(staleThreshold) && staleThreshold > 0
        ? staleThreshold
        : DEFAULT_GLOBAL_SETTINGS.deviceStaleThresholdHours,
      weeklyTargetHours: Number.isFinite(weeklyTargetHours) && weeklyTargetHours > 0
        ? weeklyTargetHours
        : DEFAULT_GLOBAL_SETTINGS.weeklyTargetHours,
      balanceWindowWeeks: Number.isInteger(balanceWindowWeeks) && balanceWindowWeeks > 0
        ? balanceWindowWeeks
        : DEFAULT_GLOBAL_SETTINGS.balanceWindowWeeks,
      // Stored as "" when cleared, so the upsert below stays one statement.
      balanceStartDate: stored["BalanceStartDate"] || null,
    };
  }

  async save(settings: GlobalSettings): Promise<GlobalSettings> {
    await this.pool.query(
      `INSERT INTO settings (key, value) VALUES
         ('CoreHoursStart', $1), ('CoreHoursEnd', $2), ('DeviceStaleThresholdHours', $3),
         ('WeeklyTargetHours', $4), ('BalanceWindowWeeks', $5), ('BalanceStartDate', $6)
       ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`,
      [
        settings.coreHoursStart,
        settings.coreHoursEnd,
        String(settings.deviceStaleThresholdHours),
        String(settings.weeklyTargetHours),
        String(settings.balanceWindowWeeks),
        settings.balanceStartDate ?? "",
      ],
    );
    return settings;
  }
}
