import { randomUUID } from "node:crypto";
import { NO_PROJECT, type DefaultProjectChange, type ProjectChoice, type StampedEvent, type TrackingMode, type TrackingModeChange, type WorkType } from "@worktracker/core";
import { DEFAULT_AI_TRACKING_CONFIG, type AiTrackingConfig } from "../aiTrackingConfig.js";
import type {
  ActivityEventsRepository,
  Device,
  DeviceSettingsUpdate,
  DeviceWithModeHistory,
  DevicesRepository,
  GlobalSettings,
  NewDevice,
  NewProject,
  Project,
  ProjectUpdate,
  ProjectsRepository,
  SettingsRepository,
} from "./types.js";
import { DEFAULT_GLOBAL_SETTINGS } from "./types.js";

export class InMemoryDevicesRepository implements DevicesRepository {
  private readonly devices = new Map<string, Device>();
  /** Mirrors `device_tracking_mode_history`; array order stands in for the bigserial id (tie-breaker). */
  private readonly modeHistory: { deviceId: string; change: TrackingModeChange }[] = [];

  /** `now` stands in for the database's `now()` default on `created_at`. */
  constructor(private readonly now: () => number = Date.now) {}

  /** Inserts a fully-specified device as-is (fixed id/createdAt, no history row) — for tests and offline tooling. */
  seedDevice(device: Device): void {
    this.devices.set(device.id, { ...device });
  }

  /** Appends a raw history row as-is — for tests and offline tooling. */
  seedTrackingModeChange(deviceId: string, mode: TrackingMode, effectiveFrom: number): void {
    this.modeHistory.push({ deviceId, change: { effectiveFrom, mode } });
  }

  async create(device: NewDevice): Promise<Device> {
    const created: Device = {
      id: randomUUID(),
      name: device.name,
      platform: device.platform,
      apiKeyHash: device.apiKeyHash,
      idleThresholdMinutes: 30,
      pollIntervalSeconds: 30,
      trackingMode: "auto",
      createdAt: this.now(),
      lastSeenAt: null,
      revokedAt: null,
    };
    this.devices.set(created.id, created);
    this.modeHistory.push({ deviceId: created.id, change: { effectiveFrom: created.createdAt, mode: created.trackingMode } });
    return created;
  }

  async list(): Promise<Device[]> {
    return [...this.devices.values()];
  }

  async listWithTrackingModeHistory(rangeStartMs: number, endExclusiveMs: number): Promise<DeviceWithModeHistory[]> {
    return [...this.devices.values()].map((device) => {
      const all = this.historyFor(device.id);
      // The first row is always kept (see the Postgres implementation).
      const sorted = all.filter((c, i) => i === 0 || c.effectiveFrom < endExclusiveMs);
      const bufferedStart = rangeStartMs - device.idleThresholdMinutes * 60_000;
      const governing = sorted.filter((c) => c.effectiveFrom <= bufferedStart).at(-1);
      const lowerBound = governing?.effectiveFrom ?? -Infinity;
      return { ...device, modeHistory: sorted.filter((c) => c.effectiveFrom >= lowerBound) };
    });
  }

  async setTrackingMode(id: string, mode: TrackingMode, atMs: number): Promise<Device | null> {
    const device = this.devices.get(id);
    if (!device) return null;
    if (device.trackingMode === mode) return device;
    const updated: Device = { ...device, trackingMode: mode };
    this.devices.set(id, updated);
    this.modeHistory.push({ deviceId: id, change: { effectiveFrom: atMs, mode } });
    return updated;
  }

  async getCurrentTrackingModeChange(id: string): Promise<TrackingModeChange | null> {
    return this.historyFor(id).at(-1) ?? null;
  }

  /** The device's history sorted like `ORDER BY effective_from, id` (sort is stable). */
  private historyFor(deviceId: string): TrackingModeChange[] {
    return this.modeHistory
      .filter((h) => h.deviceId === deviceId)
      .map((h) => ({ ...h.change }))
      .sort((a, b) => a.effectiveFrom - b.effectiveFrom);
  }

  async getById(id: string): Promise<Device | null> {
    return this.devices.get(id) ?? null;
  }

  async getByApiKeyHash(apiKeyHash: string): Promise<Device | null> {
    for (const device of this.devices.values()) {
      if (device.apiKeyHash === apiKeyHash) return device;
    }
    return null;
  }

  async updateSettings(id: string, update: DeviceSettingsUpdate): Promise<Device | null> {
    const device = this.devices.get(id);
    if (!device) return null;
    const updated: Device = {
      ...device,
      idleThresholdMinutes: update.idleThresholdMinutes ?? device.idleThresholdMinutes,
      pollIntervalSeconds: update.pollIntervalSeconds ?? device.pollIntervalSeconds,
    };
    this.devices.set(id, updated);
    return updated;
  }

  async touchLastSeen(id: string, atMs: number): Promise<void> {
    const device = this.devices.get(id);
    if (!device) return;
    this.devices.set(id, { ...device, lastSeenAt: atMs });
  }

  async revoke(id: string, atMs: number): Promise<boolean> {
    const device = this.devices.get(id);
    if (!device) return false;
    this.devices.set(id, { ...device, revokedAt: atMs });
    return true;
  }

  async restore(id: string): Promise<boolean> {
    const device = this.devices.get(id);
    if (!device || device.revokedAt === null) return false;
    this.devices.set(id, { ...device, revokedAt: null });
    return true;
  }

  async delete(id: string): Promise<boolean> {
    // Mirrors ON DELETE CASCADE on device_tracking_mode_history.
    for (let i = this.modeHistory.length - 1; i >= 0; i -= 1) {
      if (this.modeHistory[i]!.deviceId === id) this.modeHistory.splice(i, 1);
    }
    return this.devices.delete(id);
  }
}

export class InMemoryActivityEventsRepository implements ActivityEventsRepository {
  private readonly events: {
    deviceId: string | null;
    timestampMs: number;
    workType: WorkType | null;
    aiTool: string | null;
    projectChoice: ProjectChoice;
  }[] = [];

  /**
   * Bulk-loads events without the duplicate check `insertEvents` does
   * (which is quadratic) — for offline tooling loading an already-unique
   * database export. `deviceId: null` loads orphaned events.
   */
  seedEvents(
    deviceId: string | null,
    timestampsMs: readonly number[],
    workType: WorkType | null = null,
    aiTool: string | null = null,
    projectChoice: ProjectChoice = null,
  ): void {
    for (const timestampMs of timestampsMs) this.events.push({ deviceId, timestampMs, workType, aiTool, projectChoice });
  }

  async insertEvents(
    deviceId: string,
    timestampsMs: readonly number[],
    workType: WorkType | null = null,
    aiTools: readonly (string | null)[] = [],
    projectChoice: ProjectChoice = null,
  ): Promise<void> {
    for (const [i, timestampMs] of timestampsMs.entries()) {
      // Mirrors the Postgres unique index on (device_id, timestamp_utc).
      if (this.events.some((e) => e.deviceId === deviceId && e.timestampMs === timestampMs)) continue;
      this.events.push({ deviceId, timestampMs, workType, aiTool: aiTools[i] ?? null, projectChoice });
    }
  }

  async detachProject(projectId: string): Promise<void> {
    for (const event of this.events) {
      if (event.projectChoice === projectId) event.projectChoice = NO_PROJECT;
    }
  }

  private stampedInRange(deviceId: string | null, startMs: number, endExclusiveMs: number): StampedEvent[] {
    return this.events
      .filter((e) => e.deviceId === deviceId && e.timestampMs >= startMs && e.timestampMs < endExclusiveMs)
      .map((e) => ({ timestamp: e.timestampMs, workType: e.workType, aiTool: e.aiTool, projectChoice: e.projectChoice }))
      .sort((a, b) => a.timestamp - b.timestamp);
  }

  async getEventsInRangeForDevice(deviceId: string, startMs: number, endExclusiveMs: number): Promise<number[]> {
    return this.stampedInRange(deviceId, startMs, endExclusiveMs).map((e) => e.timestamp);
  }

  async getStampedEventsInRangeForDevice(deviceId: string, startMs: number, endExclusiveMs: number): Promise<StampedEvent[]> {
    return this.stampedInRange(deviceId, startMs, endExclusiveMs);
  }

  async getLatestEvent(deviceId?: string): Promise<{ timestamp: number; aiTool: string | null } | null> {
    const scoped = deviceId ? this.events.filter((e) => e.deviceId === deviceId) : this.events;
    let latest: (typeof this.events)[number] | null = null;
    for (const event of scoped) if (!latest || event.timestampMs > latest.timestampMs) latest = event;
    return latest ? { timestamp: latest.timestampMs, aiTool: latest.aiTool } : null;
  }

  async getFirstEventTimestamp(deviceId?: string): Promise<number | null> {
    const scoped = deviceId ? this.events.filter((e) => e.deviceId === deviceId) : this.events;
    if (scoped.length === 0) return null;
    return Math.min(...scoped.map((e) => e.timestampMs));
  }

  async orphanEventsForDevice(deviceId: string): Promise<void> {
    for (const event of this.events) {
      if (event.deviceId === deviceId) event.deviceId = null;
    }
  }

  async getOrphanedEventsInRange(startMs: number, endExclusiveMs: number): Promise<number[]> {
    return this.stampedInRange(null, startMs, endExclusiveMs).map((e) => e.timestamp);
  }

  async getStampedOrphanedEventsInRange(startMs: number, endExclusiveMs: number): Promise<StampedEvent[]> {
    return this.stampedInRange(null, startMs, endExclusiveMs);
  }
}

export class InMemoryProjectsRepository implements ProjectsRepository {
  private readonly projects = new Map<string, Project>();
  /** Mirrors `default_project_history`; array order stands in for the bigserial id. */
  private readonly defaultHistory: DefaultProjectChange[] = [];

  constructor(private readonly now: () => number = Date.now) {}

  async list(includeArchived: boolean): Promise<Project[]> {
    return [...this.projects.values()]
      .filter((p) => includeArchived || p.archivedAt === null)
      .sort((a, b) => a.sortOrder - b.sortOrder || a.createdAt - b.createdAt)
      .map((p) => ({ ...p }));
  }

  async getById(id: string): Promise<Project | null> {
    const project = this.projects.get(id);
    return project ? { ...project } : null;
  }

  async create(project: NewProject): Promise<Project> {
    const sortOrder = Math.max(-1, ...[...this.projects.values()].map((p) => p.sortOrder)) + 1;
    const created: Project = {
      id: randomUUID(),
      name: project.name,
      color: project.color,
      sortOrder,
      createdAt: this.now(),
      archivedAt: null,
    };
    this.projects.set(created.id, created);
    return { ...created };
  }

  async update(id: string, update: ProjectUpdate): Promise<Project | null> {
    const project = this.projects.get(id);
    if (!project) return null;
    const updated: Project = {
      ...project,
      ...(update.name !== undefined ? { name: update.name } : {}),
      ...(update.color !== undefined ? { color: update.color } : {}),
      ...(update.sortOrder !== undefined ? { sortOrder: update.sortOrder } : {}),
      ...(update.archivedAt !== undefined ? { archivedAt: update.archivedAt } : {}),
    };
    this.projects.set(id, updated);
    return { ...updated };
  }

  async delete(id: string): Promise<boolean> {
    // Mirrors ON DELETE SET NULL on default_project_history.
    for (const change of this.defaultHistory) if (change.projectId === id) change.projectId = null;
    return this.projects.delete(id);
  }

  async getDefaultHistory(): Promise<DefaultProjectChange[]> {
    return this.defaultHistory.map((c) => ({ ...c })).sort((a, b) => a.effectiveFrom - b.effectiveFrom);
  }

  async getDefaultProjectId(): Promise<string | null> {
    return (await this.getDefaultHistory()).at(-1)?.projectId ?? null;
  }

  async setDefaultProject(projectId: string | null, atMs: number): Promise<void> {
    if ((await this.getDefaultProjectId()) === projectId) return;
    this.defaultHistory.push({ effectiveFrom: atMs, projectId });
  }
}

export class InMemorySettingsRepository implements SettingsRepository {
  private settings: GlobalSettings = { ...DEFAULT_GLOBAL_SETTINGS };
  private aiTracking: AiTrackingConfig = DEFAULT_AI_TRACKING_CONFIG;

  async getAiTracking(): Promise<AiTrackingConfig> {
    return this.aiTracking;
  }

  async saveAiTracking(config: AiTrackingConfig): Promise<AiTrackingConfig> {
    this.aiTracking = config;
    return this.aiTracking;
  }

  async get(): Promise<GlobalSettings> {
    return this.settings;
  }

  async save(settings: GlobalSettings): Promise<GlobalSettings> {
    this.settings = settings;
    return this.settings;
  }
}
