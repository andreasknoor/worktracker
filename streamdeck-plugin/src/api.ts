import type { PluginSettings } from "./settings.js";

export interface WidgetToday {
  date: string;
  workSeconds: number;
  isActive: boolean;
  currentSessionSeconds: number;
  /** Today's time in AI tools (v1.38+ servers; absent on older ones). */
  aiSeconds?: number;
}

export type FetchResult = { kind: "ok"; data: WidgetToday } | { kind: "unauthorized" } | { kind: "offline" };

type FetchFn = (url: string, init: { headers: Record<string, string>; signal: AbortSignal }) => Promise<Response>;

export const FETCH_TIMEOUT_MS = 10_000;

function isWidgetToday(value: unknown): value is WidgetToday {
  if (typeof value !== "object" || value === null) return false;
  const v = value as Record<string, unknown>;
  return (
    typeof v.date === "string" &&
    typeof v.workSeconds === "number" &&
    typeof v.isActive === "boolean" &&
    typeof v.currentSessionSeconds === "number" &&
    (v.aiSeconds === undefined || typeof v.aiSeconds === "number")
  );
}

/**
 * Fetches today's work summary. 401 means a rejected token; every other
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
    const response = await fetchFn(`${settings.serverUrl}/api/widget/today?aiOverlay=true`, {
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
