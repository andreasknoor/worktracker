import { beforeEach, describe, expect, it } from "vitest";
import type { Hono } from "hono";
import { createApp } from "../../src/server/app.js";
import {
  InMemoryActivityEventsRepository,
  InMemoryDevicesRepository,
  InMemoryProjectsRepository,
  InMemorySettingsRepository,
} from "../../src/server/repositories/memoryRepositories.js";

// Projects (docs/PLAN_PROJECT_TRACKING.md): the project list and default in
// the dashboard, the tracker's project stamp on events, the `?project=`
// filter on the stats endpoints and `?projects=true` on the widget.

process.env.DASHBOARD_PASSWORD = "test-password";
process.env.DASHBOARD_SESSION_SECRET = "test-session-secret";
process.env.APP_TIME_ZONE = "UTC";

const WIDGET_TOKEN = "test-widget-token";
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const monday = Date.UTC(2026, 2, 9); // "auto" counts it as work
const saturday = Date.UTC(2026, 2, 14); // "auto" counts it as leisure
const UNKNOWN_ID = "99999999-9999-4999-8999-999999999999";

interface Ctx {
  app: Hono;
  events: InMemoryActivityEventsRepository;
  cookie: string;
  clock: { nowMs: number };
}

async function setUp(): Promise<Ctx> {
  const clock = { nowMs: Date.UTC(2026, 2, 1) }; // before the events
  const now = () => clock.nowMs;
  const events = new InMemoryActivityEventsRepository();
  const app = createApp({
    devices: new InMemoryDevicesRepository(now),
    events,
    settings: new InMemorySettingsRepository(),
    projects: new InMemoryProjectsRepository(now),
    now,
  });
  const login = await app.request("/api/auth/login", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ password: "test-password" }),
  });
  return { app, events, cookie: login.headers.get("set-cookie")!.split(";")[0]!, clock };
}

function asDashboard(ctx: Ctx, path: string, method = "GET", body?: unknown) {
  return ctx.app.request(path, {
    method,
    headers: { "Content-Type": "application/json", Cookie: ctx.cookie },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

async function createProject(ctx: Ctx, name: string, color = "#2bb3a3"): Promise<{ id: string }> {
  const response = await asDashboard(ctx, "/api/projects", "POST", { name, color });
  expect(response.status).toBe(201);
  return response.json();
}

async function createDevice(ctx: Ctx): Promise<{ id: string; apiKey: string }> {
  return (await asDashboard(ctx, "/api/devices", "POST", { name: "Mac", platform: "mac" })).json();
}

function postEvents(ctx: Ctx, apiKey: string, body: unknown) {
  return ctx.app.request("/api/events", {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${apiKey}` },
    body: JSON.stringify(body),
  });
}

/** Events every 5 minutes over `[from, to]`, as ISO strings for POST /api/events. */
function every5Min(from: number, to: number): string[] {
  const out: string[] = [];
  for (let t = from; t <= to; t += 5 * MINUTE) out.push(new Date(t).toISOString());
  return out;
}

/** Events every 30 s: after an idle gap, the resume-confirmation window needs them this close together. */
function every30s(from: number, to: number): string[] {
  const out: string[] = [];
  for (let t = from; t <= to; t += 30_000) out.push(new Date(t).toISOString());
  return out;
}

/** Monday's hours from /api/stats/week with the given extra query. */
async function mondayHours(ctx: Ctx, query = ""): Promise<number> {
  const response = await asDashboard(ctx, `/api/stats/week?start=2026-03-09${query}`);
  expect(response.status).toBe(200);
  const body = (await response.json()) as { days: { date: string; hours: number }[] };
  return body.days[0]!.hours;
}

describe("Project list (dashboard)", () => {
  let ctx: Ctx;
  beforeEach(async () => {
    ctx = await setUp();
  });

  it("requires the dashboard session on the exact path and on sub-paths", async () => {
    expect((await ctx.app.request("/api/projects")).status).toBe(401);
    expect((await ctx.app.request(`/api/projects/${UNKNOWN_ID}`, { method: "PATCH" })).status).toBe(401);
    expect((await ctx.app.request(`/api/projects/${UNKNOWN_ID}`, { method: "DELETE" })).status).toBe(401);
    expect((await ctx.app.request("/api/projects/default", { method: "PUT" })).status).toBe(401);
  });

  it("creates projects in order and rejects bad input and duplicate names", async () => {
    await createProject(ctx, "P1");
    await createProject(ctx, " P2 ", "#E0A030");
    expect((await asDashboard(ctx, "/api/projects", "POST", { name: "p1", color: "#000000" })).status).toBe(409);
    expect((await asDashboard(ctx, "/api/projects", "POST", { name: "", color: "#000000" })).status).toBe(400);
    expect((await asDashboard(ctx, "/api/projects", "POST", { name: "x".repeat(41), color: "#000000" })).status).toBe(400);
    expect((await asDashboard(ctx, "/api/projects", "POST", { name: "P3", color: "red" })).status).toBe(400);

    const list = await (await asDashboard(ctx, "/api/projects")).json();
    expect(list.defaultProjectId).toBeNull();
    expect(list.projects.map((p: { name: string; color: string }) => [p.name, p.color])).toEqual([
      ["P1", "#2bb3a3"],
      ["P2", "#e0a030"],
    ]);
  });

  it("archives instead of deleting, and deletes only archived projects", async () => {
    const p1 = await createProject(ctx, "P1");
    expect((await asDashboard(ctx, `/api/projects/${p1.id}`, "DELETE")).status).toBe(409);

    const archived = await asDashboard(ctx, `/api/projects/${p1.id}`, "PATCH", { archived: true });
    expect((await archived.json()).archived).toBe(true);
    expect((await (await asDashboard(ctx, "/api/projects")).json()).projects).toEqual([]);
    expect((await (await asDashboard(ctx, "/api/projects?includeArchived=true")).json()).projects).toHaveLength(1);

    // The name is free again while archived, so unarchiving into a clash is refused.
    await createProject(ctx, "P1");
    expect((await asDashboard(ctx, `/api/projects/${p1.id}`, "PATCH", { archived: false })).status).toBe(409);

    expect((await asDashboard(ctx, `/api/projects/${p1.id}`, "DELETE")).status).toBe(204);
    expect((await asDashboard(ctx, `/api/projects/${p1.id}`, "PATCH", { name: "X" })).status).toBe(404);
  });

  it("renames, recolors and reorders", async () => {
    const p1 = await createProject(ctx, "P1");
    const p2 = await createProject(ctx, "P2");
    expect((await asDashboard(ctx, `/api/projects/${p1.id}`, "PATCH", { name: "P2" })).status).toBe(409);
    expect((await asDashboard(ctx, `/api/projects/${p1.id}`, "PATCH", { sortOrder: 1.5 })).status).toBe(400);
    await asDashboard(ctx, `/api/projects/${p1.id}`, "PATCH", { name: "Alpha", color: "#9B7BE0", sortOrder: 5 });
    const list = await (await asDashboard(ctx, "/api/projects")).json();
    expect(list.projects.map((p: { id: string }) => p.id)).toEqual([p2.id, p1.id]);
    expect(list.projects[1]).toMatchObject({ name: "Alpha", color: "#9b7be0" });
  });

  it("sets the default, refuses archived or unknown projects, and drops it when archived", async () => {
    const p1 = await createProject(ctx, "P1");
    expect((await asDashboard(ctx, "/api/projects/default", "PUT", { projectId: UNKNOWN_ID })).status).toBe(400);
    expect((await asDashboard(ctx, "/api/projects/default", "PUT", { projectId: "nope" })).status).toBe(400);

    const set = await (await asDashboard(ctx, "/api/projects/default", "PUT", { projectId: p1.id })).json();
    expect(set.defaultProjectId).toBe(p1.id);
    expect(set.projects[0].isDefault).toBe(true);

    await asDashboard(ctx, `/api/projects/${p1.id}`, "PATCH", { archived: true });
    expect((await (await asDashboard(ctx, "/api/projects")).json()).defaultProjectId).toBeNull();
    expect((await asDashboard(ctx, "/api/projects/default", "PUT", { projectId: p1.id })).status).toBe(400);
  });
});

describe("Project stamp on events and the ?project= filter", () => {
  let ctx: Ctx;
  let device: { id: string; apiKey: string };
  let p1: { id: string };
  let p2: { id: string };

  beforeEach(async () => {
    ctx = await setUp();
    device = await createDevice(ctx);
    p1 = await createProject(ctx, "P1");
    p2 = await createProject(ctx, "P2");
  });

  it("accepts the project choice and says so, with the current default", async () => {
    await asDashboard(ctx, "/api/projects/default", "PUT", { projectId: p1.id });
    const response = await postEvents(ctx, device.apiKey, {
      timestamps: every5Min(monday + 9 * HOUR, monday + 10 * HOUR),
      project: { mode: "project", id: p2.id },
    });
    expect(response.status).toBe(201);
    expect(await response.json()).toMatchObject({ acceptsProject: true, defaultProjectId: p1.id });
    expect(await mondayHours(ctx, `&project=${p2.id}`)).toBeCloseTo(1);
    expect(await mondayHours(ctx, `&project=${p1.id}`)).toBe(0);
  });

  it("rejects a malformed choice, and stores an unknown project as no project", async () => {
    for (const project of [{ mode: "project", id: "x" }, { mode: "other" }, "P1", [1]]) {
      expect((await postEvents(ctx, device.apiKey, { timestamps: every5Min(monday, monday), project })).status).toBe(400);
    }
    await postEvents(ctx, device.apiKey, {
      timestamps: every5Min(monday + 9 * HOUR, monday + 10 * HOUR),
      project: { mode: "project", id: UNKNOWN_ID },
    });
    expect(await mondayHours(ctx, "&project=none")).toBeCloseTo(1);
  });

  it("counts all existing (unstamped) time as no project", async () => {
    await postEvents(ctx, device.apiKey, { timestamps: every5Min(monday + 9 * HOUR, monday + 10 * HOUR) });
    expect(await mondayHours(ctx, "&project=none")).toBeCloseTo(1);
    expect(await mondayHours(ctx, `&project=${p1.id}`)).toBe(0);
  });

  it("applies the default only from when it was set, never to earlier time", async () => {
    await postEvents(ctx, device.apiKey, { timestamps: every5Min(monday + 9 * HOUR, monday + 11 * HOUR) });
    ctx.clock.nowMs = monday + 10 * HOUR;
    await asDashboard(ctx, "/api/projects/default", "PUT", { projectId: p1.id });
    expect(await mondayHours(ctx, "&project=none")).toBeCloseTo(1);
    expect(await mondayHours(ctx, `&project=${p1.id}`)).toBeCloseTo(1);
  });

  it("lets an explicit 'no project' win over the default", async () => {
    await asDashboard(ctx, "/api/projects/default", "PUT", { projectId: p1.id });
    await postEvents(ctx, device.apiKey, {
      timestamps: every5Min(monday + 9 * HOUR, monday + 10 * HOUR),
      project: { mode: "none" },
    });
    expect(await mondayHours(ctx, "&project=none")).toBeCloseTo(1);
    expect(await mondayHours(ctx, `&project=${p1.id}`)).toBe(0);
  });

  it("never gives leisure time a project", async () => {
    await asDashboard(ctx, "/api/projects/default", "PUT", { projectId: p1.id });
    await postEvents(ctx, device.apiKey, {
      timestamps: every5Min(monday + 9 * HOUR, monday + 10 * HOUR),
      workType: "leisure",
      project: { mode: "project", id: p1.id },
    });
    await postEvents(ctx, device.apiKey, { timestamps: every5Min(saturday + 9 * HOUR, saturday + 10 * HOUR) });
    expect(await mondayHours(ctx, `&project=${p1.id}`)).toBe(0);
    expect(await mondayHours(ctx, "&project=none")).toBe(0);
    const week = await (await asDashboard(ctx, `/api/stats/week?start=2026-03-09&project=${p1.id}`)).json();
    expect(week.days[5].hours).toBe(0);
  });

  it("turns a deleted project's time into no project", async () => {
    await postEvents(ctx, device.apiKey, {
      timestamps: every5Min(monday + 9 * HOUR, monday + 10 * HOUR),
      project: { mode: "project", id: p2.id },
    });
    await asDashboard(ctx, `/api/projects/${p2.id}`, "PATCH", { archived: true });
    expect(await mondayHours(ctx, `&project=${p2.id}`)).toBeCloseTo(1); // archived keeps its time
    await asDashboard(ctx, `/api/projects/${p2.id}`, "DELETE");
    expect(await mondayHours(ctx, "&project=none")).toBeCloseTo(1);
  });

  it("answers 404 for an unknown project and 400 for a malformed one", async () => {
    expect((await asDashboard(ctx, `/api/stats/week?start=2026-03-09&project=${UNKNOWN_ID}`)).status).toBe(404);
    expect((await asDashboard(ctx, "/api/stats/week?start=2026-03-09&project=P1")).status).toBe(400);
  });

  it("filters the other stats endpoints too, as work time", async () => {
    await postEvents(ctx, device.apiKey, {
      timestamps: every5Min(monday + 9 * HOUR, monday + 10 * HOUR),
      project: { mode: "project", id: p1.id },
    });
    await postEvents(ctx, device.apiKey, { timestamps: every30s(monday + 14 * HOUR, monday + 15 * HOUR) });
    ctx.clock.nowMs = monday + 16 * HOUR;

    const summary = await (await asDashboard(ctx, `/api/stats/summary?days=7&project=${p1.id}`)).json();
    const unfiltered = await (await asDashboard(ctx, "/api/stats/summary?days=7")).json();
    expect(unfiltered.totalHours).toBeCloseTo(2);
    expect(summary.totalHours).toBeCloseTo(1);

    const sessions = await (await asDashboard(ctx, `/api/stats/sessions?days=7&project=${p1.id}`)).json();
    expect(JSON.stringify(sessions)).toContain("09:00");
    expect(JSON.stringify(sessions)).not.toContain("14:00");
  });
});

describe("Tracker and widget", () => {
  let ctx: Ctx;
  beforeEach(async () => {
    process.env.WIDGET_API_TOKEN = WIDGET_TOKEN;
    ctx = await setUp();
  });

  it("lists the active projects and the default for the tracker", async () => {
    const device = await createDevice(ctx);
    const p1 = await createProject(ctx, "P1");
    const p2 = await createProject(ctx, "P2", "#e0a030");
    await asDashboard(ctx, `/api/projects/${p2.id}`, "PATCH", { archived: true });
    await asDashboard(ctx, "/api/projects/default", "PUT", { projectId: p1.id });

    const response = await ctx.app.request("/api/tracker/projects", { headers: { Authorization: `Bearer ${device.apiKey}` } });
    expect(await response.json()).toEqual({
      projects: [{ id: p1.id, name: "P1", color: "#2bb3a3" }],
      defaultProjectId: p1.id,
    });
    expect((await ctx.app.request("/api/tracker/projects")).status).toBe(401);
  });

  it("adds today's work time per project to the widget with ?projects=true", async () => {
    const device = await createDevice(ctx);
    const p1 = await createProject(ctx, "P1");
    const p2 = await createProject(ctx, "P2", "#e0a030");
    await asDashboard(ctx, "/api/projects/default", "PUT", { projectId: p1.id });
    await postEvents(ctx, device.apiKey, { timestamps: every5Min(monday + 9 * HOUR, monday + 10 * HOUR) });
    await postEvents(ctx, device.apiKey, {
      timestamps: every5Min(monday + 10 * HOUR + 5 * MINUTE, monday + 10 * HOUR + 35 * MINUTE),
      project: { mode: "none" },
    });
    ctx.clock.nowMs = monday + 12 * HOUR;

    const widget = (query: string) =>
      ctx.app.request(`/api/widget/today${query}`, { headers: { Authorization: `Bearer ${WIDGET_TOKEN}` } });
    const plain = await (await widget("")).json();
    expect(plain.projects).toBeUndefined();

    const body = await (await widget("?projects=true")).json();
    expect(body.projects).toEqual([
      // The piece up to the first "none" event still counts as the earlier choice.
      { id: p1.id, name: "P1", color: "#2bb3a3", isDefault: true, seconds: 3900 },
      { id: p2.id, name: "P2", color: "#e0a030", isDefault: false, seconds: 0 },
    ]);
    expect(body.noProjectSeconds).toBe(1800);
    expect(body.workSeconds).toBe(5700);
  });
});
