import { beforeEach, describe, expect, it } from "vitest";
import type { Hono } from "hono";
import { createApp } from "../../src/server/app.js";
import {
  InMemoryActivityEventsRepository,
  InMemoryDevicesRepository,
  InMemoryProjectsRepository,
  InMemorySettingsRepository,
} from "../../src/server/repositories/memoryRepositories.js";

process.env.DASHBOARD_PASSWORD = "test-password";
process.env.DASHBOARD_SESSION_SECRET = "test-session-secret";
process.env.APP_TIME_ZONE = "UTC";

const WIDGET_TOKEN = "test-widget-token";
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const today = Date.UTC(2026, 2, 9); // a Monday, 00:00 UTC
const noon = today + 12 * HOUR;

interface Ctx {
  app: Hono;
  devices: InMemoryDevicesRepository;
  events: InMemoryActivityEventsRepository;
  cookie: string;
  clock: { nowMs: number };
}

async function setUp(): Promise<Ctx> {
  const clock = { nowMs: today };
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

async function createDevice(ctx: Ctx, name = "Mac"): Promise<{ id: string; apiKey: string }> {
  const response = await ctx.app.request("/api/devices", {
    method: "POST",
    headers: { "Content-Type": "application/json", Cookie: ctx.cookie },
    body: JSON.stringify({ name, platform: "mac" }),
  });
  return response.json();
}

/** Events every 5 minutes from `fromMs` to `toMs` inclusive, so no idle gap splits the session. */
function every5Min(fromMs: number, toMs: number): number[] {
  const out: number[] = [];
  for (let t = fromMs; t <= toMs; t += 5 * MINUTE) out.push(t);
  return out;
}

function widgetToday(ctx: Ctx, token: string | null = WIDGET_TOKEN, extra: Record<string, string> = {}) {
  const headers: Record<string, string> = { ...extra };
  if (token !== null) headers.Authorization = `Bearer ${token}`;
  return ctx.app.request("/api/widget/today", { headers });
}

describe("Widget API: today's work summary", () => {
  let ctx: Ctx;

  beforeEach(async () => {
    process.env.WIDGET_API_TOKEN = WIDGET_TOKEN;
    ctx = await setUp();
  });

  it("returns date, workSeconds, isActive and currentSessionSeconds", async () => {
    ctx.clock.nowMs = noon;
    const device = await createDevice(ctx);
    await ctx.events.insertEvents(device.id, every5Min(today + 9 * HOUR, today + 10 * HOUR), "work");

    const response = await widgetToday(ctx);
    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body).toEqual({
      date: "2026-03-09",
      workSeconds: 3600,
      isActive: false,
      currentSessionSeconds: 0,
    });
  });

  it("returns zeros when nothing was tracked today", async () => {
    ctx.clock.nowMs = noon;
    await createDevice(ctx);

    const body = await (await widgetToday(ctx)).json();
    expect(body).toEqual({ date: "2026-03-09", workSeconds: 0, isActive: false, currentSessionSeconds: 0 });
  });

  it("excludes leisure-classified time", async () => {
    ctx.clock.nowMs = noon;
    const device = await createDevice(ctx);
    await ctx.events.insertEvents(device.id, every5Min(today + 8 * HOUR, today + 10 * HOUR), "work");
    await ctx.events.insertEvents(device.id, every5Min(today + 11 * HOUR, today + 12 * HOUR), "leisure");

    const body = await (await widgetToday(ctx)).json();
    expect(body.workSeconds).toBe(2 * 3600);
  });

  it("does not double-count overlapping work time on two devices", async () => {
    ctx.clock.nowMs = noon;
    const a = await createDevice(ctx, "Mac");
    const b = await createDevice(ctx, "Windows");
    await ctx.events.insertEvents(a.id, every5Min(today + 9 * HOUR, today + 10 * HOUR), "work");
    await ctx.events.insertEvents(b.id, every5Min(today + 9 * HOUR, today + 10 * HOUR), "work");

    const body = await (await widgetToday(ctx)).json();
    expect(body.workSeconds).toBe(3600);
  });

  it("matches the dashboard's work total for today", async () => {
    ctx.clock.nowMs = noon;
    const device = await createDevice(ctx);
    await ctx.events.insertEvents(device.id, every5Min(today + 8 * HOUR, today + 10 * HOUR + 30 * MINUTE), "work");
    await ctx.events.insertEvents(device.id, every5Min(today + 11 * HOUR, today + 11 * HOUR + 40 * MINUTE), "leisure");

    const widget = await (await widgetToday(ctx)).json();
    const weekResponse = await ctx.app.request("/api/stats/week?start=2026-03-09&workType=work", { headers: { Cookie: ctx.cookie } });
    expect(weekResponse.status).toBe(200);
    const week = await weekResponse.json();
    const todayRow = week.days.find((row: { date: string }) => row.date === "2026-03-09");
    expect(todayRow, "today must appear in the week response").toBeDefined();
    expect(widget.workSeconds).toBe(Math.round(todayRow.hours * 3600));
  });

  it("counts only the part of a session spanning midnight that lies inside today", async () => {
    ctx.clock.nowMs = today + 3 * HOUR;
    const device = await createDevice(ctx);
    await ctx.events.insertEvents(device.id, every5Min(today - HOUR, today + HOUR), "work");

    const body = await (await widgetToday(ctx)).json();
    expect(body.date).toBe("2026-03-09");
    expect(body.workSeconds).toBe(3600);
  });

  it("reports a running session with its duration so far", async () => {
    ctx.clock.nowMs = today + 10 * HOUR + 32 * MINUTE;
    const device = await createDevice(ctx);
    // Session started 10:00, last activity 10:30, now 10:32.
    await ctx.events.insertEvents(device.id, every5Min(today + 10 * HOUR, today + 10 * HOUR + 30 * MINUTE), "work");

    const body = await (await widgetToday(ctx)).json();
    expect(body.isActive).toBe(true);
    expect(body.currentSessionSeconds).toBeGreaterThanOrEqual(30 * 60);
    expect(body.currentSessionSeconds).toBeLessThanOrEqual(32 * 60);
  });

  it("reports no running session once the idle threshold has passed", async () => {
    ctx.clock.nowMs = today + 14 * HOUR;
    const device = await createDevice(ctx);
    await ctx.events.insertEvents(device.id, every5Min(today + 9 * HOUR, today + 10 * HOUR), "work");

    const body = await (await widgetToday(ctx)).json();
    expect(body.isActive).toBe(false);
    expect(body.currentSessionSeconds).toBe(0);
  });
});

describe("Widget API: authentication", () => {
  let ctx: Ctx;

  beforeEach(async () => {
    process.env.WIDGET_API_TOKEN = WIDGET_TOKEN;
    ctx = await setUp();
    ctx.clock.nowMs = noon;
  });

  it("rejects a request without an Authorization header", async () => {
    expect((await widgetToday(ctx, null)).status).toBe(401);
  });

  it("rejects a wrong token", async () => {
    expect((await widgetToday(ctx, "not-the-token")).status).toBe(401);
  });

  it("rejects a token of a different length without erroring", async () => {
    expect((await widgetToday(ctx, "x")).status).toBe(401);
  });

  it("rejects every request when WIDGET_API_TOKEN is unset", async () => {
    delete process.env.WIDGET_API_TOKEN;
    expect((await widgetToday(ctx, WIDGET_TOKEN)).status).toBe(401);
    expect((await widgetToday(ctx, "")).status).toBe(401);
  });

  it("rejects every request when WIDGET_API_TOKEN is empty", async () => {
    process.env.WIDGET_API_TOKEN = "";
    expect((await widgetToday(ctx, "")).status).toBe(401);
    expect((await widgetToday(ctx, WIDGET_TOKEN)).status).toBe(401);
  });

  it("does not accept the dashboard session cookie in place of the token", async () => {
    const response = await widgetToday(ctx, null, { Cookie: ctx.cookie });
    expect(response.status).toBe(401);
  });

  it("does not accept a device API key", async () => {
    const device = await createDevice(ctx);
    expect((await widgetToday(ctx, device.apiKey)).status).toBe(401);
  });

  it("is also guarded on the sub-path form of the prefix", async () => {
    const response = await ctx.app.request("/api/widget/anything");
    expect(response.status).toBe(401);
  });
});

describe("Widget API: token scope", () => {
  let ctx: Ctx;

  beforeEach(async () => {
    process.env.WIDGET_API_TOKEN = WIDGET_TOKEN;
    ctx = await setUp();
    ctx.clock.nowMs = noon;
  });

  it("does not open dashboard stats routes", async () => {
    for (const path of ["/api/stats/live", "/api/stats/week", "/api/settings", "/api/devices"]) {
      const response = await ctx.app.request(path, { headers: { Authorization: `Bearer ${WIDGET_TOKEN}` } });
      expect(response.status, path).toBe(401);
    }
  });

  it("does not allow writing events and stores nothing", async () => {
    const device = await createDevice(ctx);
    const response = await ctx.app.request("/api/events", {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${WIDGET_TOKEN}` },
      body: JSON.stringify({ timestamps: [new Date(noon - MINUTE).toISOString()] }),
    });
    expect(response.status).toBe(401);
    expect(await ctx.events.getEventsInRangeForDevice(device.id, today, noon + HOUR)).toHaveLength(0);
  });
});

/** Every 30 s: after an idle gap, a resumed session needs a second event within 60 s to count. */
function every30s(fromMs: number, toMs: number): number[] {
  const out: number[] = [];
  for (let t = fromMs; t <= toMs; t += MINUTE / 2) out.push(t);
  return out;
}

describe("Widget API: ?modes=true", () => {
  let ctx: Ctx;
  const get = async (query: string) => {
    const response = await ctx.app.request(`/api/widget/today?${query}`, { headers: { Authorization: `Bearer ${WIDGET_TOKEN}` } });
    return { status: response.status, body: await response.json() };
  };

  beforeEach(async () => {
    process.env.WIDGET_API_TOKEN = WIDGET_TOKEN;
    ctx = await setUp();
    ctx.clock.nowMs = today + 14 * HOUR;
    const device = await createDevice(ctx);
    const work = every30s(today + 8 * HOUR, today + 10 * HOUR);
    const leisure = every30s(today + 11 * HOUR, today + 12 * HOUR);
    await ctx.events.insertEvents(device.id, work, "work", work.map((t) => (t <= today + 9 * HOUR ? "Claude" : null)));
    await ctx.events.insertEvents(device.id, leisure, "leisure", leisure.map(() => "Claude"));
  });

  it("adds leisure and total without changing the work fields", async () => {
    const plain = (await get("")).body;
    const { body } = await get("modes=true");
    expect(body).toEqual({
      ...plain,
      leisure: { seconds: 3600, isActive: false },
      total: { seconds: 3 * 3600, isActive: false },
    });
    expect(plain.workSeconds).toBe(2 * 3600);
    expect(plain).not.toHaveProperty("leisure");
  });

  it("reports AI time per mode, adding up to the total", async () => {
    const { body } = await get("modes=true&aiOverlay=true");
    expect(body.leisure.aiSeconds).toBeGreaterThan(0);
    expect(body.aiSeconds).toBeGreaterThan(0);
    expect(body.leisure.aiSeconds).toBeLessThanOrEqual(body.leisure.seconds);
    expect(body.total.aiSeconds).toBe(body.aiSeconds + body.leisure.aiSeconds);
  });

  it("counts a work and a leisure device overlapping once in the total", async () => {
    const other = await createDevice(ctx, "Windows");
    await ctx.events.insertEvents(other.id, every30s(today + 9 * HOUR, today + 10 * HOUR), "leisure");
    const { body } = await get("modes=true");
    expect([body.workSeconds, body.leisure.seconds, body.total.seconds]).toEqual([7200, 7200, 10800]);
  });

  it("rejects an invalid value", async () => {
    expect((await get("modes=maybe")).status).toBe(400);
  });
});
