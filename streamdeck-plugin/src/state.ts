import type { FetchResult, WidgetToday } from "./api.js";
import { isConfigured, type PluginSettings } from "./settings.js";
import type { RingView } from "./render.js";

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

/**
 * Decides what the key shows. `localDate` is the Mac's current local date
 * (yyyy-MM-dd): a value from an earlier date is stale and shown as 0:00.
 */
export function toViewModel(state: State, settings: PluginSettings, localDate: string): ViewModel {
  if (!isConfigured(settings)) return { kind: "unconfigured" };
  if (state.status === "unauthorized") return { kind: "unauthorized" };

  const target = settings.targetHours * 3600;
  const offline = state.status === "offline";
  const last = state.last && state.last.date === localDate ? state.last : null;
  return {
    kind: "ring",
    offline,
    view: { sec: last?.workSeconds ?? 0, target, active: !offline && (last?.isActive ?? false), aiSec: last?.aiSeconds ?? 0 },
  };
}
