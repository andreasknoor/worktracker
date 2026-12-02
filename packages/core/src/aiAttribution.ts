import { mergeSessions } from "./sessionCalculator.js";
import type { StampedEvent, WorkSession } from "./types.js";

/**
 * AI-tool attribution: an overlay on the sessions, never a session type of
 * its own. AI time is always a subset of tracked time — every function here
 * ends up clipped to sessions that `calculateSessions` already produced.
 * See docs/PLAN_AI_TOOL_TRACKING.md.
 */

/** Merged, sorted intervals per AI tool name. */
export type AiIntervalsByTool = Map<string, WorkSession[]>;

/**
 * The time a device spent in each AI tool, derived from its events' `aiTool`
 * stamp (unclipped — see `clipAiToSessions`).
 *
 * An event at `t` means input happened somewhere in the preceding poll
 * interval (see `shouldRecordActivity` in the trackers), so it covers
 * `[t - pollInterval, t]` for its tool. Two consecutive events of the same
 * tool that are no further apart than `idleThreshold` are also bridged: that
 * gap is session time anyway (it's what keeps the session going), and it's
 * typically reading an answer or waiting for a run, i.e. still time in the
 * tool. A gap beyond the threshold, or an event of another tool or without
 * one in between, is not bridged.
 */
export function aiIntervalsByTool(
  events: readonly StampedEvent[],
  pollIntervalMs: number,
  idleThresholdMs: number,
): AiIntervalsByTool {
  const sorted = [...events].sort((a, b) => a.timestamp - b.timestamp);
  const raw = new Map<string, WorkSession[]>();
  const add = (tool: string, start: number, end: number) => {
    const list = raw.get(tool);
    if (list) list.push({ start, end });
    else raw.set(tool, [{ start, end }]);
  };

  for (let i = 0; i < sorted.length; i += 1) {
    const event = sorted[i]!;
    const tool = event.aiTool;
    if (!tool) continue;
    add(tool, event.timestamp - pollIntervalMs, event.timestamp);
    const previous = sorted[i - 1];
    if (previous && previous.aiTool === tool && event.timestamp - previous.timestamp <= idleThresholdMs) {
      add(tool, previous.timestamp, event.timestamp);
    }
  }

  const result: AiIntervalsByTool = new Map();
  for (const [tool, intervals] of raw) result.set(tool, mergeSessions([intervals]));
  return result;
}

/** The intersection of two interval lists (each is normalized first). Zero-length results are dropped. */
export function intersectSessions(a: readonly WorkSession[], b: readonly WorkSession[]): WorkSession[] {
  const left = mergeSessions([a]);
  const right = mergeSessions([b]);
  const result: WorkSession[] = [];
  let i = 0;
  let j = 0;
  while (i < left.length && j < right.length) {
    const start = Math.max(left[i]!.start, right[j]!.start);
    const end = Math.min(left[i]!.end, right[j]!.end);
    if (end > start) result.push({ start, end });
    if (left[i]!.end < right[j]!.end) i += 1;
    else j += 1;
  }
  return result;
}

/** All AI time regardless of tool: the union of every tool's intervals. */
export function anyAiIntervals(byTool: ReadonlyMap<string, readonly WorkSession[]>): WorkSession[] {
  return mergeSessions([...byTool.values()]);
}

/** Restricts every tool's intervals to `sessions`, dropping tools left without time. */
export function clipAiToSessions(
  sessions: readonly WorkSession[],
  byTool: ReadonlyMap<string, readonly WorkSession[]>,
): AiIntervalsByTool {
  const result: AiIntervalsByTool = new Map();
  for (const [tool, intervals] of byTool) {
    const clipped = intersectSessions(sessions, intervals);
    if (clipped.length > 0) result.set(tool, clipped);
  }
  return result;
}

/** The AI overlay across devices: time per tool and in total, each counted once. */
export interface AiOverlay {
  /** Union over all tools and devices. */
  total: WorkSession[];
  /** Per tool, the union over devices. */
  byTool: AiIntervalsByTool;
}

/**
 * Combines per-device (already clipped) AI intervals: a minute in which two
 * devices were in the same tool counts once for that tool, and a minute in
 * which two different tools were used counts once in `total` and once in
 * each tool.
 */
export function combineAiOverlays(perDevice: readonly ReadonlyMap<string, readonly WorkSession[]>[]): AiOverlay {
  const lists = new Map<string, (readonly WorkSession[])[]>();
  for (const byTool of perDevice) {
    for (const [tool, intervals] of byTool) {
      const existing = lists.get(tool);
      if (existing) existing.push(intervals);
      else lists.set(tool, [intervals]);
    }
  }
  const byTool: AiIntervalsByTool = new Map();
  for (const [tool, intervalLists] of lists) byTool.set(tool, mergeSessions(intervalLists));
  return { total: anyAiIntervals(byTool), byTool };
}
