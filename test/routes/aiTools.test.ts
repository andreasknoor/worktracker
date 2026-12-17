import { beforeEach, describe, expect, it } from "vitest";
import type { Hono } from "hono";
import { createApp } from "../../src/server/app.js";
import {
  InMemoryActivityEventsRepository,
  InMemoryDevicesRepository,
  InMemoryProjectsRepository,
  InMemorySettingsRepository,
} from "../../src/server/repositories/memoryRepositories.js";
import { DEFAULT_AI_TRACKING_CONFIG } from "../../src/server/aiTrackingConfig.js";

// The AI-tool dimension (docs/PLAN_AI_TOOL_TRACKING.md): ingestion of the
// per-event `aiTools` stamp, the `?aiOverlay=` / `?aiOnly=` switches on the
// stats endpoints, and the dashboard-maintained AI tool list.

process.env.DASHBOARD_PASSWORD = "test-password";
process.env.DASHBOARD_SESSION_SECRET = "test-session-secret";
process.env.APP_TIME_ZONE = "UTC";

const SEC = 1000;
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const monday = Date.UTC(2026, 2, 9); // 2026-03-09, a Monday: "auto" counts it as work

interface Ctx {
  app: Hono;
  devices: InMemoryDevicesRepository;
  events: InMemoryActivityEventsRepository;
  cookie: string;
  clock: { nowMs: number };
}

async function setUp(): Promise<Ctx> {
  const clock = { nowMs: Date.UTC(2026, 2, 1) }; // before the events, so the device's mode history predates them
  const now = () => clock.nowMs;
  const devices = new InMemoryDevicesRepository(now);
  const events = new InMemoryActivityEventsRepository();
  const app = createApp({ devices, events, settings: new InMemorySettingsRepository(), projects: new InMemoryProjectsRepository(), now });
  const login = await app.request("/api/auth/login", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ password: "test-password" }),
  });
  return { app, devices, events, cookie: login.headers.get("set-cookie")!.split(";")[0]!, clock };
}

const get = (ctx: Ctx, path: string) => ctx.app.request(path, { headers: { Cookie: ctx.cookie } });

function asDashboard(ctx: Ctx, path: string, method: string, body?: unknown) {
  return ctx.app.request(path, {
    method,
    headers: { "Content-Type": "application/json", Cookie: ctx.cookie },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

async function createDevice(ctx: Ctx, name = "Mac"): Promise<{ id: string; apiKey: string }> {
  const response = await asDashboard(ctx, "/api/devices", "POST", { name, platform: "mac" });
  return response.json();
}

function postEvents(ctx: Ctx, apiKey: string, body: unknown) {
  return ctx.app.request("/api/events", {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${apiKey}` },
    body: JSON.stringify(body),
  });
}

/**
 * One device, one hour of activity from 09:00 to 10:00 UTC on `monday`, an
 * event every 30 s. Between 09:20 and 09:40 (inclusive) the events are
 * stamped "Claude Code", between 09:50 and 09:55 "ChatGPT".
 *
 * Expected AI time: Claude Code [09:19:30, 09:40:00] = 20.5 min, ChatGPT
 * [09:49:30, 09:55:00] = 5.5 min, together 26 min of the 60.
 */
async function seedHour(ctx: Ctx, deviceId: string, base = monday + 9 * HOUR): Promise<void> {
  const timestamps: number[] = [];
  const tools: (string | null)[] = [];
  for (let offset = 0; offset <= HOUR; offset += 30 * SEC) {
    timestamps.push(base + offset);
    if (offset >= 20 * MINUTE && offset <= 40 * MINUTE) tools.push("Claude Code");
    else if (offset >= 50 * MINUTE && offset <= 55 * MINUTE) tools.push("ChatGPT");
    else tools.push(null);
  }
  await ctx.events.insertEvents(deviceId, timestamps, null, tools);
}

const CLAUDE_CODE_HOURS = 20.5 / 60;
const CHATGPT_HOURS = 5.5 / 60;
const AI_HOURS = CLAUDE_CODE_HOURS + CHATGPT_HOURS;

describe("POST /api/events: aiTools", () => {
  let ctx: Ctx;
  beforeEach(async () => {
    ctx = await setUp();
  });

  it("stores the AI tool per event and acknowledges that it understands the field", async () => {
    const device = await createDevice(ctx);
    const timestamps = [0, 30 * SEC, 60 * SEC].map((o) => new Date(monday + 9 * HOUR + o).toISOString());
    const response = await postEvents(ctx, device.apiKey, { timestamps, aiTools: ["Claude Code", null, "  ChatGPT  "] });
    expect(response.status).toBe(201);
    expect((await response.json()).acceptsAiTools).toBe(true);

    const stored = await ctx.events.getStampedEventsInRangeForDevice(device.id, 0, Number.MAX_SAFE_INTEGER);
    expect(stored.map((e) => e.aiTool)).toEqual(["Claude Code", null, "ChatGPT"]);
  });

  it("treats a missing aiTools as no tool for every event (old trackers)", async () => {
    const device = await createDevice(ctx);
    const response = await postEvents(ctx, device.apiKey, { timestamps: [new Date(monday).toISOString()] });
    expect(response.status).toBe(201);
    const stored = await ctx.events.getStampedEventsInRangeForDevice(device.id, 0, Number.MAX_SAFE_INTEGER);
    expect(stored.map((e) => e.aiTool)).toEqual([null]);
  });

  it("keeps tools aligned with their timestamps when an invalid timestamp is skipped", async () => {
    const device = await createDevice(ctx);
    const good = new Date(monday).toISOString();
    const response = await postEvents(ctx, device.apiKey, {
      timestamps: ["not a date", good],
      aiTools: ["Wrong", "Right"],
    });
    expect(response.status).toBe(201);
    const stored = await ctx.events.getStampedEventsInRangeForDevice(device.id, 0, Number.MAX_SAFE_INTEGER);
    expect(stored.map((e) => e.aiTool)).toEqual(["Right"]);
  });

  it.each([
    ["a different length than timestamps", { aiTools: ["A", "B"] }],
    ["not a list", { aiTools: "Claude Code" }],
    ["an empty name", { aiTools: [""] }],
    ["a blank name", { aiTools: ["   "] }],
    ["a name over 40 characters", { aiTools: ["x".repeat(41)] }],
    ["a name with a control character", { aiTools: ["bad\nname"] }],
    ["a non-string entry", { aiTools: [42] }],
  ])("rejects aiTools with %s", async (_label, extra) => {
    const device = await createDevice(ctx);
    const response = await postEvents(ctx, device.apiKey, { timestamps: [new Date(monday).toISOString()], ...extra });
    expect(response.status).toBe(400);
    expect(await ctx.events.getFirstEventTimestamp()).toBeNull();
  });
});

describe("AI overlay and filter on the stats endpoints", () => {
  let ctx: Ctx;
  let deviceId: string;
  beforeEach(async () => {
    ctx = await setUp();
    deviceId = (await createDevice(ctx)).id;
    await seedHour(ctx, deviceId);
  });

  it("adds nothing without the switches", async () => {
    const week = await (await get(ctx, "/api/stats/week?start=2026-03-09")).json();
    expect(week.days[0]).not.toHaveProperty("aiHours");
    const summary = await (await get(ctx, "/api/stats/summary?days=7&end=2026-03-16")).json();
    expect(summary).not.toHaveProperty("aiHours");
    expect(summary).not.toHaveProperty("aiByTool");
    const timeline = await (await get(ctx, "/api/stats/week-timeline?start=2026-03-09")).json();
    expect(timeline.days[0]).not.toHaveProperty("aiSegments");
    const rows = await (await get(ctx, "/api/stats/sessions?days=7&end=2026-03-16")).json();
    expect(rows[0]).not.toHaveProperty("aiMinutes");
  });

  it("week: aiOverlay reports the AI part of the day and leaves the total alone", async () => {
    const week = await (await get(ctx, "/api/stats/week?start=2026-03-09&aiOverlay=true")).json();
    const monday0 = week.days[0];
    expect(monday0.hours).toBeCloseTo(1, 5);
    expect(monday0.aiHours).toBeCloseTo(AI_HOURS, 5);
    expect(week.days[1].aiHours).toBe(0);
  });

  it("weeks and month carry aiHours too", async () => {
    const weeks = await (await get(ctx, "/api/stats/weeks?start=2026-03-09&count=2&aiOverlay=true")).json();
    expect(weeks.weeks[0].days[0].aiHours).toBeCloseTo(AI_HOURS, 5);
    expect(weeks.weeks[1].days[0].aiHours).toBe(0);
    const month = await (await get(ctx, "/api/stats/month?month=2026-03-01&aiOverlay=true")).json();
    expect(month.days[8].aiHours).toBeCloseTo(AI_HOURS, 5); // 2026-03-09
  });

  it("week: aiOnly restricts the time to AI time", async () => {
    const week = await (await get(ctx, "/api/stats/week?start=2026-03-09&aiOnly=true")).json();
    expect(week.days[0].hours).toBeCloseTo(AI_HOURS, 5);
    expect(week.days[0].workHours).toBeCloseTo(AI_HOURS, 5);
  });

  it("aiOnly together with aiOverlay: everything left is AI time", async () => {
    const week = await (await get(ctx, "/api/stats/week?start=2026-03-09&aiOnly=true&aiOverlay=true")).json();
    expect(week.days[0].hours).toBeCloseTo(AI_HOURS, 5);
    expect(week.days[0].aiHours).toBeCloseTo(AI_HOURS, 5);
  });

  it("summary: AI hours in total and per tool, biggest first", async () => {
    const summary = await (await get(ctx, "/api/stats/summary?days=7&end=2026-03-16&aiOverlay=true")).json();
    expect(summary.totalHours).toBeCloseTo(1, 5);
    expect(summary.aiHours).toBeCloseTo(AI_HOURS, 5);
    expect(summary.aiByTool.map((t: { tool: string }) => t.tool)).toEqual(["Claude Code", "ChatGPT"]);
    expect(summary.aiByTool[0].hours).toBeCloseTo(CLAUDE_CODE_HOURS, 5);
    expect(summary.aiByTool[1].hours).toBeCloseTo(CHATGPT_HOURS, 5);
    expect(summary.daily.find((d: { date: string }) => d.date === "2026-03-09").aiHours).toBeCloseTo(AI_HOURS, 5);
  });

  it("summary: aiOnly turns the totals into AI totals", async () => {
    const summary = await (await get(ctx, "/api/stats/summary?days=7&end=2026-03-16&aiOnly=true")).json();
    expect(summary.totalHours).toBeCloseTo(AI_HOURS, 5);
    expect(summary.activeDayCount).toBe(1);
    // The longest AI stretch is the Claude Code one, not the hour.
    expect(summary.longestSessionMinutes).toBeCloseTo(20.5, 5);
  });

  it("week-timeline: aiSegments name the tools in use", async () => {
    const timeline = await (await get(ctx, "/api/stats/week-timeline?start=2026-03-09&aiOverlay=true")).json();
    const day = timeline.days[0];
    expect(day.segments).toHaveLength(1); // the whole hour, unchanged
    expect(day.aiSegments).toEqual([
      { startMinutes: 9 * 60 + 19.5, endMinutes: 9 * 60 + 40, tools: ["Claude Code"] },
      { startMinutes: 9 * 60 + 49.5, endMinutes: 9 * 60 + 55, tools: ["ChatGPT"] },
    ]);
  });

  it("sessions: aiMinutes per row", async () => {
    const rows = await (await get(ctx, "/api/stats/sessions?days=7&end=2026-03-16&aiOverlay=true")).json();
    expect(rows).toHaveLength(1);
    expect(rows[0].durationMinutes).toBeCloseTo(60, 5);
    expect(rows[0].aiMinutes).toBeCloseTo(26, 5);
  });

  it("combines with ?workType=: the overlay only covers time of that type", async () => {
    // A second device pinned to leisure, active in the same hour with the same tools.
    const leisureDevice = await createDevice(ctx, "Home Mac");
    ctx.clock.nowMs = monday - HOUR; // the mode change takes effect before the events
    await asDashboard(ctx, `/api/devices/${leisureDevice.id}`, "PATCH", { trackingMode: "alwaysLeisure" });
    await seedHour(ctx, leisureDevice.id);

    const work = await (await get(ctx, "/api/stats/summary?days=7&end=2026-03-16&workType=work&aiOverlay=true")).json();
    const leisure = await (await get(ctx, "/api/stats/summary?days=7&end=2026-03-16&workType=leisure&aiOverlay=true")).json();
    expect(work.totalHours).toBeCloseTo(1, 5);
    expect(work.aiHours).toBeCloseTo(AI_HOURS, 5);
    expect(leisure.totalHours).toBeCloseTo(1, 5);
    expect(leisure.aiHours).toBeCloseTo(AI_HOURS, 5);

    // Merged over all work types the same minutes count once, not twice.
    const all = await (await get(ctx, "/api/stats/summary?days=7&end=2026-03-16&aiOverlay=true")).json();
    expect(all.totalHours).toBeCloseTo(1, 5);
    expect(all.aiHours).toBeCloseTo(AI_HOURS, 5);
  });

  it("counts AI time of two devices once per minute and once per tool", async () => {
    const second = await createDevice(ctx, "Second Mac");
    // The second device is in ChatGPT 09:30-09:40, overlapping the first one's Claude Code time.
    const base = monday + 9 * HOUR;
    const timestamps: number[] = [];
    const tools: (string | null)[] = [];
    for (let offset = 0; offset <= HOUR; offset += 30 * SEC) {
      timestamps.push(base + offset);
      tools.push(offset >= 30 * MINUTE && offset <= 40 * MINUTE ? "ChatGPT" : null);
    }
    await ctx.events.insertEvents(second.id, timestamps, null, tools);

    const summary = await (await get(ctx, "/api/stats/summary?days=7&end=2026-03-16&aiOverlay=true")).json();
    // Claude Code [09:19:30, 09:40], ChatGPT [09:29:30, 09:40] ∪ [09:49:30, 09:55].
    expect(summary.totalHours).toBeCloseTo(1, 5);
    expect(summary.aiHours).toBeCloseTo(AI_HOURS, 5); // the union is unchanged: 09:29:30-09:40 is inside Claude Code's
    const chatGpt = summary.aiByTool.find((t: { tool: string }) => t.tool === "ChatGPT");
    expect(chatGpt.hours).toBeCloseTo((10.5 + 5.5) / 60, 5);
  });

  it("applies ?deviceId= and ?dayType= like everywhere else", async () => {
    const other = await createDevice(ctx, "Other");
    const scoped = await (await get(ctx, `/api/stats/summary?days=7&end=2026-03-16&deviceId=${other.id}&aiOverlay=true`)).json();
    expect(scoped.aiHours).toBe(0);
    expect(scoped.aiByTool).toEqual([]);

    const weekend = await (await get(ctx, "/api/stats/summary?days=7&end=2026-03-16&dayType=weekend&aiOverlay=true")).json();
    expect(weekend.aiHours).toBe(0);
  });

  it.each(["aiOverlay", "aiOnly"])("rejects a %s that isn't true or false", async (name) => {
    for (const path of ["week?start=2026-03-09", "summary", "sessions", "week-timeline?start=2026-03-09"]) {
      const response = await get(ctx, `/api/stats/${path}${path.includes("?") ? "&" : "?"}${name}=maybe`);
      expect(response.status, `${path} ${name}`).toBe(400);
    }
  });
});

describe("Events from before the AI rollout", () => {
  it("count as plain activity: no AI time, totals unchanged", async () => {
    const ctx = await setUp();
    const device = await createDevice(ctx);
    const timestamps: number[] = [];
    for (let offset = 0; offset <= HOUR; offset += 30 * SEC) timestamps.push(monday + 9 * HOUR + offset);
    await ctx.events.insertEvents(device.id, timestamps);

    const summary = await (await get(ctx, "/api/stats/summary?days=7&end=2026-03-16&aiOverlay=true")).json();
    expect(summary.totalHours).toBeCloseTo(1, 5);
    expect(summary.aiHours).toBe(0);
    const only = await (await get(ctx, "/api/stats/summary?days=7&end=2026-03-16&aiOnly=true")).json();
    expect(only.totalHours).toBe(0);
  });
});

describe("AI tool list", () => {
  let ctx: Ctx;
  beforeEach(async () => {
    ctx = await setUp();
  });

  it("serves the defaults until the dashboard saves a list", async () => {
    const response = await get(ctx, "/api/settings/ai-tracking");
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual(DEFAULT_AI_TRACKING_CONFIG);
  });

  it("saves a list, normalizes it, and serves it to trackers", async () => {
    const config = {
      enabled: true,
      apps: [{ name: "  Cursor AI ", bundleIds: ["com.todesktop.230313mzl4w4u92", "com.todesktop.230313mzl4w4u92"] }],
      claudeCode: { enabled: false, freshnessSeconds: 300, hostBundleIds: ["com.apple.Terminal"] },
    };
    const put = await asDashboard(ctx, "/api/settings/ai-tracking", "PUT", config);
    expect(put.status).toBe(200);
    const saved = await put.json();
    expect(saved.apps).toEqual([{ name: "Cursor AI", bundleIds: ["com.todesktop.230313mzl4w4u92"] }]);

    expect(await (await get(ctx, "/api/settings/ai-tracking")).json()).toEqual(saved);

    const device = await createDevice(ctx);
    const forTracker = await ctx.app.request("/api/tracker/ai-config", { headers: { Authorization: `Bearer ${device.apiKey}` } });
    expect(forTracker.status).toBe(200);
    expect(await forTracker.json()).toEqual(saved);
  });

  const valid = {
    enabled: true,
    apps: [{ name: "Claude", bundleIds: ["com.anthropic.claudefordesktop"] }],
    claudeCode: { enabled: true, freshnessSeconds: 600, hostBundleIds: ["com.apple.Terminal"] },
  };

  it.each([
    ["enabled missing", { ...valid, enabled: undefined }],
    ["an app without a name", { ...valid, apps: [{ name: "", bundleIds: ["a.b"] }] }],
    ["an app without bundle ids", { ...valid, apps: [{ name: "X", bundleIds: [] }] }],
    ["a bundle id with a space", { ...valid, apps: [{ name: "X", bundleIds: ["bad id"] }] }],
    ["duplicate app names, ignoring case", { ...valid, apps: [{ name: "X", bundleIds: ["a.b"] }, { name: "x", bundleIds: ["c.d"] }] }],
    ["too short a freshness window", { ...valid, claudeCode: { ...valid.claudeCode, freshnessSeconds: 5 } }],
    ["a non-integer freshness window", { ...valid, claudeCode: { ...valid.claudeCode, freshnessSeconds: 60.5 } }],
    ["host bundle ids that aren't a list", { ...valid, claudeCode: { ...valid.claudeCode, hostBundleIds: "com.apple.Terminal" } }],
    ["no claudeCode section", { ...valid, claudeCode: undefined }],
  ])("rejects a list with %s", async (_label, body) => {
    const response = await asDashboard(ctx, "/api/settings/ai-tracking", "PUT", body);
    expect(response.status).toBe(400);
    expect(await (await get(ctx, "/api/settings/ai-tracking")).json()).toEqual(DEFAULT_AI_TRACKING_CONFIG);
  });

  it("is gated: the dashboard route needs the session, the tracker route a device key", async () => {
    for (const [path, method] of [
      ["/api/settings/ai-tracking", "GET"],
      ["/api/settings/ai-tracking", "PUT"],
    ] as const) {
      expect((await ctx.app.request(path, { method })).status, `${method} ${path}`).toBe(401);
    }
    expect((await ctx.app.request("/api/tracker/ai-config")).status).toBe(401);
    // A dashboard session is not a device key.
    expect((await get(ctx, "/api/tracker/ai-config")).status).toBe(401);
  });
});

describe("Live view and widget: the AI tool of the moment", () => {
  let ctx: Ctx;
  beforeEach(async () => {
    ctx = await setUp();
  });

  async function seedLive(tool: string | null): Promise<string> {
    const device = await createDevice(ctx);
    const now = monday + 12 * HOUR;
    ctx.clock.nowMs = now;
    const ts = [now - 90 * SEC, now - 60 * SEC, now - 30 * SEC, now];
    await ctx.events.insertEvents(device.id, ts, null, ts.map(() => tool));
    return device.id;
  }

  it("names the tool of the latest event while a session is running, only on request", async () => {
    await seedLive("Claude Code");
    const withAi = await (await get(ctx, "/api/stats/live?aiOverlay=true")).json();
    expect(withAi.isActive).toBe(true);
    expect(withAi.aiTool).toBe("Claude Code");

    const without = await (await get(ctx, "/api/stats/live")).json();
    expect(without).not.toHaveProperty("aiTool");
  });

  it("reports null when the latest event has no tool, and when idle", async () => {
    await seedLive(null);
    expect((await (await get(ctx, "/api/stats/live?aiOverlay=true")).json()).aiTool).toBeNull();

    ctx.clock.nowMs += 3 * HOUR; // long past the idle threshold
    const idle = await (await get(ctx, "/api/stats/live?aiOverlay=true")).json();
    expect(idle.isActive).toBe(false);
    expect(idle.aiTool).toBeNull();
  });

  it("scopes the tool to ?deviceId=", async () => {
    const claude = await seedLive("Claude Code");
    const other = await createDevice(ctx, "Other");
    await ctx.events.insertEvents(other.id, [ctx.clock.nowMs + 1000], null, ["ChatGPT"]);
    ctx.clock.nowMs += 1000;
    expect((await (await get(ctx, `/api/stats/live?aiOverlay=true&deviceId=${claude}`)).json()).aiTool).toBe("Claude Code");
  });

  it("adds aiSeconds to the widget only with ?aiOverlay=true", async () => {
    process.env.WIDGET_API_TOKEN = "t";
    const device = await createDevice(ctx);
    await seedHour(ctx, device.id);
    ctx.clock.nowMs = monday + 10 * HOUR + 30 * SEC;
    const call = (q: string) => ctx.app.request(`/api/widget/today${q}`, { headers: { Authorization: "Bearer t" } });
    const plain = await (await call("")).json();
    expect(plain).not.toHaveProperty("aiSeconds");
    const withAi = await (await call("?aiOverlay=true")).json();
    expect(withAi.aiSeconds).toBeCloseTo(26 * 60, 0);
    expect(withAi.workSeconds).toBe(plain.workSeconds);
  });
});

describe("POST /api/tracker/ai-apps", () => {
  let ctx: Ctx;
  let key: string;
  beforeEach(async () => {
    ctx = await setUp();
    key = (await createDevice(ctx)).apiKey;
  });
  const add = (body: unknown, auth: string | null = key) =>
    ctx.app.request("/api/tracker/ai-apps", {
      method: "POST",
      headers: { "Content-Type": "application/json", ...(auth ? { Authorization: `Bearer ${auth}` } : {}) },
      body: JSON.stringify(body),
    });

  it("appends a new app and serves it back", async () => {
    const response = await add({ name: "Cursor Chat", bundleId: "com.example.cursor" });
    expect(response.status).toBe(200);
    const saved = await response.json();
    expect(saved.apps.at(-1)).toEqual({ name: "Cursor Chat", bundleIds: ["com.example.cursor"] });
    expect(await (await get(ctx, "/api/settings/ai-tracking")).json()).toEqual(saved);
  });

  it("adds another bundle id to an existing app of the same name, ignoring case", async () => {
    const saved = await (await add({ name: "chatgpt", bundleId: "com.openai.new" })).json();
    expect(saved.apps.find((a: { name: string }) => a.name === "ChatGPT").bundleIds).toContain("com.openai.new");
    expect(saved.apps.filter((a: { name: string }) => a.name.toLowerCase() === "chatgpt")).toHaveLength(1);
  });

  it("is idempotent for an id already listed under that name, and 409 for another app's id", async () => {
    expect((await add({ name: "Claude", bundleId: "com.anthropic.claudefordesktop" })).status).toBe(200);
    expect((await add({ name: "Other", bundleId: "com.anthropic.claudefordesktop" })).status).toBe(409);
  });

  it("rejects invalid input and requires a device key", async () => {
    expect((await add({ name: "", bundleId: "a.b" })).status).toBe(400);
    expect((await add({ name: "X", bundleId: "bad id" })).status).toBe(400);
    expect((await add({ name: "X", bundleId: "a.b" }, null)).status).toBe(401);
  });
});
