import type { FetchResult, WidgetToday } from "./api.js";
import { isConfigured, type PluginSettings } from "./settings.js";
import { safeColor, type RingView } from "./render.js";

export const MODES = ["work", "leisure", "total"] as const;
/** What the key counts; switched by a short press. */
export type Mode = (typeof MODES)[number];

export const parseMode = (value: unknown): Mode => MODES.find((m) => m === value) ?? "work";
export const nextMode = (mode: Mode): Mode => MODES[(MODES.indexOf(mode) + 1) % MODES.length]!;

/**
 * What the Today key shows: a mode, "none" (work without a project) or a
 * project id. Stored by id, so reordering or archiving never jumps the key
 * to another project; an id that's gone shows work.
 */
export type Entry = string;
export const NO_PROJECT = "none";

const PROJECT_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export const parseEntry = (value: unknown): Entry =>
  typeof value === "string" && (value === NO_PROJECT || PROJECT_ID.test(value)) ? value.toLowerCase() : parseMode(value);

/** work → projects in order → No project → leisure → total, or just the modes. */
export function entryCycle(state: State, includeProjects: boolean): Entry[] {
  const projects = includeProjects ? state.last?.projects : undefined;
  if (!projects) return [...MODES];
  return ["work", ...projects.map((p) => p.id), NO_PROJECT, "leisure", "total"];
}

export function nextEntry(entry: Entry, state: State, includeProjects: boolean): Entry {
  const cycle = entryCycle(state, includeProjects);
  const index = cycle.indexOf(entry);
  return cycle[(index < 0 ? 0 : index + 1) % cycle.length]!;
}

/** The neutral grey of "No project" (as in the dashboard and the switch key). */
export const NO_PROJECT_COLOR = "#b7bcc4";

export type Status = "ok" | "offline" | "unauthorized";

export interface State {
  status: Status;
  /** Last successfully received value, kept across offline periods. */
  last: WidgetToday | null;
}

export const INITIAL_STATE: State = { status: "ok", last: null };

export type ViewModel =
  | { kind: "ring"; view: RingView; offline: boolean }
  | { kind: "unauthorized" }
  | { kind: "unconfigured" };

export function applyResult(state: State, result: FetchResult): State {
  switch (result.kind) {
    case "ok":
      return { status: "ok", last: result.data };
    case "unauthorized":
      return { ...state, status: "unauthorized" };
    case "offline":
      return { ...state, status: "offline" };
  }
}

/** False once a server answered without leisure and total. */
export function supportsModes(state: State): boolean {
  return !state.last || (state.last.leisure !== undefined && state.last.total !== undefined);
}

/**
 * Decides what the key shows. `localDate` is the Mac's current local date
 * (yyyy-MM-dd): a value from an earlier date is stale and shown as 0:00.
 */
export function toViewModel(state: State, settings: PluginSettings, localDate: string, wanted: Entry = "work"): ViewModel {
  if (!isConfigured(settings)) return { kind: "unconfigured" };
  if (state.status === "unauthorized") return { kind: "unauthorized" };

  const target = settings.targetHours * 3600;
  const offline = state.status === "offline";
  const last = state.last && state.last.date === localDate ? state.last : null;

  // A project entry: ring against the same daily target, in the project's color.
  const projects = state.last?.projects;
  if (projects && !MODES.includes(wanted as Mode)) {
    const project = wanted === NO_PROJECT ? null : projects.find((p) => p.id.toLowerCase() === wanted);
    if (wanted === NO_PROJECT || project) {
      const today = last?.projects;
      const sec = project ? (today?.find((p) => p.id === project.id)?.seconds ?? 0) : (last?.noProjectSeconds ?? 0);
      return {
        kind: "ring",
        offline,
        view: {
          mode: "project",
          sec,
          target,
          active: !offline && (last?.isActive ?? false),
          color: safeColor(project?.color, NO_PROJECT_COLOR),
          label: project?.name ?? "Kein Projekt",
        },
      };
    }
  }

  // A server before v1.47 only knows work time.
  const mode: Mode = supportsModes(state) ? parseMode(wanted) : "work";
  const shown = last && (mode === "work" ? { seconds: last.workSeconds, isActive: last.isActive, aiSeconds: last.aiSeconds } : last[mode]);
  const parts = last ? last.workSeconds + (last.leisure?.seconds ?? 0) : 0;
  return {
    kind: "ring",
    offline,
    view: {
      mode,
      sec: shown?.seconds ?? 0,
      target,
      active: !offline && (shown?.isActive ?? false),
      aiSec: shown?.aiSeconds ?? 0,
      ...(mode === "total" ? { workShare: last && parts > 0 ? last.workSeconds / parts : 1 } : {}),
    },
  };
}
