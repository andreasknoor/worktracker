import { Hono, type Context, type Next } from "hono";
import { getCookie, setCookie } from "hono/cookie";
import {
  addDays,
  dailyHours,
  dailySegments,
  dailySegmentsWithSource,
  dateKeyInZone,
  formatHHmm,
  isWeekend,
  liveView,
  mergeSessions,
  mergeSessionsWithDeviceIds,
  mondayOnOrBefore,
  monthEndExclusive,
  NO_PROJECT,
  monthStart,
  summary,
  type DailyHours,
  type DailySegments,
  type AiOverlay,
  type DateKey,
  type TrackingMode,
  type WorkSession,
  type WorkType,
  type WorkTypeSegment,
} from "@worktracker/core";
import {
  DASHBOARD_SESSION_COOKIE,
  createSessionToken,
  generateApiKey,
  hashApiKey,
  verifyDashboardPassword,
  verifySessionToken,
  verifyWidgetToken,
} from "./auth.js";
import { addAppToConfig, normalizeAiToolName, parseAiTrackingConfig } from "./aiTrackingConfig.js";
import { APP_VERSION, appTimeZone, isProduction } from "./config.js";
import {
  isProjectId,
  normalizeProjectColor,
  normalizeProjectName,
  parseProjectChoice,
  PROJECT_NAME_MAX_LENGTH,
  projectResponse,
} from "./projects.js";
import type {
  ActivityEventsRepository,
  Device,
  DevicesRepository,
  ProjectsRepository,
  ProjectUpdate,
  SettingsRepository,
} from "./repositories/types.js";
import {
  type AiOptions,
  getAttributedSessionsInRange,
  getClassifiedSessionsInRange,
  getSessionBucketsInRange,
  type TimeBucket,
  getMergedSessionsInRange,
  getWorkTypeSegmentsInRange,
} from "./services/sessionsService.js";

declare module "hono" {
  interface ContextVariableMap {
    /** The tracker's own device, set by `requireDeviceKey` on tracker-facing routes. */
    device: Device;
  }
}

const DATE_KEY_PATTERN = /^\d{4}-\d{2}-\d{2}$/;

/** Bounds for the `?days=` window used by /api/stats/summary and /api/stats/sessions. */
const MIN_DAYS_PARAM = 1;
const MAX_DAYS_PARAM = 366;

/** A device can send at most this many raw timestamps in a single /api/events request. */
const MAX_EVENTS_PER_REQUEST = 5000;

/** Device display names are user-controlled input rendered in the dashboard UI. */
const MAX_DEVICE_NAME_LENGTH = 100;

const TRACKING_MODE_VALUES: readonly TrackingMode[] = ["auto", "alwaysWork", "alwaysLeisure"];

function isValidDateKey(value: string | undefined): value is DateKey {
  if (!value || !DATE_KEY_PATTERN.test(value)) return false;
  // Reject calendar-invalid dates like "2024-02-30" (Date.UTC would otherwise
  // silently roll over into March).
  const [y, m, d] = value.split("-").map(Number) as [number, number, number];
  const roundTrip = new Date(Date.UTC(y, m - 1, d));
  return roundTrip.getUTCFullYear() === y && roundTrip.getUTCMonth() === m - 1 && roundTrip.getUTCDate() === d;
}

/** Parses and bounds-checks the `?days=` query param, returning an error Response on failure. */
function parseDaysParam(c: Context, defaultDays = 7): number | Response {
  const raw = c.req.query("days");
  if (raw === undefined) return defaultDays;

  const days = Number(raw);
  if (!Number.isInteger(days) || days < MIN_DAYS_PARAM || days > MAX_DAYS_PARAM) {
    return c.json({ error: `days must be an integer between ${MIN_DAYS_PARAM} and ${MAX_DAYS_PARAM}` }, 400);
  }
  return days;
}

// ---------- Day-type filtering (?dayType=weekday|weekend|all) ----------
//
// Lets the dashboard scope a stats endpoint to working days (Mon-Fri) or
// weekend days (Sat-Sun) instead of the full range. Applied at the
// already-day-bucketed level (DailyHours[]/DailySegments[], each keyed by
// calendar date) rather than by re-querying, so it composes cleanly with
// the existing `?deviceId=` filter and every endpoint's own range logic.

type DayType = "all" | "weekday" | "weekend";
const DAY_TYPE_VALUES: readonly DayType[] = ["all", "weekday", "weekend"];

/** Parses the `?dayType=` query param, returning an error Response on an unrecognized value. */
function parseDayType(c: Context): DayType | Response {
  const raw = c.req.query("dayType");
  if (raw === undefined) return "all";
  if ((DAY_TYPE_VALUES as readonly string[]).includes(raw)) return raw as DayType;
  return c.json({ error: `dayType must be one of: ${DAY_TYPE_VALUES.join(", ")}` }, 400);
}

function matchesDayType(dateKey: DateKey, dayType: DayType): boolean {
  if (dayType === "all") return true;
  return isWeekend(dateKey) === (dayType === "weekend");
}

/** Zeroes out (rather than removes) non-matching days, preserving the full calendar shape callers expect. */
function filterDailyHours(daily: readonly DailyHours[], dayType: DayType): DailyHours[] {
  if (dayType === "all") return [...daily];
  return daily.map((d) => (matchesDayType(d.date, dayType) ? d : { ...d, workedTimeMs: 0 }));
}

function filterDailySegments<T extends DailySegments>(days: readonly T[], dayType: DayType): T[] {
  if (dayType === "all") return [...days];
  return days.map((d) => (matchesDayType(d.date, dayType) ? d : { ...d, segments: [] }));
}

/**
 * Filters sessions by the calendar day their *start* falls on. Used where a
 * day-type filter needs to affect a raw-session-level stat (e.g.
 * `longestSessionMinutes`) rather than just a per-day bucket — a session
 * that happens to cross midnight is attributed to the day it began.
 */
function filterSessionsByDayType(sessions: readonly WorkSession[], dayType: DayType, timeZone: string): WorkSession[] {
  if (dayType === "all") return [...sessions];
  return sessions.filter((s) => matchesDayType(dateKeyInZone(s.start, timeZone), dayType));
}

/**
 * Per-day hours split into work / leisure / mixed (see
 * `getWorkTypeSegmentsInRange`) alongside the total, for the dashboard's
 * stacked overview bars. The three parts are disjoint and add up to
 * `hours`. Days outside `dayType` are zeroed like `filterDailyHours` does.
 */
function dailyWorkTypeBreakdown(
  segments: readonly WorkTypeSegment[],
  start: DateKey,
  endExclusive: DateKey,
  timeZone: string,
  dayType: DayType,
  ai?: AiOverlay,
) {
  const hoursOf = (s: readonly WorkSession[]) =>
    filterDailyHours(dailyHours(s, start, endExclusive, timeZone), dayType).map((d) => d.workedTimeMs / 3_600_000);
  const total = filterDailyHours(dailyHours(segments, start, endExclusive, timeZone), dayType);
  const work = hoursOf(segments.filter((s) => s.workType === "work"));
  const leisure = hoursOf(segments.filter((s) => s.workType === "leisure"));
  const mixed = hoursOf(segments.filter((s) => s.workType === "mixed"));
  const aiHours = ai ? hoursOf(ai.total) : undefined;
  return total.map((d, i) => ({
    date: d.date,
    hours: d.workedTimeMs / 3_600_000,
    workHours: work[i] ?? 0,
    leisureHours: leisure[i] ?? 0,
    mixedHours: mixed[i] ?? 0,
    // Only with ?aiOverlay=true: the part of `hours` spent in an AI tool.
    ...(aiHours ? { aiHours: aiHours[i] ?? 0 } : {}),
  }));
}

// ---------- Work-type filtering (?workType=work|leisure|all) ----------
//
// A second, independent filter dimension from `?dayType=` above: classifies
// logged time as work or leisure per device (`classifySlices`, using the
// tracking mode each device had when the activity happened, or the work type
// its tracker stamped on the events) rather than by
// raw calendar day alone. Both filters can be applied at once. See
// docs/API_CONTRACT.md.

const WORK_TYPE_VALUES: readonly WorkType[] = ["work", "leisure"];

/** Parses the `?workType=` query param, returning an error Response on an unrecognized value. */
function parseWorkType(c: Context): WorkType | "all" | Response {
  const raw = c.req.query("workType");
  if (raw === undefined || raw === "all") return "all";
  if ((WORK_TYPE_VALUES as readonly string[]).includes(raw)) return raw as WorkType;
  return c.json({ error: `workType must be one of: all, ${WORK_TYPE_VALUES.join(", ")}` }, 400);
}

// ---------- AI dimension (?aiOverlay=true, ?aiOnly=true) ----------
//
// Two independent, opt-in switches (docs/PLAN_AI_TOOL_TRACKING.md):
// `aiOnly` restricts the time to what was spent in an AI tool (a filter,
// like `workType`); `aiOverlay` leaves the time alone and adds how much of
// it was AI time (`aiHours`, `aiSegments`, `aiByTool`, `aiMinutes`).
// Without either, the AI stamp isn't even loaded.

interface AiRequest {
  /** Passed to the sessions service. */
  options: AiOptions;
  /** Filled by the sessions service when `aiOverlay=true`; null otherwise. */
  holder: { overlay?: AiOverlay } | null;
}

function parseBooleanParam(c: Context, name: string): boolean | Response {
  const raw = c.req.query(name);
  if (raw === undefined || raw === "false") return false;
  if (raw === "true") return true;
  return c.json({ error: `${name} must be true or false` }, 400);
}

/**
 * Parses the AI switches and the `?project=` filter (docs/PLAN_PROJECT_TRACKING.md):
 * a project id or `none` (work time without a project). An unknown id is
 * `404`, like `?deviceId=`, so a stale id cached by the dashboard shows up
 * as an error rather than as empty data. The default-project history is
 * loaded only when the filter is set.
 */
async function parseAiRequest(c: Context, projects: ProjectsRepository): Promise<AiRequest | Response> {
  const only = parseBooleanParam(c, "aiOnly");
  if (only instanceof Response) return only;
  const overlay = parseBooleanParam(c, "aiOverlay");
  if (overlay instanceof Response) return overlay;
  const holder = overlay ? {} : null;

  const rawProject = c.req.query("project");
  let project: AiOptions["project"];
  if (rawProject !== undefined && rawProject !== "") {
    if (rawProject !== NO_PROJECT) {
      if (!isProjectId(rawProject)) return c.json({ error: "project must be a project id or none" }, 400);
      if (!(await projects.getById(rawProject))) return c.json({ error: "Unknown project" }, 404);
    }
    project = { filter: rawProject.toLowerCase(), defaultHistory: await projects.getDefaultHistory() };
  }

  return { options: { only, ...(holder ? { overlayOut: holder } : {}), ...(project ? { project } : {}) }, holder };
}

/** The overlay a request asked for, or an empty one if the service published none (shouldn't happen). */
function overlayOf(request: AiRequest): AiOverlay | undefined {
  if (!request.holder) return undefined;
  return request.holder.overlay ?? { total: [], byTool: new Map() };
}

/**
 * Fetches sessions for a stats endpoint, applying the `?workType=` filter
 * when active. The overview endpoints (`week`, `weeks`, `month`,
 * `week-timeline`) use `getWorkTypeSegmentsInRange` instead, which also
 * attributes each interval to work / leisure / mixed.
 */
async function getSessionsForRequest(
  deps: AppDependencies,
  startMs: number,
  endExclusiveMs: number,
  timeZone: string,
  workType: WorkType | "all",
  deviceId?: string,
  ai?: AiOptions,
): Promise<WorkSession[]> {
  // Project time is always work time, so a project filter without a work type filter is the work filter.
  if (workType === "all" && ai?.project) workType = "work";
  if (workType === "all") {
    return getMergedSessionsInRange(deps.devices, deps.events, startMs, endExclusiveMs, deviceId, ai);
  }
  return getClassifiedSessionsInRange(deps.devices, deps.events, startMs, endExclusiveMs, timeZone, workType, deviceId, ai);
}

// ---------- Login rate limiting ----------
//
// Best-effort, in-memory, per-warm-instance protection against password
// brute-forcing on the single shared dashboard password. State resets on
// cold start, which is an accepted trade-off for a personal single-user
// tool — the goal is to slow down casual brute-forcing, not to be a
// bulletproof distributed rate limiter.
const LOGIN_MAX_ATTEMPTS = 5;
const LOGIN_WINDOW_MS = 15 * 60_000;

function loginClientKey(c: Context): string {
  return c.req.header("x-forwarded-for")?.split(",")[0]?.trim() || "unknown";
}

export interface AppDependencies {
  devices: DevicesRepository;
  events: ActivityEventsRepository;
  settings: SettingsRepository;
  projects: ProjectsRepository;
  /**
   * The server clock (epoch ms). Injectable so tests can control "now" —
   * tracking-mode changes take effect at the time they're received, so
   * tests need to place them relative to the events they classify.
   * Defaults to `Date.now`.
   */
  now?: () => number;
}

function isoDateKey(d: Date): DateKey {
  return d.toISOString().slice(0, 10);
}

function minutesToHHmm(minutes: number): string {
  const clamped = Math.max(0, Math.min(1440, minutes));
  const h = Math.floor(clamped / 60);
  const m = Math.round(clamped % 60);
  return `${String(h).padStart(2, "0")}:${String(m).padStart(2, "0")}`;
}

/**
 * Reads the optional `?deviceId=` filter used to scope a stats endpoint to
 * one device instead of the combined all-devices view. Validates the id
 * against the devices repository (not just uuid syntax) so a stale id — e.g.
 * a device the user just revoked/removed, still cached in the dashboard's
 * localStorage — surfaces as a clear 404 the frontend can react to, rather
 * than silently returning an empty "all zeros" result.
 */
async function resolveDeviceIdFilter(c: Context, devicesRepo: DevicesRepository): Promise<string | undefined | Response> {
  const deviceId = c.req.query("deviceId");
  if (!deviceId) return undefined;

  const device = await devicesRepo.getById(deviceId);
  if (!device) return c.json({ error: "Unknown deviceId" }, 404);

  return deviceId;
}

export function createApp(deps: AppDependencies): Hono {
  const app = new Hono();
  const timeZone = appTimeZone();
  const now = deps.now ?? Date.now;
  const loginAttempts = new Map<string, { count: number; windowStart: number }>();

  const isLoginRateLimited = (key: string, nowMs: number): boolean => {
    const entry = loginAttempts.get(key);
    if (!entry) return false;
    if (nowMs - entry.windowStart > LOGIN_WINDOW_MS) {
      loginAttempts.delete(key);
      return false;
    }
    return entry.count >= LOGIN_MAX_ATTEMPTS;
  };

  const recordFailedLogin = (key: string, nowMs: number): void => {
    const entry = loginAttempts.get(key);
    if (!entry || nowMs - entry.windowStart > LOGIN_WINDOW_MS) {
      loginAttempts.set(key, { count: 1, windowStart: nowMs });
      return;
    }
    entry.count += 1;
  };

  // Public (no session required) — the dashboard shows this in its header
  // before the user has logged in.
  app.get("/api/version", (c) => c.json({ version: APP_VERSION }));

  // ---------- Dashboard auth ----------

  app.post("/api/auth/login", async (c) => {
    const clientKey = loginClientKey(c);
    const nowMs = now();
    if (isLoginRateLimited(clientKey, nowMs)) {
      return c.json({ error: "Too many attempts. Try again later." }, 429);
    }

    const body = await c.req.json<{ password?: string }>().catch(() => ({ password: undefined }));
    if (!body.password || !verifyDashboardPassword(body.password)) {
      recordFailedLogin(clientKey, nowMs);
      return c.json({ error: "Invalid password" }, 401);
    }

    loginAttempts.delete(clientKey);
    setCookie(c, DASHBOARD_SESSION_COOKIE, createSessionToken(), {
      httpOnly: true,
      secure: isProduction(),
      sameSite: "Strict",
      path: "/",
    });
    return c.json({ ok: true });
  });

  const requireDashboardSession = async (c: Context, next: Next) => {
    if (!verifySessionToken(getCookie(c, DASHBOARD_SESSION_COOKIE))) {
      return c.json({ error: "Unauthorized" }, 401);
    }
    await next();
  };

  // A pattern like "/api/devices*" (no slash before the wildcard) only
  // matches the exact base path in Hono, NOT sub-paths like
  // "/api/devices/:id" — that gap previously let PATCH/DELETE requests reach
  // their handlers unauthenticated. Registering both the exact path and the
  // "/*" sub-path form avoids relying on that glued-wildcard behavior.
  app.use("/api/stats", requireDashboardSession);
  app.use("/api/stats/*", requireDashboardSession);
  app.use("/api/settings", requireDashboardSession);
  app.use("/api/settings/*", requireDashboardSession);
  app.use("/api/devices", requireDashboardSession);
  app.use("/api/devices/*", requireDashboardSession);
  app.use("/api/projects", requireDashboardSession);
  app.use("/api/projects/*", requireDashboardSession);

  // Tracker-facing routes authenticate with the device's own API key
  // instead of the dashboard session. `/api/tracker/*` deliberately lives
  // outside every dashboard-gated prefix (a `/api/devices/me/...` path
  // would be caught by the gate above), and is registered in both forms
  // for the same reason as the dashboard routes.
  const requireDeviceKey = async (c: Context, next: Next) => {
    const authHeader = c.req.header("Authorization");
    const rawKey = authHeader?.startsWith("Bearer ") ? authHeader.slice("Bearer ".length) : undefined;
    if (!rawKey) return c.json({ error: "Missing API key" }, 401);

    const device = await deps.devices.getByApiKeyHash(hashApiKey(rawKey));
    if (!device || device.revokedAt !== null) {
      return c.json({ error: "Invalid or revoked API key" }, 401);
    }
    c.set("device", device);
    await next();
  };

  app.use("/api/events", requireDeviceKey);
  app.use("/api/tracker", requireDeviceKey);
  app.use("/api/tracker/*", requireDeviceKey);

  // Read-only widget API (Stream Deck plugin). Authenticates with the shared
  // `WIDGET_API_TOKEN` instead of a dashboard session or device key, and sits
  // outside every dashboard-gated prefix. Registered in both forms for the
  // same glued-wildcard reason as above. With no token configured, every
  // request is rejected.
  const requireWidgetToken = async (c: Context, next: Next) => {
    const authHeader = c.req.header("Authorization");
    const token = authHeader?.startsWith("Bearer ") ? authHeader.slice("Bearer ".length) : undefined;
    if (!verifyWidgetToken(token)) return c.json({ error: "Unauthorized" }, 401);
    await next();
  };

  app.use("/api/widget", requireWidgetToken);
  app.use("/api/widget/*", requireWidgetToken);

  // ---------- Widget ----------

  app.get("/api/widget/today", async (c) => {
    const nowMs = now();
    const todayKey = dateKeyInZone(nowMs, timeZone);
    // Same buffered window as /api/stats/live, so a still-running session is
    // fully captured; but work-classified only, so the total matches the
    // dashboard's `?workType=work` numbers.
    const bufferedStart = Date.parse(addDays(todayKey, -1) + "T00:00:00Z");
    // With ?aiOverlay=true (v1.38) the answer also says how much of today's
    // work time was spent in AI tools; without it the AI stamp isn't loaded.
    const aiOverlay = parseBooleanParam(c, "aiOverlay");
    if (aiOverlay instanceof Response) return aiOverlay;
    // ?modes=true (v1.47) adds the same summary for leisure and all time.
    const modes = parseBooleanParam(c, "modes");
    if (modes instanceof Response) return modes;
    // ?projects=true adds today's work time per active project, from the same load.
    const withProjects = parseBooleanParam(c, "projects");
    if (withProjects instanceof Response) return withProjects;
    const [projectList, defaultHistory] = withProjects
      ? await Promise.all([deps.projects.list(false), deps.projects.getDefaultHistory()])
      : [[], undefined];
    const buckets = await getSessionBucketsInRange(
      deps.devices,
      deps.events,
      bufferedStart,
      nowMs + 1,
      timeZone,
      aiOverlay,
      defaultHistory,
    );

    const devices = await deps.devices.list();
    const maxIdleThresholdMs = Math.max(30 * 60_000, ...devices.map((d) => d.idleThresholdMinutes * 60_000));
    const summarize = ({ sessions, aiSessions }: TimeBucket) => {
      const live = liveView(sessions, nowMs, maxIdleThresholdMs, timeZone);
      // AI time is a subset of past activity, so it is summed as-is: liveView would
      // stretch the last interval up to "now", which is right for a running session
      // but not for time spent in a tool.
      const aiMs = aiSessions && (dailyHours(aiSessions, todayKey, addDays(todayKey, 1), timeZone)[0]?.workedTimeMs ?? 0);
      return { live, ai: aiMs !== null ? { aiSeconds: aiMs / 1000 } : {} };
    };
    const summary = (bucket: TimeBucket) => {
      const { live, ai } = summarize(bucket);
      return { seconds: live.todayWorkedTimeMs / 1000, isActive: live.isActive, ...ai };
    };
    const work = summarize(buckets.work);
    // Past work time per project; unlike the totals not stretched up to "now"
    // (a running session's last minutes show up with the next event).
    const todaySeconds = (sessions: readonly WorkSession[] | undefined) =>
      (sessions ? (dailyHours(sessions, todayKey, addDays(todayKey, 1), timeZone)[0]?.workedTimeMs ?? 0) : 0) / 1000;
    const defaultProjectId = defaultHistory?.at(-1)?.projectId ?? null;

    return c.json({
      date: todayKey,
      workSeconds: work.live.todayWorkedTimeMs / 1000,
      isActive: work.live.isActive,
      currentSessionSeconds: work.live.currentSessionMs / 1000,
      ...work.ai,
      ...(modes ? { leisure: summary(buckets.leisure), total: summary(buckets.total) } : {}),
      ...(withProjects
        ? {
            projects: projectList.map((p) => ({
              id: p.id,
              name: p.name,
              color: p.color,
              isDefault: p.id === defaultProjectId,
              seconds: todaySeconds(buckets.byProject?.get(p.id)),
            })),
            noProjectSeconds: todaySeconds(buckets.byProject?.get(null)),
          }
        : {}),
    });
  });

  // ---------- Stats ----------

  app.get("/api/stats/week", async (c) => {
    const deviceId = await resolveDeviceIdFilter(c, deps.devices);
    if (deviceId instanceof Response) return deviceId;
    const dayType = parseDayType(c);
    if (dayType instanceof Response) return dayType;
    const workType = parseWorkType(c);
    if (workType instanceof Response) return workType;
    const aiRequest = await parseAiRequest(c, deps.projects);
    if (aiRequest instanceof Response) return aiRequest;

    const start = c.req.query("start");
    if (!isValidDateKey(start)) {
      return c.json({ error: "start must be a valid yyyy-MM-dd date" }, 400);
    }
    const endExclusive = addDays(start, 7);

    const segments = await getWorkTypeSegmentsInRange(
      deps.devices,
      deps.events,
      Date.parse(start + "T00:00:00Z"),
      Date.parse(endExclusive + "T00:00:00Z"),
      timeZone,
      workType,
      deviceId,
      aiRequest.options,
    );

    return c.json({
      weekStart: start,
      weekEndExclusive: endExclusive,
      days: dailyWorkTypeBreakdown(segments, start, endExclusive, timeZone, dayType, overlayOf(aiRequest)),
    });
  });

  /**
   * Batched form of `/api/stats/week`: returns `count` consecutive weeks
   * starting at `start` in one response. Exists for the dashboard's target
   * balance chart, which otherwise needs `balanceWindowWeeks + 1` (default
   * 9) separate week requests every refresh — each re-scanning raw events
   * from scratch per device. This computes the whole combined range once
   * per device (one `getEventsInRangeForDevice` call instead of nine
   * overlapping ones) and buckets the result into per-week day arrays
   * server-side, reusing the same `dailyHours`/`filterDailyHours` logic
   * `/api/stats/week` uses. See docs/IMPLEMENTATION_NOTES.md.
   */
  app.get("/api/stats/weeks", async (c) => {
    const deviceId = await resolveDeviceIdFilter(c, deps.devices);
    if (deviceId instanceof Response) return deviceId;
    const dayType = parseDayType(c);
    if (dayType instanceof Response) return dayType;
    const workType = parseWorkType(c);
    if (workType instanceof Response) return workType;
    const aiRequest = await parseAiRequest(c, deps.projects);
    if (aiRequest instanceof Response) return aiRequest;

    const start = c.req.query("start");
    if (!isValidDateKey(start)) {
      return c.json({ error: "start must be a valid yyyy-MM-dd date" }, 400);
    }
    const countRaw = c.req.query("count");
    const count = countRaw === undefined ? 1 : Number(countRaw);
    if (!Number.isInteger(count) || count < 1 || count > 52) {
      return c.json({ error: "count must be an integer between 1 and 52" }, 400);
    }
    const endExclusive = addDays(start, count * 7);

    const segments = await getWorkTypeSegmentsInRange(
      deps.devices,
      deps.events,
      Date.parse(start + "T00:00:00Z"),
      Date.parse(endExclusive + "T00:00:00Z"),
      timeZone,
      workType,
      deviceId,
      aiRequest.options,
    );
    const daily = dailyWorkTypeBreakdown(segments, start, endExclusive, timeZone, dayType, overlayOf(aiRequest));

    const weeks = [];
    for (let w = 0; w < count; w++) {
      const weekStart = addDays(start, w * 7);
      const weekEndExclusive = addDays(weekStart, 7);
      weeks.push({
        weekStart,
        weekEndExclusive,
        days: daily.slice(w * 7, w * 7 + 7),
      });
    }

    return c.json({ weeks });
  });

  app.get("/api/stats/week-timeline", async (c) => {
    const deviceId = await resolveDeviceIdFilter(c, deps.devices);
    if (deviceId instanceof Response) return deviceId;
    const dayType = parseDayType(c);
    if (dayType instanceof Response) return dayType;
    const workType = parseWorkType(c);
    if (workType instanceof Response) return workType;
    const aiRequest = await parseAiRequest(c, deps.projects);
    if (aiRequest instanceof Response) return aiRequest;

    const start = c.req.query("start");
    if (!isValidDateKey(start)) {
      return c.json({ error: "start must be a valid yyyy-MM-dd date" }, 400);
    }
    const endExclusive = addDays(start, 7);

    // Attributed by work type (work / leisure / mixed), not by device — the
    // Timeline view colors by classification; device ids ride along for
    // tooltips only.
    const sessions = await getWorkTypeSegmentsInRange(
      deps.devices,
      deps.events,
      Date.parse(start + "T00:00:00Z"),
      Date.parse(endExclusive + "T00:00:00Z"),
      timeZone,
      workType,
      deviceId,
      aiRequest.options,
    );
    const segments = filterDailySegments(dailySegmentsWithSource(sessions, start, endExclusive, timeZone), dayType);

    // With ?aiOverlay=true: where the time was spent in an AI tool, cut
    // wherever the set of tools in use changes (so the tooltip can name them).
    const overlay = overlayOf(aiRequest);
    const aiSegments = overlay
      ? filterDailySegments(
          dailySegmentsWithSource(mergeSessionsWithDeviceIds(overlay.byTool), start, endExclusive, timeZone),
          dayType,
        )
      : undefined;

    return c.json({
      weekStart: start,
      weekEndExclusive: endExclusive,
      days: segments.map((d, i) => ({
        date: d.date,
        segments: d.segments,
        ...(aiSegments
          ? {
              aiSegments: (aiSegments[i]?.segments ?? []).map(({ startMinutes, endMinutes, deviceIds }) => ({
                startMinutes,
                endMinutes,
                tools: deviceIds, // the "device ids" of this merge are tool names
              })),
            }
          : {}),
      })),
    });
  });

  app.get("/api/stats/month", async (c) => {
    const deviceId = await resolveDeviceIdFilter(c, deps.devices);
    if (deviceId instanceof Response) return deviceId;
    const dayType = parseDayType(c);
    if (dayType instanceof Response) return dayType;
    const workType = parseWorkType(c);
    if (workType instanceof Response) return workType;
    const aiRequest = await parseAiRequest(c, deps.projects);
    if (aiRequest instanceof Response) return aiRequest;

    const monthAnyDate = c.req.query("month");
    if (!isValidDateKey(monthAnyDate)) {
      return c.json({ error: "month must be a valid yyyy-MM-dd date" }, 400);
    }
    const start = monthStart(monthAnyDate);
    const endExclusive = monthEndExclusive(monthAnyDate);

    const segments = await getWorkTypeSegmentsInRange(
      deps.devices,
      deps.events,
      Date.parse(start + "T00:00:00Z"),
      Date.parse(endExclusive + "T00:00:00Z"),
      timeZone,
      workType,
      deviceId,
      aiRequest.options,
    );

    return c.json({
      monthStart: start,
      monthEndExclusive: endExclusive,
      days: dailyWorkTypeBreakdown(segments, start, endExclusive, timeZone, dayType, overlayOf(aiRequest)),
    });
  });

  app.get("/api/stats/summary", async (c) => {
    const deviceId = await resolveDeviceIdFilter(c, deps.devices);
    if (deviceId instanceof Response) return deviceId;
    const dayType = parseDayType(c);
    if (dayType instanceof Response) return dayType;
    const workType = parseWorkType(c);
    if (workType instanceof Response) return workType;
    const aiRequest = await parseAiRequest(c, deps.projects);
    if (aiRequest instanceof Response) return aiRequest;

    const days = parseDaysParam(c);
    if (days instanceof Response) return days;

    const endParam = c.req.query("end");
    if (endParam !== undefined && !isValidDateKey(endParam)) {
      return c.json({ error: "end must be a valid yyyy-MM-dd date" }, 400);
    }
    const endExclusive = endParam ?? isoDateKey(addOneDay(new Date(now())));
    const start = addDays(endExclusive, -days);

    const sessions = await getSessionsForRequest(
      deps,
      Date.parse(start + "T00:00:00Z"),
      Date.parse(endExclusive + "T00:00:00Z"),
      timeZone,
      workType,
      deviceId,
      aiRequest.options,
    );
    const daily = filterDailyHours(dailyHours(sessions, start, endExclusive, timeZone), dayType);
    const periodSummary = summary(filterSessionsByDayType(sessions, dayType, timeZone), daily);

    // With ?aiOverlay=true: the part of the period spent in AI tools, in
    // total and per tool (each counted once across devices), on the same
    // days the totals above count.
    const overlay = overlayOf(aiRequest);
    const aiDaily = overlay ? filterDailyHours(dailyHours(overlay.total, start, endExclusive, timeZone), dayType) : undefined;
    const aiByTool = overlay
      ? [...overlay.byTool]
          .map(([tool, intervals]) => ({
            tool,
            hours:
              filterDailyHours(dailyHours(intervals, start, endExclusive, timeZone), dayType).reduce(
                (sum, d) => sum + d.workedTimeMs,
                0,
              ) / 3_600_000,
          }))
          .filter((t) => t.hours > 0)
          .sort((a, b) => b.hours - a.hours || a.tool.localeCompare(b.tool))
      : undefined;

    return c.json({
      totalHours: periodSummary.totalWorkedTimeMs / 3_600_000,
      activeDayCount: periodSummary.activeDayCount,
      rangeDayCount: days,
      averageHoursPerActiveDay: periodSummary.averageWorkedTimePerActiveDayMs / 3_600_000,
      longestSessionMinutes: periodSummary.longestSessionMs / 60_000,
      daily: daily.map((d, i) => ({
        date: d.date,
        hours: d.workedTimeMs / 3_600_000,
        ...(aiDaily ? { aiHours: (aiDaily[i]?.workedTimeMs ?? 0) / 3_600_000 } : {}),
      })),
      ...(aiDaily && aiByTool
        ? { aiHours: aiDaily.reduce((sum, d) => sum + d.workedTimeMs, 0) / 3_600_000, aiByTool }
        : {}),
    });
  });

  app.get("/api/stats/sessions", async (c) => {
    const deviceId = await resolveDeviceIdFilter(c, deps.devices);
    if (deviceId instanceof Response) return deviceId;
    const dayType = parseDayType(c);
    if (dayType instanceof Response) return dayType;
    const workType = parseWorkType(c);
    if (workType instanceof Response) return workType;
    const aiRequest = await parseAiRequest(c, deps.projects);
    if (aiRequest instanceof Response) return aiRequest;

    const days = parseDaysParam(c);
    if (days instanceof Response) return days;

    const endParam = c.req.query("end");
    if (endParam !== undefined && !isValidDateKey(endParam)) {
      return c.json({ error: "end must be a valid yyyy-MM-dd date" }, 400);
    }
    const endExclusive = endParam ?? isoDateKey(addOneDay(new Date(now())));
    const start = addDays(endExclusive, -days);

    const sessions = await getAttributedSessionsInRange(
      deps.devices,
      deps.events,
      Date.parse(start + "T00:00:00Z"),
      Date.parse(endExclusive + "T00:00:00Z"),
      timeZone,
      workType,
      deviceId,
      aiRequest.options,
    );

    // Each session is split into per-day clock-time chunks (reusing the same
    // midnight-clipping logic as the timeline chart), so a session spanning
    // midnight shows up as one row per day it touches — see D4 in
    // docs/IMPLEMENTATION_NOTES.md.
    const segments = filterDailySegments(dailySegmentsWithSource(sessions, start, endExclusive, timeZone), dayType);
    // With ?aiOverlay=true each row also says how many of its minutes were
    // spent in an AI tool (`aiMinutes`).
    const overlay = overlayOf(aiRequest);
    const aiByDate = overlay
      ? new Map(dailySegments(overlay.total, start, endExclusive, timeZone).map((d) => [d.date, d.segments]))
      : undefined;
    const rows = segments.flatMap((day) =>
      day.segments.map((s) => ({
        date: day.date,
        start: minutesToHHmm(s.startMinutes),
        end: minutesToHHmm(s.endMinutes),
        durationMinutes: s.endMinutes - s.startMinutes,
        deviceIds: s.deviceIds,
        ...(aiByDate
          ? {
              aiMinutes: (aiByDate.get(day.date) ?? []).reduce(
                (sum, a) =>
                  sum + Math.max(0, Math.min(a.endMinutes, s.endMinutes) - Math.max(a.startMinutes, s.startMinutes)),
                0,
              ),
            }
          : {}),
      })),
    );
    rows.sort((a, b) => (a.date === b.date ? b.start.localeCompare(a.start) : b.date.localeCompare(a.date)));

    return c.json(rows);
  });

  app.get("/api/stats/live", async (c) => {
    const deviceId = await resolveDeviceIdFilter(c, deps.devices);
    if (deviceId instanceof Response) return deviceId;
    // With ?aiOverlay=true the answer also names the AI tool of the latest
    // event while a session is running (one indexed LIMIT 1 query, only then).
    const aiOverlay = parseBooleanParam(c, "aiOverlay");
    if (aiOverlay instanceof Response) return aiOverlay;

    const nowMs = now();
    const todayKey = isoDateKey(new Date(nowMs));
    // Buffer well past any device's idle threshold so the session that's
    // potentially still running is fully captured.
    const bufferedStart = Date.parse(addDays(todayKey, -1) + "T00:00:00Z");

    // Attributed (not just merged) so we can report which device(s) are
    // behind the currently-running session — the same mechanism the Timeline
    // chart uses (see getAttributedSessionsInRange), applied to the live
    // range instead of a historical one. mergeSessionsWithDeviceIds slices
    // at every point the active device set changes, so its intervals are
    // finer-grained than the coarse merged session liveView reasons about —
    // feeding them to liveView directly would misattribute the session's
    // start (and thus its duration) to whichever device happened to be last
    // active, not the device(s) that started it. So liveView still gets the
    // coarse merge; activeDeviceIds is the union of every attributed
    // interval overlapping that last merged session.
    const attributedSessions = await getAttributedSessionsInRange(
      deps.devices,
      deps.events,
      bufferedStart,
      nowMs + 1,
      timeZone,
      "all",
      deviceId,
    );
    const sessions = mergeSessions([attributedSessions.map(({ start, end }) => ({ start, end }))]);

    const allDevices = await deps.devices.list();
    const relevantDevices = deviceId ? allDevices.filter((d) => d.id === deviceId) : allDevices;
    const maxIdleThresholdMs = Math.max(30 * 60_000, ...relevantDevices.map((d) => d.idleThresholdMinutes * 60_000));

    const live = liveView(sessions, nowMs, maxIdleThresholdMs, timeZone);
    const lastSession = sessions[sessions.length - 1];
    const activeDeviceIds =
      live.isActive && lastSession
        ? [
            ...new Set(
              attributedSessions
                .filter((s) => s.start < lastSession.end && s.end > lastSession.start)
                .flatMap((s) => s.deviceIds),
            ),
          ].sort()
        : [];

    const aiTool = aiOverlay && live.isActive ? ((await deps.events.getLatestEvent(deviceId))?.aiTool ?? null) : null;

    return c.json({
      isActive: live.isActive,
      todaySeconds: live.todayWorkedTimeMs / 1000,
      currentSessionSeconds: live.currentSessionMs / 1000,
      activeDeviceIds,
      ...(aiOverlay ? { aiTool } : {}),
    });
  });

  app.get("/api/stats/first-activity", async (c) => {
    const deviceId = await resolveDeviceIdFilter(c, deps.devices);
    if (deviceId instanceof Response) return deviceId;

    const firstMs = await deps.events.getFirstEventTimestamp(deviceId);
    return c.json({ date: firstMs === null ? null : isoDateKey(new Date(firstMs)) });
  });

  // ---------- Settings (global, dashboard-display only) ----------

  app.get("/api/settings", async (c) => {
    const settings = await deps.settings.get();
    return c.json(settings);
  });

  app.put("/api/settings", async (c) => {
    const body = await c.req
      .json<{
        coreHoursStart?: string;
        coreHoursEnd?: string;
        deviceStaleThresholdHours?: number;
        weeklyTargetHours?: number;
        balanceWindowWeeks?: number;
        balanceStartDate?: string | null;
      }>()
      .catch(() => ({
        coreHoursStart: undefined,
        coreHoursEnd: undefined,
        deviceStaleThresholdHours: undefined,
        weeklyTargetHours: undefined,
        balanceWindowWeeks: undefined,
        balanceStartDate: undefined,
      }));
    const timePattern = /^([01]\d|2[0-3]):[0-5]\d$/;

    if (!body.coreHoursStart || !timePattern.test(body.coreHoursStart)) {
      return c.json({ error: "coreHoursStart must be HH:mm" }, 400);
    }
    if (!body.coreHoursEnd || !timePattern.test(body.coreHoursEnd)) {
      return c.json({ error: "coreHoursEnd must be HH:mm" }, 400);
    }
    if (body.coreHoursEnd <= body.coreHoursStart) {
      return c.json({ error: "coreHoursEnd must be strictly after coreHoursStart" }, 400);
    }
    if (!Number.isFinite(body.deviceStaleThresholdHours) || (body.deviceStaleThresholdHours as number) <= 0) {
      return c.json({ error: "deviceStaleThresholdHours must be a positive number" }, 400);
    }
    if (!Number.isFinite(body.weeklyTargetHours) || (body.weeklyTargetHours as number) <= 0 || (body.weeklyTargetHours as number) > 168) {
      return c.json({ error: "weeklyTargetHours must be a positive number of at most 168" }, 400);
    }
    if (!Number.isInteger(body.balanceWindowWeeks) || (body.balanceWindowWeeks as number) <= 0 || (body.balanceWindowWeeks as number) > 52) {
      return c.json({ error: "balanceWindowWeeks must be a positive integer of at most 52" }, 400);
    }
    // Optional: omitted keeps the stored value (so a client that predates the
    // field can't silently clear it), null clears it.
    let balanceStartDate: string | null;
    if (body.balanceStartDate === undefined) {
      balanceStartDate = (await deps.settings.get()).balanceStartDate;
    } else if (body.balanceStartDate === null) {
      balanceStartDate = null;
    } else if (typeof body.balanceStartDate === "string" && isValidDateKey(body.balanceStartDate)) {
      balanceStartDate = body.balanceStartDate;
    } else {
      return c.json({ error: "balanceStartDate must be a yyyy-MM-dd date or null" }, 400);
    }

    const saved = await deps.settings.save({
      coreHoursStart: body.coreHoursStart,
      coreHoursEnd: body.coreHoursEnd,
      deviceStaleThresholdHours: body.deviceStaleThresholdHours as number,
      weeklyTargetHours: body.weeklyTargetHours as number,
      balanceWindowWeeks: body.balanceWindowWeeks as number,
      balanceStartDate,
    });
    return c.json(saved);
  });

  // Which apps count as AI tools. Edited in the dashboard; trackers fetch it
  // from `GET /api/tracker/ai-config` and match it locally.
  app.get("/api/settings/ai-tracking", async (c) => c.json(await deps.settings.getAiTracking()));

  app.put("/api/settings/ai-tracking", async (c) => {
    const body = await c.req.json<unknown>().catch(() => null);
    const config = parseAiTrackingConfig(body);
    if (typeof config === "string") return c.json({ error: config }, 400);
    return c.json(await deps.settings.saveAiTracking(config));
  });

  // ---------- Devices (admin UI) ----------

  app.get("/api/devices", async (c) => {
    const devices = await deps.devices.list();
    return c.json(
      devices.map((d) => ({
        id: d.id,
        name: d.name,
        platform: d.platform,
        idleThresholdMinutes: d.idleThresholdMinutes,
        pollIntervalSeconds: d.pollIntervalSeconds,
        trackingMode: d.trackingMode,
        lastSeenAt: d.lastSeenAt ? new Date(d.lastSeenAt).toISOString() : null,
        revoked: d.revokedAt !== null,
      })),
    );
  });

  app.post("/api/devices", async (c) => {
    const body = await c.req
      .json<{ name?: string; platform?: string }>()
      .catch(() => ({ name: undefined, platform: undefined }));
    const name = body.name?.trim();
    if (!name || name.length > MAX_DEVICE_NAME_LENGTH || (body.platform !== "windows" && body.platform !== "mac")) {
      return c.json(
        { error: `name (1-${MAX_DEVICE_NAME_LENGTH} chars) and platform ('windows' | 'mac') are required` },
        400,
      );
    }

    const rawApiKey = generateApiKey();
    const device = await deps.devices.create({
      name,
      platform: body.platform,
      apiKeyHash: hashApiKey(rawApiKey),
    });

    return c.json({ id: device.id, name: device.name, platform: device.platform, apiKey: rawApiKey });
  });

  // Per-device idle threshold / poll interval — the per-source settings
  // requested for this rewrite; see docs/IMPLEMENTATION_NOTES.md. trackingMode
  // is the work/leisure classification override (dimension 2) — see
  // docs/API_CONTRACT.md.
  app.patch("/api/devices/:id", async (c) => {
    const id = c.req.param("id");
    if (!isUuid(id)) return c.json({ error: "Device not found" }, 404);

    const body = await c.req
      .json<{ idleThresholdMinutes?: number; pollIntervalSeconds?: number; trackingMode?: TrackingMode }>()
      .catch(() => ({ idleThresholdMinutes: undefined, pollIntervalSeconds: undefined, trackingMode: undefined }));

    if (body.idleThresholdMinutes !== undefined && body.idleThresholdMinutes <= 0) {
      return c.json({ error: "idleThresholdMinutes must be > 0" }, 400);
    }
    if (body.pollIntervalSeconds !== undefined && body.pollIntervalSeconds <= 0) {
      return c.json({ error: "pollIntervalSeconds must be > 0" }, 400);
    }
    if (body.trackingMode !== undefined && !TRACKING_MODE_VALUES.includes(body.trackingMode)) {
      return c.json({ error: `trackingMode must be one of: ${TRACKING_MODE_VALUES.join(", ")}` }, 400);
    }

    // trackingMode goes through setTrackingMode, which also records the
    // change in the device's tracking-mode history — effective from now, so
    // it never reclassifies time that was already tracked.
    const { trackingMode, ...settings } = body;
    let updated = null;
    if (settings.idleThresholdMinutes !== undefined || settings.pollIntervalSeconds !== undefined || trackingMode === undefined) {
      updated = await deps.devices.updateSettings(id, settings);
      if (!updated) return c.json({ error: "Device not found" }, 404);
    }
    if (trackingMode !== undefined) {
      updated = await deps.devices.setTrackingMode(id, trackingMode, now());
      if (!updated) return c.json({ error: "Device not found" }, 404);
    }
    if (!updated) return c.json({ error: "Device not found" }, 404);

    return c.json({
      id: updated.id,
      name: updated.name,
      platform: updated.platform,
      idleThresholdMinutes: updated.idleThresholdMinutes,
      pollIntervalSeconds: updated.pollIntervalSeconds,
      trackingMode: updated.trackingMode,
    });
  });

  // Undoes an accidental revoke. Works because revoking only sets
  // `revoked_at` and never touches `api_key_hash` — so the device's
  // existing API key resumes working immediately and the tracker needs no
  // reconfiguration. Only a permanent delete is irreversible.
  app.post("/api/devices/:id/restore", async (c) => {
    const id = c.req.param("id");
    if (!isUuid(id)) return c.json({ error: "Device not found" }, 404);

    const restored = await deps.devices.restore(id);
    if (!restored) {
      const device = await deps.devices.getById(id);
      if (!device) return c.json({ error: "Device not found" }, 404);
      return c.json({ error: "Device is not revoked" }, 400);
    }

    return c.body(null, 204);
  });

  // `?permanent=true` hard-deletes the device row instead of soft-revoking
  // it. Only allowed once the device is already revoked (a safety gate — a
  // device actively sending data can't just vanish) and reversible up until
  // that point: revoke first, actually delete only if you're sure. Its
  // historical events survive (orphaned, not deleted) — see
  // `orphanEventsForDevice`/`getOrphanedEventsInRange`.
  app.delete("/api/devices/:id", async (c) => {
    const id = c.req.param("id");
    if (!isUuid(id)) return c.json({ error: "Device not found" }, 404);

    if (c.req.query("permanent") !== "true") {
      const revoked = await deps.devices.revoke(id, now());
      if (!revoked) return c.json({ error: "Device not found" }, 404);
      return c.body(null, 204);
    }

    const device = await deps.devices.getById(id);
    if (!device) return c.json({ error: "Device not found" }, 404);
    if (device.revokedAt === null) {
      return c.json({ error: "Device must be revoked before it can be permanently deleted" }, 400);
    }

    await deps.events.orphanEventsForDevice(id);
    const deleted = await deps.devices.delete(id);
    if (!deleted) return c.json({ error: "Device not found" }, 404);
    return c.body(null, 204);
  });

  // ---------- Projects (docs/PLAN_PROJECT_TRACKING.md) ----------
  //
  // A sub-level of work time, maintained here and fetched by the trackers
  // from `GET /api/tracker/projects`. Archived rather than deleted; a hard
  // delete is only possible once archived and turns the project's events
  // into "no project". The default project has a history like the tracking
  // mode, so changing it never moves past time.

  const listProjectsResponse = async (includeArchived: boolean) => {
    const [projects, defaultProjectId] = await Promise.all([
      deps.projects.list(includeArchived),
      deps.projects.getDefaultProjectId(),
    ]);
    return { projects: projects.map((p) => projectResponse(p, defaultProjectId)), defaultProjectId };
  };

  /** Whether another active project already uses `name` (case-insensitive). */
  const isProjectNameTaken = async (name: string, exceptId?: string) =>
    (await deps.projects.list(false)).some((p) => p.id !== exceptId && p.name.toLowerCase() === name.toLowerCase());

  const nameError = `name must be 1-${PROJECT_NAME_MAX_LENGTH} characters without control characters`;

  app.get("/api/projects", async (c) => {
    const includeArchived = parseBooleanParam(c, "includeArchived");
    if (includeArchived instanceof Response) return includeArchived;
    return c.json(await listProjectsResponse(includeArchived));
  });

  app.post("/api/projects", async (c) => {
    const body = await c.req.json<{ name?: unknown; color?: unknown }>().catch(() => ({ name: undefined, color: undefined }));
    const name = normalizeProjectName(body.name);
    if (name === null) return c.json({ error: nameError }, 400);
    const color = normalizeProjectColor(body.color);
    if (color === null) return c.json({ error: "color must be #rrggbb" }, 400);
    if (await isProjectNameTaken(name)) return c.json({ error: `A project named ${name} already exists` }, 409);

    const created = await deps.projects.create({ name, color });
    return c.json(projectResponse(created, await deps.projects.getDefaultProjectId()), 201);
  });

  // Must be registered before "/api/projects/:id", which would otherwise take "default" as an id.
  app.put("/api/projects/default", async (c) => {
    const body = await c.req.json<{ projectId?: unknown }>().catch(() => ({ projectId: undefined }));
    if (body.projectId !== null) {
      if (!isProjectId(body.projectId)) return c.json({ error: "projectId must be a project id or null" }, 400);
      const project = await deps.projects.getById(body.projectId);
      if (!project) return c.json({ error: "Unknown project" }, 400);
      if (project.archivedAt !== null) return c.json({ error: "An archived project can't be the default" }, 400);
    }
    await deps.projects.setDefaultProject(body.projectId === null ? null : body.projectId.toLowerCase(), now());
    return c.json(await listProjectsResponse(false));
  });

  app.patch("/api/projects/:id", async (c) => {
    const id = c.req.param("id");
    if (!isProjectId(id)) return c.json({ error: "Project not found" }, 404);
    const existing = await deps.projects.getById(id);
    if (!existing) return c.json({ error: "Project not found" }, 404);

    const body = await c.req
      .json<{ name?: unknown; color?: unknown; sortOrder?: unknown; archived?: unknown }>()
      .catch(() => null);
    if (body === null || typeof body !== "object") return c.json({ error: "Invalid body" }, 400);

    const update: ProjectUpdate = {};
    if (body.name !== undefined) {
      const name = normalizeProjectName(body.name);
      if (name === null) return c.json({ error: nameError }, 400);
      update.name = name;
    }
    if (body.color !== undefined) {
      const color = normalizeProjectColor(body.color);
      if (color === null) return c.json({ error: "color must be #rrggbb" }, 400);
      update.color = color;
    }
    if (body.sortOrder !== undefined) {
      if (!Number.isInteger(body.sortOrder)) return c.json({ error: "sortOrder must be an integer" }, 400);
      update.sortOrder = body.sortOrder as number;
    }
    if (body.archived !== undefined) {
      if (typeof body.archived !== "boolean") return c.json({ error: "archived must be true or false" }, 400);
      if (body.archived !== (existing.archivedAt !== null)) update.archivedAt = body.archived ? now() : null;
    }

    // The name must be unique among the projects that will be active afterwards.
    const willBeActive = update.archivedAt === undefined ? existing.archivedAt === null : update.archivedAt === null;
    const finalName = update.name ?? existing.name;
    if (willBeActive && (update.name !== undefined || update.archivedAt === null) && (await isProjectNameTaken(finalName, id))) {
      return c.json({ error: `A project named ${finalName} already exists` }, 409);
    }

    const updated = await deps.projects.update(id, update);
    if (!updated) return c.json({ error: "Project not found" }, 404);
    // An archived project can't stay the default: from now on there is none.
    if (update.archivedAt !== undefined && update.archivedAt !== null && (await deps.projects.getDefaultProjectId()) === id) {
      await deps.projects.setDefaultProject(null, now());
    }
    return c.json(projectResponse(updated, await deps.projects.getDefaultProjectId()));
  });

  app.delete("/api/projects/:id", async (c) => {
    const id = c.req.param("id");
    if (!isProjectId(id)) return c.json({ error: "Project not found" }, 404);
    const project = await deps.projects.getById(id);
    if (!project) return c.json({ error: "Project not found" }, 404);
    if (project.archivedAt === null) {
      return c.json({ error: "Project must be archived before it can be permanently deleted" }, 409);
    }
    await deps.events.detachProject(id);
    await deps.projects.delete(id);
    return c.body(null, 204);
  });

  // ---------- Event ingestion (trackers) ----------

  app.post("/api/events", async (c) => {
    const device = c.get("device");

    const body = await c.req
      .json<{
        timestamp?: string;
        timestamps?: string[];
        workType?: WorkType | null;
        aiTools?: (string | null)[];
        project?: unknown;
      }>()
      .catch(() => ({ timestamp: undefined, timestamps: undefined, workType: undefined, aiTools: undefined, project: undefined }));
    const raw = body.timestamps ?? (body.timestamp ? [body.timestamp] : []);

    // The work type the tracker had selected when it captured this batch;
    // missing/null means "as defined on the server" (the device's tracking
    // mode decides), which is also what trackers before v1.30 imply.
    const workType = body.workType ?? null;
    if (workType !== null && !WORK_TYPE_VALUES.includes(workType)) {
      return c.json({ error: `workType must be one of: ${WORK_TYPE_VALUES.join(", ")}, or null` }, 400);
    }

    // The project the tracker had selected for this batch (v1.50); missing
    // means "follow the default", which is what older trackers imply.
    let projectChoice = parseProjectChoice(body.project);
    if (projectChoice !== null && typeof projectChoice === "object") return c.json({ error: projectChoice.error }, 400);

    if (raw.length > MAX_EVENTS_PER_REQUEST) {
      return c.json({ error: `At most ${MAX_EVENTS_PER_REQUEST} timestamps per request` }, 400);
    }

    // The AI tool the tracker stamped on each event (v1.35), parallel to
    // `timestamps`: a tool name or null. Missing means none for all, which is
    // what trackers that don't report it imply.
    let aiTools: (string | null)[] = raw.map(() => null);
    if (body.aiTools !== undefined && body.aiTools !== null) {
      if (!Array.isArray(body.aiTools) || body.aiTools.length !== raw.length) {
        return c.json({ error: "aiTools must be a list with one entry per timestamp" }, 400);
      }
      const names = body.aiTools.map((t) => (t === null ? null : normalizeAiToolName(t)));
      if (names.some((name, i) => name === null && body.aiTools![i] !== null)) {
        return c.json({ error: "aiTools entries must be null or a 1-40 character name" }, 400);
      }
      aiTools = names;
    }

    // Invalid timestamps are skipped, together with their AI tool entry.
    const parsed: number[] = [];
    const parsedAiTools: (string | null)[] = [];
    raw.forEach((t, i) => {
      const ms = Date.parse(t);
      if (!Number.isFinite(ms)) return;
      parsed.push(ms);
      parsedAiTools.push(aiTools[i] ?? null);
    });

    if (parsed.length === 0) {
      return c.json({ error: "No valid timestamps provided" }, 400);
    }

    // An unknown project id can only come from a project deleted while the
    // events sat in the tracker's queue. Rejecting the batch would make the
    // tracker drop it and lose the time, so it's stored as "no project",
    // which is what deleting a project means anyway.
    if (projectChoice !== null && projectChoice !== NO_PROJECT && !(await deps.projects.getById(projectChoice))) {
      projectChoice = NO_PROJECT;
    }

    await deps.events.insertEvents(device.id, parsed, workType, parsedAiTools, projectChoice);
    await deps.devices.touchLastSeen(device.id, now());

    // The device's current tracking mode rides along on every accepted
    // batch, so trackers learn about a change made in the dashboard within
    // one flush interval without polling for it — the device row is already
    // loaded for authentication, so this costs no extra query.
    // `acceptsWorkType` / `acceptsAiTools` tell a tracker that its `workType`
    // / `aiTools` were stored; a server before v1.30 / v1.35 silently ignores
    // the field and omits the flag.
    // `acceptsProject` (v1.50) is the same for `project`, and the current
    // default project rides along so the tracker's "(default)" label follows
    // the dashboard without polling.
    return c.json(
      {
        trackingMode: device.trackingMode,
        acceptsWorkType: true,
        acceptsAiTools: true,
        acceptsProject: true,
        defaultProjectId: await deps.projects.getDefaultProjectId(),
      },
      201,
    );
  });

  // ---------- Tracker self-service (device API key) ----------
  //
  // A tracker may read and switch its *own* tracking mode — nothing else, and
  // no other device (there is no device id parameter at all). A switch
  // takes effect from the time it's received, exactly like the dashboard's
  // PATCH /api/devices/:id; trackers don't queue switches while offline.

  const trackingModeResponse = async (c: Context, device: Device) => {
    const current = await deps.devices.getCurrentTrackingModeChange(device.id);
    return c.json({
      trackingMode: device.trackingMode,
      effectiveFrom: current ? new Date(current.effectiveFrom).toISOString() : null,
    });
  };

  app.get("/api/tracker/mode", async (c) => trackingModeResponse(c, c.get("device")));

  // The AI tool list the tracker matches the frontmost app against (read-only
  // here; the dashboard edits it at `/api/settings/ai-tracking`).
  app.get("/api/tracker/ai-config", async (c) => c.json(await deps.settings.getAiTracking()));

  // The active projects and the default, for the tracker's menu (read-only;
  // the dashboard edits them at `/api/projects`).
  app.get("/api/tracker/projects", async (c) => {
    const { projects, defaultProjectId } = await listProjectsResponse(false);
    return c.json({
      projects: projects.map(({ id, name, color }) => ({ id, name, color })),
      defaultProjectId,
    });
  });

  // The tracker's "add the frontmost app as AI tool" menu item: a deliberate,
  // user-initiated way to put an app on the list without looking up its bundle
  // id. It can only add (never edit or remove), the dashboard keeps the rest.
  app.post("/api/tracker/ai-apps", async (c) => {
    const body = await c.req.json<{ name?: unknown; bundleId?: unknown }>().catch(() => ({ name: undefined, bundleId: undefined }));
    const current = await deps.settings.getAiTracking();
    const updated = addAppToConfig(current, body.name, body.bundleId);
    if (typeof updated === "string") {
      return c.json({ error: updated }, updated.includes("already listed as") ? 409 : 400);
    }
    return c.json(updated === current ? updated : await deps.settings.saveAiTracking(updated));
  });

  app.put("/api/tracker/mode", async (c) => {
    const body = await c.req.json<{ trackingMode?: TrackingMode }>().catch(() => ({ trackingMode: undefined }));
    if (body.trackingMode === undefined || !TRACKING_MODE_VALUES.includes(body.trackingMode)) {
      return c.json({ error: `trackingMode must be one of: ${TRACKING_MODE_VALUES.join(", ")}` }, 400);
    }

    const updated = await deps.devices.setTrackingMode(c.get("device").id, body.trackingMode, now());
    if (!updated) return c.json({ error: "Invalid or revoked API key" }, 401); // deleted meanwhile
    return trackingModeResponse(c, updated);
  });

  // Normalizes any handler failure we didn't already catch (e.g. a
  // repository/DB error) to a generic JSON 500 instead of Hono's default
  // HTML error page, and logs it server-side for diagnosis.
  app.onError((err, c) => {
    console.error("Unhandled error:", err);
    return c.json({ error: "Internal server error" }, 500);
  });

  return app;
}

function addOneDay(d: Date): Date {
  return new Date(d.getTime() + 86_400_000);
}

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Rejects malformed device IDs before they reach Postgres, which otherwise throws on invalid uuid syntax. */
function isUuid(value: string): boolean {
  return UUID_PATTERN.test(value);
}
