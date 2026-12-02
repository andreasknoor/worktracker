import type { FetchResult, WidgetToday } from "./api.js";
import { isConfigured, type PluginSettings } from "./settings.js";
import type { RingView } from "./render.js";

export const MODES = ["work", "leisure", "total"] as const;
/** What the key counts; switched by a short press. */
export type Mode = (typeof MODES)[number];

export const parseMode = (value: unknown): Mode => MODES.find((m) => m === value) ?? "work";
export const nextMode = (mode: Mode): Mode => MODES[(MODES.indexOf(mode) + 1) % MODES.length]!;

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
export function toViewModel(state: State, settings: PluginSettings, localDate: string, wanted: Mode = "work"): ViewModel {
  if (!isConfigured(settings)) return { kind: "unconfigured" };
  if (state.status === "unauthorized") return { kind: "unauthorized" };

  const target = settings.targetHours * 3600;
  const offline = state.status === "offline";
  const last = state.last && state.last.date === localDate ? state.last : null;
  // A server before v1.47 only knows work time.
  const mode = supportsModes(state) ? wanted : "work";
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
