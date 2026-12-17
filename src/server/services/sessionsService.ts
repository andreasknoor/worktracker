import {
  aiIntervalsByTool,
  anyAiIntervals,
  attributeProjects,
  matchesProjectFilter,
  projectChoiceChangesFromEvents,
  workTimeByProject,
  bufferedRangeStart,
  calculateSessions,
  classifySlices,
  clipAiToSessions,
  combineAiOverlays,
  effectiveResumeConfirmationWindow,
  intersectSessions,
  mergeClassifiedSessions,
  mergeSessions,
  mergeSessionsWithDeviceIds,
  splitByDay,
  workTypeChangesFromEvents,
  type AiIntervalsByTool,
  type AiOverlay,
  type AttributedSession,
  type ClassifiedSlice,
  type DefaultProjectChange,
  type ProjectChoiceChange,
  type ProjectSlice,
  type StampedEvent,
  type TimeZone,
  type TrackingMode,
  type TrackingModeChange,
  type WorkSession,
  type WorkType,
  type WorkTypeChange,
  type WorkTypeSegment,
} from "@worktracker/core";
import type { ActivityEventsRepository, DevicesRepository, DeviceWithModeHistory } from "../repositories/types.js";

/**
 * Sentinel "device id" for events whose real device was permanently deleted
 * (`DevicesRepository.delete`) — their `device_id` is set to null rather
 * than the rows being deleted (see `orphanEventsForDevice`), so this history
 * still counts toward totals. The frontend already has a graceful fallback
 * for an unrecognized device id (shows "Unknown device", neutral color), so
 * no dashboard changes were needed to surface this.
 */
const ORPHANED_DEVICE_ID = "deleted-device";

// The original device's own tuned idle/poll settings and tracking mode no
// longer exist once it's deleted, so orphaned events fall back to the same
// defaults a brand-new device starts with.
const ORPHANED_IDLE_THRESHOLD_MINUTES = 30;
const ORPHANED_POLL_INTERVAL_SECONDS = 30;
const ORPHANED_TRACKING_MODE: TrackingMode = "auto";

/**
 * The project filter (docs/PLAN_PROJECT_TRACKING.md): keeps only work time
 * attributed to `filter` (a project id, or `NO_PROJECT` for work time without
 * a project). `defaultHistory` is the whole default-project history, loaded
 * by the caller only when a filter is requested.
 */
export interface ProjectFilter {
  filter: string;
  defaultHistory: readonly DefaultProjectChange[];
}

/**
 * Optional filters and overlays on top of the work-type filter: the AI-tool
 * dimension (see docs/PLAN_AI_TOOL_TRACKING.md) and the project filter. All
 * are opt-in, and none costs anything when unset: the stamps they need are
 * then not even loaded.
 */
export interface AiOptions {
  /** Restrict the time to work time of one project (or of none). */
  project?: ProjectFilter;
  /** Restrict the time to what was spent in an AI tool (the "AI time only" filter). */
  only?: boolean;
  /**
   * If set, the AI overlay for the returned time is stored in `overlay`:
   * the part of it spent in AI tools, in total and per tool, after every
   * other filter (work type, device, `only`) has been applied. A holder
   * object instead of a return value so the functions below keep their
   * return types.
   */
  overlayOut?: { overlay?: AiOverlay };
}

export const NO_AI: AiOptions = {};

const wantsAi = (ai: AiOptions): boolean => ai.only === true || ai.overlayOut !== undefined;

interface PerDeviceSessions {
  deviceId: string;
  /** Current mode — the classification fallback for a device without history rows. */
  trackingMode: TrackingMode;
  /** Only loaded when classifying (`withModeHistory`); empty otherwise. */
  modeHistory: TrackingModeChange[];
  /**
   * Where the work type the tracker stamped on its events changes (see
   * `workTypeChangesFromEvents`). Only loaded when classifying; empty
   * otherwise.
   */
  workTypeChanges: WorkTypeChange[];
  /**
   * Unclipped time per AI tool, from the events' AI stamp. Only loaded when
   * the caller wants the AI dimension (`wantsAi`); empty otherwise.
   */
  aiByTool: AiIntervalsByTool;
  /** Where the project choice stamped on the events changes. Only loaded with `withProjects`; empty otherwise. */
  projectChanges: ProjectChoiceChange[];
  sessions: WorkSession[];
}

/**
 * Computes each relevant device's own session list for `[startMs,
 * endExclusiveMs)`, using that device's own idle threshold and poll interval
 * (see docs/IMPLEMENTATION_NOTES.md) — the shared first step behind every
 * function below, which differ only in how they filter/combine these
 * per-device lists afterwards. Revoked devices are still included: their
 * historical activity remains valid data. In the aggregated view (no
 * `deviceId` filter), events orphaned by a permanently-deleted device (see
 * `ORPHANED_DEVICE_ID`) are folded in too, using default settings.
 *
 * `withModeHistory` additionally loads each device's tracking-mode history
 * for the range — in the same query as the device list — and the work type
 * stamped on each event, in the same query as the events. Both only when a
 * caller actually classifies work/leisure, so unfiltered views cost nothing
 * extra (docs/PLAN_TRACKER_MODE_TOGGLE.md, "Neon load budget"). `withAi`
 * loads the stamped events too (which carry the AI tool) and derives each
 * device's AI intervals from them — again only when asked for.
 */
async function getPerDeviceSessions(
  devicesRepo: DevicesRepository,
  eventsRepo: ActivityEventsRepository,
  startMs: number,
  endExclusiveMs: number,
  deviceId?: string,
  withModeHistory = false,
  withAi = false,
  withProjects = false,
): Promise<PerDeviceSessions[]> {
  const allDevices: DeviceWithModeHistory[] = withModeHistory
    ? await devicesRepo.listWithTrackingModeHistory(startMs, endExclusiveMs)
    : (await devicesRepo.list()).map((d) => ({ ...d, modeHistory: [] }));
  const devices = deviceId ? allDevices.filter((d) => d.id === deviceId) : allDevices;

  // Timestamps plus, when classifying, where the stamped work type changes
  // and, with the AI dimension, the time per AI tool.
  const loadEvents = async (
    plain: () => Promise<number[]>,
    stamped: () => Promise<StampedEvent[]>,
    pollIntervalMs: number,
    idleThresholdMs: number,
  ): Promise<{
    timestamps: number[];
    workTypeChanges: WorkTypeChange[];
    aiByTool: AiIntervalsByTool;
    projectChanges: ProjectChoiceChange[];
  }> => {
    if (!withModeHistory && !withAi) {
      return { timestamps: await plain(), workTypeChanges: [], aiByTool: new Map(), projectChanges: [] };
    }
    const events = await stamped();
    return {
      timestamps: events.map((e) => e.timestamp),
      workTypeChanges: withModeHistory ? workTypeChangesFromEvents(events) : [],
      aiByTool: withAi ? aiIntervalsByTool(events, pollIntervalMs, idleThresholdMs) : new Map(),
      projectChanges: withProjects ? projectChoiceChangesFromEvents(events) : [],
    };
  };

  const perDevice = await Promise.all(
    devices.map(async (device): Promise<PerDeviceSessions> => {
      const idleThresholdMs = device.idleThresholdMinutes * 60_000;
      const resumeConfirmationWindowMs = effectiveResumeConfirmationWindow(device.pollIntervalSeconds * 1000);
      const bufferedStartMs = bufferedRangeStart(startMs, idleThresholdMs);

      const { timestamps, workTypeChanges, aiByTool, projectChanges } = await loadEvents(
        () => eventsRepo.getEventsInRangeForDevice(device.id, bufferedStartMs, endExclusiveMs),
        () => eventsRepo.getStampedEventsInRangeForDevice(device.id, bufferedStartMs, endExclusiveMs),
        device.pollIntervalSeconds * 1000,
        idleThresholdMs,
      );

      return {
        deviceId: device.id,
        trackingMode: device.trackingMode,
        modeHistory: device.modeHistory,
        workTypeChanges,
        aiByTool,
        projectChanges,
        sessions: calculateSessions(timestamps, idleThresholdMs, resumeConfirmationWindowMs),
      };
    }),
  );

  if (!deviceId) {
    const idleThresholdMs = ORPHANED_IDLE_THRESHOLD_MINUTES * 60_000;
    const resumeConfirmationWindowMs = effectiveResumeConfirmationWindow(ORPHANED_POLL_INTERVAL_SECONDS * 1000);
    const bufferedStartMs = bufferedRangeStart(startMs, idleThresholdMs);
    const { timestamps, workTypeChanges, aiByTool, projectChanges } = await loadEvents(
      () => eventsRepo.getOrphanedEventsInRange(bufferedStartMs, endExclusiveMs),
      () => eventsRepo.getStampedOrphanedEventsInRange(bufferedStartMs, endExclusiveMs),
      ORPHANED_POLL_INTERVAL_SECONDS * 1000,
      idleThresholdMs,
    );
    if (timestamps.length > 0) {
      perDevice.push({
        deviceId: ORPHANED_DEVICE_ID,
        trackingMode: ORPHANED_TRACKING_MODE,
        modeHistory: [],
        workTypeChanges,
        aiByTool,
        projectChanges,
        sessions: calculateSessions(timestamps, idleThresholdMs, resumeConfirmationWindowMs),
      });
    }
  }

  return perDevice;
}

/**
 * Restricts each device's sessions to the pieces classified as `workType`
 * for that device (`classifySlices`): split per calendar day, and further at
 * every change in the device's tracking-mode history and in the work type
 * its tracker stamped on the events, each piece classified by the values in
 * effect *when it happened*. A device left on "auto" can
 * contribute work time on a weekday and leisure time on the weekend within
 * the very same query range, and a device switched mid-day contributes both
 * on the same day.
 */
function classifyDevice(
  { sessions, modeHistory, trackingMode, workTypeChanges }: PerDeviceSessions,
  timeZone: TimeZone,
): ClassifiedSlice[] {
  return classifySlices(splitByDay(sessions, timeZone), modeHistory, trackingMode, workTypeChanges);
}

/** A device's classified slices tagged with their project (see `attributeProjects`). */
function attributeDevice(
  device: PerDeviceSessions,
  timeZone: TimeZone,
  defaultHistory: readonly DefaultProjectChange[],
): ProjectSlice[] {
  return attributeProjects(classifyDevice(device, timeZone), device.projectChanges, defaultHistory);
}

/** The project filter: each device keeps only the work time attributed to the filtered project. */
function applyProject(perDevice: PerDeviceSessions[], timeZone: TimeZone, project: ProjectFilter | undefined): PerDeviceSessions[] {
  if (!project) return perDevice;
  return perDevice.map((device) => ({
    ...device,
    sessions: attributeDevice(device, timeZone, project.defaultHistory)
      .filter((slice) => matchesProjectFilter(slice, project.filter))
      .map(({ start, end }): WorkSession => ({ start, end })),
  }));
}

/**
 * `getPerDeviceSessions` plus the per-device filters of `filters` (project,
 * then AI). `classify` asks for the data work/leisure classification needs;
 * a project filter implies it.
 */
async function loadFiltered(
  devicesRepo: DevicesRepository,
  eventsRepo: ActivityEventsRepository,
  startMs: number,
  endExclusiveMs: number,
  timeZone: TimeZone,
  deviceId: string | undefined,
  classify: boolean,
  filters: AiOptions,
): Promise<PerDeviceSessions[]> {
  const withProjects = filters.project !== undefined;
  const perDevice = await getPerDeviceSessions(
    devicesRepo,
    eventsRepo,
    startMs,
    endExclusiveMs,
    deviceId,
    classify || withProjects,
    wantsAi(filters),
    withProjects,
  );
  return applyAi(applyProject(perDevice, timeZone, filters.project), filters);
}

function filterByWorkType(perDevice: readonly PerDeviceSessions[], timeZone: TimeZone, workType: WorkType): PerDeviceSessions[] {
  return perDevice.map((device) => {
    const matching = classifyDevice(device, timeZone)
      .filter((slice) => slice.workType === workType)
      .map((slice): WorkSession => ({ start: slice.start, end: slice.end }));
    return { ...device, sessions: matching };
  });
}

/**
 * The "AI time only" filter: each device keeps only the part of its
 * sessions spent in an AI tool (any tool).
 */
function restrictToAi(perDevice: readonly PerDeviceSessions[]): PerDeviceSessions[] {
  return perDevice.map((device) => ({
    ...device,
    sessions: intersectSessions(device.sessions, anyAiIntervals(device.aiByTool)),
  }));
}

/** Applies `ai.only` and, if requested, hands out the overlay of whatever time remains. */
function applyAi(perDevice: PerDeviceSessions[], ai: AiOptions): PerDeviceSessions[] {
  return ai.only ? restrictToAi(perDevice) : perDevice;
}

function publishOverlay(perDevice: readonly Pick<PerDeviceSessions, "sessions" | "aiByTool">[], ai: AiOptions): void {
  if (!ai.overlayOut) return;
  ai.overlayOut.overlay = combineAiOverlays(perDevice.map((d) => clipAiToSessions(d.sessions, d.aiByTool)));
}

/**
 * The unified timeline across all devices (or one device, with `deviceId`):
 * sessions merged without regard to source or work/leisure classification.
 * This is what every stats endpoint used before either dimension existed,
 * and still what they use when no `?workType=` filter is active.
 */
export async function getMergedSessionsInRange(
  devicesRepo: DevicesRepository,
  eventsRepo: ActivityEventsRepository,
  startMs: number,
  endExclusiveMs: number,
  deviceId?: string,
  ai: AiOptions = NO_AI,
): Promise<WorkSession[]> {
  // Project time is always work time: callers use getClassifiedSessionsInRange(…, "work") for it.
  if (ai.project) throw new Error("getMergedSessionsInRange doesn't take a project filter");
  const perDevice = applyAi(
    await getPerDeviceSessions(devicesRepo, eventsRepo, startMs, endExclusiveMs, deviceId, false, wantsAi(ai)),
    ai,
  );
  publishOverlay(perDevice, ai);
  return mergeSessions(perDevice.map((d) => d.sessions));
}

/**
 * Same merge as `getMergedSessionsInRange`, but keeping track of which
 * device(s) contributed to each resulting interval — used to color the
 * aggregated Timeline chart per device (dimension 1: identity). Pass
 * `workType` to scope this to one work/leisure bucket first (dimension 2);
 * omit it (or pass `"all"`) for the full, unfiltered timeline.
 */
export async function getAttributedSessionsInRange(
  devicesRepo: DevicesRepository,
  eventsRepo: ActivityEventsRepository,
  startMs: number,
  endExclusiveMs: number,
  timeZone: TimeZone,
  workType: WorkType | "all" = "all",
  deviceId?: string,
  ai: AiOptions = NO_AI,
): Promise<AttributedSession[]> {
  let perDevice = await loadFiltered(
    devicesRepo,
    eventsRepo,
    startMs,
    endExclusiveMs,
    timeZone,
    deviceId,
    workType !== "all",
    ai,
  );
  if (workType !== "all") {
    perDevice = filterByWorkType(perDevice, timeZone, workType);
  }
  publishOverlay(perDevice, ai);
  const sessionsByDevice = new Map(perDevice.map((d) => [d.deviceId, d.sessions]));
  return mergeSessionsWithDeviceIds(sessionsByDevice);
}

/**
 * Sessions restricted to a single work/leisure classification (dimension 2),
 * across all relevant devices, without device attribution. Sessions from two
 * devices in the *same* bucket are still deduplicated via the normal
 * overlap-merge; a work-classified device and a leisure-classified device
 * overlapping in time are not merged with each other — they're different
 * categories, and both legitimately count in full toward their own total.
 */
export async function getClassifiedSessionsInRange(
  devicesRepo: DevicesRepository,
  eventsRepo: ActivityEventsRepository,
  startMs: number,
  endExclusiveMs: number,
  timeZone: TimeZone,
  workType: WorkType,
  deviceId?: string,
  ai: AiOptions = NO_AI,
): Promise<WorkSession[]> {
  const perDevice = filterByWorkType(
    await loadFiltered(devicesRepo, eventsRepo, startMs, endExclusiveMs, timeZone, deviceId, true, ai),
    timeZone,
    workType,
  );
  publishOverlay(perDevice, ai);
  return mergeSessions(perDevice.map((d) => d.sessions));
}

export interface TimeBucket {
  sessions: WorkSession[];
  /** Merged AI-tool time within `sessions`; null unless asked for. */
  aiSessions: WorkSession[] | null;
}

/**
 * Work, leisure and all time from a single load, for callers that show the
 * three side by side (the widget). `work` and `leisure` equal
 * `getClassifiedSessionsInRange`, `total` equals `getMergedSessionsInRange`:
 * time of a work device overlapping a leisure device counts in both buckets
 * but only once in the total.
 */
export async function getSessionBucketsInRange(
  devicesRepo: DevicesRepository,
  eventsRepo: ActivityEventsRepository,
  startMs: number,
  endExclusiveMs: number,
  timeZone: TimeZone,
  withAi: boolean,
  projectDefaultHistory?: readonly DefaultProjectChange[],
): Promise<SessionBuckets> {
  const withProjects = projectDefaultHistory !== undefined;
  const perDevice = await getPerDeviceSessions(
    devicesRepo,
    eventsRepo,
    startMs,
    endExclusiveMs,
    undefined,
    true,
    withAi,
    withProjects,
  );
  const bucket = (devices: readonly PerDeviceSessions[]): TimeBucket => ({
    sessions: mergeSessions(devices.map((d) => d.sessions)),
    aiSessions: withAi ? combineAiOverlays(devices.map((d) => clipAiToSessions(d.sessions, d.aiByTool))).total : null,
  });
  return {
    work: bucket(filterByWorkType(perDevice, timeZone, "work")),
    leisure: bucket(filterByWorkType(perDevice, timeZone, "leisure")),
    total: bucket(perDevice),
    ...(withProjects
      ? { byProject: workTimeByProject(perDevice.map((d) => attributeDevice(d, timeZone, projectDefaultHistory))) }
      : {}),
  };
}

export interface SessionBuckets extends Record<WorkType | "total", TimeBucket> {
  /**
   * Work time per project (`null`: no project), each merged across devices;
   * only with a default history passed in. Projects without time today are
   * missing.
   */
  byProject?: Map<string | null, WorkSession[]>;
}

/**
 * The unified timeline attributed by work type instead of by device: each
 * device's activity is classified (`classifySlices`, using its own
 * tracking-mode history) and then merged across devices into `"work"`,
 * `"leisure"` and `"mixed"` intervals (`mergeClassifiedSessions`). Which
 * device contributed is deliberately secondary — it's kept only as
 * `deviceIds` for tooltips. Pass `workType` to keep only that type's pieces
 * before merging (no `"mixed"` can result then, matching the `?workType=`
 * totals); `"all"` keeps everything. The categories are disjoint, so their
 * durations add up to the merged all-devices total.
 */
export async function getWorkTypeSegmentsInRange(
  devicesRepo: DevicesRepository,
  eventsRepo: ActivityEventsRepository,
  startMs: number,
  endExclusiveMs: number,
  timeZone: TimeZone,
  workType: WorkType | "all" = "all",
  deviceId?: string,
  ai: AiOptions = NO_AI,
): Promise<WorkTypeSegment[]> {
  const perDevice = await loadFiltered(devicesRepo, eventsRepo, startMs, endExclusiveMs, timeZone, deviceId, true, ai);
  const pieces = perDevice.flatMap((device) =>
    classifyDevice(device, timeZone)
      .filter((slice) => workType === "all" || slice.workType === workType)
      .map((slice) => ({ start: slice.start, end: slice.end, workType: slice.workType, deviceId: device.deviceId })),
  );
  // The overlay is clipped to what's left after the work type filter, per device.
  publishOverlay(
    perDevice.map((device) => ({
      aiByTool: device.aiByTool,
      sessions: pieces.filter((p) => p.deviceId === device.deviceId).map(({ start, end }) => ({ start, end })),
    })),
    ai,
  );
  return mergeClassifiedSessions(pieces);
}
