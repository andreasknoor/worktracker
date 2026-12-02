import type { PluginSettings } from "./settings.js";

export interface ModeSummary {
  seconds: number;
  isActive: boolean;
  aiSeconds?: number;
}

export interface WidgetToday {
  date: string;
  workSeconds: number;
  isActive: boolean;
  currentSessionSeconds: number;
  /** Today's time in AI tools (v1.38+ servers; absent on older ones). */
  aiSeconds?: number;
  /** Leisure and all tracked time (v1.47+ servers; absent on older ones). */
  leisure?: ModeSummary;
  total?: ModeSummary;
}

export type FetchResult = { kind: "ok"; data: WidgetToday } | { kind: "unauthorized" } | { kind: "offline" };

type FetchFn = (url: string, init: { headers: Record<string, string>; signal: AbortSignal }) => Promise<Response>;

export const FETCH_TIMEOUT_MS = 10_000;

function isModeSummary(value: unknown): value is ModeSummary {
  if (typeof value !== "object" || value === null) return false;
  const v = value as Record<string, unknown>;
  return (
    typeof v.seconds === "number" &&
    typeof v.isActive === "boolean" &&
    (v.aiSeconds === undefined || typeof v.aiSeconds === "number")
  );
}

function isWidgetToday(value: unknown): value is WidgetToday {
  if (typeof value !== "object" || value === null) return false;
  const v = value as Record<string, unknown>;
  return (
    typeof v.date === "string" &&
    typeof v.workSeconds === "number" &&
    typeof v.isActive === "boolean" &&
    typeof v.currentSessionSeconds === "number" &&
    (v.aiSeconds === undefined || typeof v.aiSeconds === "number") &&
    (v.leisure === undefined || isModeSummary(v.leisure)) &&
    (v.total === undefined || isModeSummary(v.total))
  );
}

/**
 * Fetches today's summary. 401 means a rejected token; every other
 * failure (network error, timeout, non-200, malformed body) counts as offline.
 */
export async function fetchToday(
  settings: PluginSettings,
  fetchFn: FetchFn = fetch as unknown as FetchFn,
  timeoutMs: number = FETCH_TIMEOUT_MS,
): Promise<FetchResult> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetchFn(`${settings.serverUrl}/api/widget/today?aiOverlay=true&modes=true`, {
      headers: { Authorization: `Bearer ${settings.token}` },
      signal: controller.signal,
    });
    if (response.status === 401) return { kind: "unauthorized" };
    if (response.status !== 200) return { kind: "offline" };
    const body: unknown = await response.json();
    return isWidgetToday(body) ? { kind: "ok", data: body } : { kind: "offline" };
  } catch {
    return { kind: "offline" };
  } finally {
    clearTimeout(timer);
  }
}
