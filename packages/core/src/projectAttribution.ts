import { mergeSessions } from "./sessionCalculator.js";
import { splitAtInstants, type ClassifiedSlice } from "./classification.js";
import {
  NO_PROJECT,
  type DefaultProjectChange,
  type ProjectChoice,
  type ProjectChoiceChange,
  type StampedEvent,
  type Timestamp,
  type WorkSession,
} from "./types.js";

/**
 * Project attribution: projects are a sub-level of work time. Every piece of
 * a device's classified time gets a project id or `null` ("no project"):
 *  1. leisure time never has a project;
 *  2. an explicit choice the tracker stamped (a project, or `NO_PROJECT`) wins;
 *  3. otherwise the default project in effect at the time, from its history.
 * Like the work type, both sources count by their value *when the activity
 * happened*, so changing the default never moves past time.
 * See docs/PLAN_PROJECT_TRACKING.md.
 */

export type ProjectSlice = ClassifiedSlice & { projectId: string | null };

/**
 * Compresses a device's events into the points where the stamped project
 * choice changes: one at the first event, then one at the first event of
 * every run with a different value. Events need not be sorted. A missing
 * `projectChoice` counts as `null` (follow the default).
 */
export function projectChoiceChangesFromEvents(events: readonly StampedEvent[]): ProjectChoiceChange[] {
  const sorted = [...events].sort((a, b) => a.timestamp - b.timestamp);
  const changes: ProjectChoiceChange[] = [];
  for (const event of sorted) {
    const choice = event.projectChoice ?? null;
    const last = changes[changes.length - 1];
    if (!last || last.choice !== choice) changes.push({ effectiveFrom: event.timestamp, choice });
  }
  return changes;
}

/** The stamped choice at `t` (changes sorted ascending); `null` before the first change and without any. */
export function projectChoiceAt(changes: readonly ProjectChoiceChange[], t: Timestamp): ProjectChoice {
  let choice: ProjectChoice = null;
  for (const change of changes) {
    if (change.effectiveFrom > t) break;
    choice = change.choice;
  }
  return choice;
}

/**
 * The default project at `t` (history sorted ascending; for equal instants
 * the later entry wins). Before the first entry there was no default, so
 * that's `null` — unlike the tracking mode, which backdates its oldest row.
 */
export function defaultProjectAt(history: readonly DefaultProjectChange[], t: Timestamp): string | null {
  let projectId: string | null = null;
  for (const change of history) {
    if (change.effectiveFrom > t) break;
    projectId = change.projectId;
  }
  return projectId;
}

/**
 * Tags a device's classified slices (`classifySlices`) with their project,
 * cutting them at every change of the stamped choice and of the default
 * history. Each piece is attributed by the values at its start.
 */
export function attributeProjects(
  slices: readonly ClassifiedSlice[],
  choiceChanges: readonly ProjectChoiceChange[],
  defaultHistory: readonly DefaultProjectChange[],
): ProjectSlice[] {
  const choices = [...choiceChanges].sort((a, b) => a.effectiveFrom - b.effectiveFrom);
  const defaults = [...defaultHistory].sort((a, b) => a.effectiveFrom - b.effectiveFrom);
  const instants = [...choices, ...defaults].map((c) => c.effectiveFrom);
  return splitAtInstants(slices, instants).map((piece) => {
    if (piece.workType !== "work") return { ...piece, projectId: null };
    const choice = projectChoiceAt(choices, piece.start);
    const projectId = choice === null ? defaultProjectAt(defaults, piece.start) : choice === NO_PROJECT ? null : choice;
    return { ...piece, projectId };
  });
}

/**
 * What a project filter keeps: work time of that project, or with
 * `NO_PROJECT` work time without one. Leisure is never kept.
 */
export function matchesProjectFilter(slice: ProjectSlice, filter: string): boolean {
  if (slice.workType !== "work") return false;
  return filter === NO_PROJECT ? slice.projectId === null : slice.projectId === filter;
}

/**
 * Work time per project across devices: each project's pieces (from every
 * device) are merged on their own, so a minute two devices spent on the same
 * project counts once for it. `null` collects work time without a project.
 * Leisure is left out.
 */
export function workTimeByProject(perDevice: readonly (readonly ProjectSlice[])[]): Map<string | null, WorkSession[]> {
  const lists = new Map<string | null, WorkSession[][]>();
  for (const slices of perDevice) {
    const byProject = new Map<string | null, WorkSession[]>();
    for (const slice of slices) {
      if (slice.workType !== "work") continue;
      const list = byProject.get(slice.projectId) ?? [];
      list.push({ start: slice.start, end: slice.end });
      byProject.set(slice.projectId, list);
    }
    for (const [projectId, sessions] of byProject) {
      const existing = lists.get(projectId);
      if (existing) existing.push(sessions);
      else lists.set(projectId, [sessions]);
    }
  }
  const result = new Map<string | null, WorkSession[]>();
  for (const [projectId, sessionLists] of lists) result.set(projectId, mergeSessions(sessionLists));
  return result;
}
