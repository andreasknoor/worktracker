import type { DefaultProjectChange, ProjectChoice, StampedEvent, TrackingMode, TrackingModeChange, WorkType } from "@worktracker/core";
import type { AiTrackingConfig } from "../aiTrackingConfig.js";

export type Platform = "windows" | "mac";

export interface Device {
  id: string;
  name: string;
  platform: Platform;
  apiKeyHash: string;
  idleThresholdMinutes: number;
  pollIntervalSeconds: number;
  trackingMode: TrackingMode;
  createdAt: number; // epoch ms
  lastSeenAt: number | null;
  revokedAt: number | null;
}

export interface NewDevice {
  name: string;
  platform: Platform;
  apiKeyHash: string;
}

export interface DeviceSettingsUpdate {
  idleThresholdMinutes?: number;
  pollIntervalSeconds?: number;
}

/** A device plus the slice of its tracking-mode history relevant to one query range. */
export interface DeviceWithModeHistory extends Device {
  /** Sorted ascending by `effectiveFrom` (ties in insertion order). */
  modeHistory: TrackingModeChange[];
}

export interface DevicesRepository {
  /** Creates the device and its initial tracking-mode history row (`auto`, effective from `createdAt`). */
  create(device: NewDevice): Promise<Device>;
  list(): Promise<Device[]>;
  /**
   * Same devices as `list()`, each with the part of its tracking-mode
   * history needed to classify activity in `[rangeStartMs, endExclusiveMs)`:
   * every change before `endExclusiveMs`, starting at the one in effect at
   * the device's own buffered range start (`rangeStartMs` minus its idle
   * threshold — see `bufferedRangeStart`). The device's first-ever row is
   * always included, even if it lies after the range, since activity that
   * predates all history is classified with the oldest known mode. Fetched together with the device
   * list rather than as a separate query, to keep database round trips flat
   * (docs/PLAN_TRACKER_MODE_TOGGLE.md, "Neon load budget").
   */
  listWithTrackingModeHistory(rangeStartMs: number, endExclusiveMs: number): Promise<DeviceWithModeHistory[]>;
  getById(id: string): Promise<Device | null>;
  getByApiKeyHash(apiKeyHash: string): Promise<Device | null>;
  updateSettings(id: string, update: DeviceSettingsUpdate): Promise<Device | null>;
  /**
   * Sets the device's current tracking mode and, only if it actually
   * changed, appends a history row effective from `atMs` — atomically, so
   * `devices.tracking_mode` and the history can't drift apart. Returns
   * null for an unknown device.
   */
  setTrackingMode(id: string, mode: TrackingMode, atMs: number): Promise<Device | null>;
  /** The tracking-mode change currently in effect for the device (its latest history row), or null. */
  getCurrentTrackingModeChange(id: string): Promise<TrackingModeChange | null>;
  touchLastSeen(id: string, atMs: number): Promise<void>;
  revoke(id: string, atMs: number): Promise<boolean>;
  /**
   * Undoes a `revoke` by clearing `revokedAt`. Safe because revoking only
   * ever sets that one column — the API key hash is untouched, so the
   * device's existing key starts working again immediately and the tracker
   * needs no reconfiguration.
   */
  restore(id: string): Promise<boolean>;
  /**
   * Hard-deletes the device row itself (as opposed to `revoke`'s soft
   * revoke), together with its tracking-mode history. Callers must
   * `orphanEventsForDevice` first — this does not touch `activity_events`.
   */
  delete(id: string): Promise<boolean>;
}

export interface ActivityEvent {
  deviceId: string | null;
  timestampMs: number;
}

export interface ActivityEventsRepository {
  /**
   * `workType` is what the tracker stamped on the whole batch: `"work"` /
   * `"leisure"` as chosen in its menu, or `null` for "as defined on the
   * server" (the device's tracking mode decides). Re-inserting an existing
   * `(deviceId, timestamp)` is a no-op and keeps the stored work type.
   *
   * `aiTools` runs parallel to `timestampsMs` (same length): the AI tool the
   * tracker stamped on each event, or `null` for none. Omitted means none
   * for all (trackers that don't report it).
   *
   * `projectChoice` is the project the tracker had selected for the whole
   * batch (see `ProjectChoice`); omitted means "follow the default". The
   * caller makes sure a project id exists.
   */
  insertEvents(
    deviceId: string,
    timestampsMs: readonly number[],
    workType?: WorkType | null,
    aiTools?: readonly (string | null)[],
    projectChoice?: ProjectChoice,
  ): Promise<void>;
  /** Events with `timestampMs` in `[startMs, endExclusiveMs)`, for one device. */
  getEventsInRangeForDevice(deviceId: string, startMs: number, endExclusiveMs: number): Promise<number[]>;
  /**
   * Same range as `getEventsInRangeForDevice`, sorted ascending, together with
   * each event's stamped work type, AI tool and project choice — only
   * loaded when classifying or computing the AI overlay.
   */
  getStampedEventsInRangeForDevice(deviceId: string, startMs: number, endExclusiveMs: number): Promise<StampedEvent[]>;
  /**
   * The most recent event, optionally scoped to one device (orphaned events
   * count when unscoped), with the AI tool stamped on it; null if none exist.
   */
  getLatestEvent(deviceId?: string): Promise<{ timestamp: number; aiTool: string | null } | null>;
  /** The earliest recorded event, optionally scoped to one device, or null if none exist. */
  getFirstEventTimestamp(deviceId?: string): Promise<number | null>;
  /**
   * Detaches all of a device's events from it (`device_id` -> null) instead
   * of deleting them, so a permanently-deleted device's historical activity
   * survives the device row. Call before `DevicesRepository.delete`.
   */
  orphanEventsForDevice(deviceId: string): Promise<void>;
  /** Events with no device (see `orphanEventsForDevice`) in `[startMs, endExclusiveMs)`. */
  getOrphanedEventsInRange(startMs: number, endExclusiveMs: number): Promise<number[]>;
  /** Same as `getOrphanedEventsInRange`, together with each event's stamped work type and AI tool. */
  getStampedOrphanedEventsInRange(startMs: number, endExclusiveMs: number): Promise<StampedEvent[]>;
  /**
   * Turns every event stamped with `projectId` into "no project". Call
   * before `ProjectsRepository.delete`. (Postgres does this through the
   * foreign key's `ON DELETE SET NULL`.)
   */
  detachProject(projectId: string): Promise<void>;
}

export interface Project {
  id: string;
  name: string;
  /** "#rrggbb", lower case. */
  color: string;
  sortOrder: number;
  createdAt: number; // epoch ms
  archivedAt: number | null;
}

export interface NewProject {
  name: string;
  color: string;
}

export interface ProjectUpdate {
  name?: string;
  color?: string;
  sortOrder?: number;
  /** A time archives the project, `null` unarchives it. */
  archivedAt?: number | null;
}

/**
 * The project list and the default-project history
 * (docs/PLAN_PROJECT_TRACKING.md). Name uniqueness among active projects is
 * checked by the caller (and backed by a unique index in Postgres).
 */
export interface ProjectsRepository {
  /** Sorted by `sortOrder`, then creation. */
  list(includeArchived: boolean): Promise<Project[]>;
  getById(id: string): Promise<Project | null>;
  /** Appends the project at the end of the order. */
  create(project: NewProject): Promise<Project>;
  update(id: string, update: ProjectUpdate): Promise<Project | null>;
  /** Hard delete; callers detach the project's events first and only delete archived projects. */
  delete(id: string): Promise<boolean>;
  /** The whole history, sorted ascending by `effectiveFrom` (ties in insertion order). It stays small. */
  getDefaultHistory(): Promise<DefaultProjectChange[]>;
  /** The default project now (the latest history row), or null. */
  getDefaultProjectId(): Promise<string | null>;
  /** Appends a history row effective from `atMs`, but only if the default actually changes. */
  setDefaultProject(projectId: string | null, atMs: number): Promise<void>;
}

export interface GlobalSettings {
  coreHoursStart: string; // "HH:mm"
  coreHoursEnd: string; // "HH:mm"
  /** Hours since a device's `lastSeenAt` before the dashboard's health banner warns about it. */
  deviceStaleThresholdHours: number;
  /** The work-time target for a full calendar week, used by the dashboard's weekly-target/balance card. */
  weeklyTargetHours: number;
  /**
   * How many complete previous weeks the "carried balance" tile sums over.
   * A rolling window, optionally narrowed by `balanceStartDate`; see
   * docs/IMPLEMENTATION_NOTES.md (D6).
   */
  balanceWindowWeeks: number;
  /**
   * Optional "yyyy-MM-dd" date the flex-time balance starts counting from, or
   * `null` for no lower bound. Days before it are excluded from both the hours
   * and the target, so setting it to today resets the balance to zero. It only
   * narrows the `balanceWindowWeeks` rolling window, never extends it; see
   * docs/IMPLEMENTATION_NOTES.md (D6).
   */
  balanceStartDate: string | null;
}

export const DEFAULT_GLOBAL_SETTINGS: GlobalSettings = {
  coreHoursStart: "09:00",
  coreHoursEnd: "18:00",
  deviceStaleThresholdHours: 24,
  weeklyTargetHours: 40,
  balanceWindowWeeks: 8,
  balanceStartDate: null,
};

export interface SettingsRepository {
  get(): Promise<GlobalSettings>;
  save(settings: GlobalSettings): Promise<GlobalSettings>;
  /** Which apps count as AI tools; the defaults until the dashboard saves one. */
  getAiTracking(): Promise<AiTrackingConfig>;
  saveAiTracking(config: AiTrackingConfig): Promise<AiTrackingConfig>;
}
