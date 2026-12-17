import type { PluginSettings } from "./settings.js";

export interface ModeSummary {
  seconds: number;
  isActive: boolean;
  aiSeconds?: number;
}

/** A project's work time today (`?projects=true`, v1.50+ servers). */
export interface ProjectToday {
  id: string;
  name: string;
  color: string;
  isDefault: boolean;
  seconds: number;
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
  /** Only with `?projects=true`: active projects in the dashboard's order, and work time without one. */
  projects?: ProjectToday[];
  noProjectSeconds?: number;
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

function isProjectToday(value: unknown): value is ProjectToday {
  if (typeof value !== "object" || value === null) return false;
  const v = value as Record<string, unknown>;
  return (
    typeof v.id === "string" &&
    typeof v.name === "string" &&
    typeof v.color === "string" &&
    typeof v.isDefault === "boolean" &&
    typeof v.seconds === "number"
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
    (v.total === undefined || isModeSummary(v.total)) &&
    (v.projects === undefined || (Array.isArray(v.projects) && v.projects.every(isProjectToday))) &&
    (v.noProjectSeconds === undefined || typeof v.noProjectSeconds === "number")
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
  withProjects = false,
): Promise<FetchResult> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const query = `aiOverlay=true&modes=true${withProjects ? "&projects=true" : ""}`;
    const response = await fetchFn(`${settings.serverUrl}/api/widget/today?${query}`, {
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

/** How long a fetched answer is reused by other keys asking for the same thing. */
export const SHARED_RESULT_TTL_MS = 5_000;

type Fetcher = (settings: PluginSettings, withProjects: boolean) => Promise<FetchResult>;

/**
 * Lets several keys share one request: concurrent calls for the same server,
 * token and query wait for the same answer, which is reused for a few seconds.
 * An answer with projects also serves a request without them.
 */
export class SharedFetcher {
  private inFlight = new Map<string, Promise<FetchResult>>();
  private recent = new Map<string, { at: number; result: FetchResult }>();

  constructor(
    private readonly fetcher: Fetcher = (s, withProjects) => fetchToday(s, undefined, undefined, withProjects),
    private readonly now: () => number = Date.now,
  ) {}

  fetch(settings: PluginSettings, withProjects = false): Promise<FetchResult> {
    const base = JSON.stringify([settings.serverUrl, settings.token]);
    for (const key of withProjects ? [base + "p"] : [base, base + "p"]) {
      const hit = this.recent.get(key);
      if (hit && this.now() - hit.at < SHARED_RESULT_TTL_MS) return Promise.resolve(hit.result);
      const pending = this.inFlight.get(key);
      if (pending) return pending;
    }
    const key = withProjects ? base + "p" : base;
    const request = this.fetcher(settings, withProjects)
      .then((result) => {
        this.recent.set(key, { at: this.now(), result });
        return result;
      })
      .finally(() => this.inFlight.delete(key));
    this.inFlight.set(key, request);
    return request;
  }
}
