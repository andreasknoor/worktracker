/** Epoch milliseconds (UTC). All domain logic operates on this representation. */
export type Timestamp = number;

export interface WorkSession {
  start: Timestamp;
  end: Timestamp;
}

/**
 * How a device's logged time is classified into work/leisure. `auto` derives
 * it from the calendar day (see `classifyDay`); `alwaysWork`/`alwaysLeisure`
 * override that per device (e.g. a company PC that should count as work even
 * on a weekend).
 */
export type TrackingMode = "auto" | "alwaysWork" | "alwaysLeisure";

export type WorkType = "work" | "leisure";

/**
 * One row of a device's tracking-mode history: `mode` governs that device's
 * activity from `effectiveFrom` until the next change. Classification is
 * based on the mode in effect at the time the activity happened, not the
 * device's current mode (see `classifySlices`).
 */
export interface TrackingModeChange {
  effectiveFrom: Timestamp;
  mode: TrackingMode;
}

/**
 * A point where the work type a tracker stamped on its events changes (see
 * `workTypeChangesFromEvents`). `workType` governs that device's activity
 * from `effectiveFrom` until the next change; `null` means "as defined on
 * the server", i.e. classified by the device's tracking-mode history.
 */
export interface WorkTypeChange {
  effectiveFrom: Timestamp;
  workType: WorkType | null;
}

/**
 * An activity event together with what its tracker stamped on it: the work
 * type (`null`: as defined on the server) and, optionally, the AI tool the
 * user was working in (`null`/missing: none, or an event from a tracker that
 * doesn't report it). See `aiIntervalsByTool`.
 */
export interface StampedEvent {
  timestamp: Timestamp;
  workType: WorkType | null;
  aiTool?: string | null;
}
