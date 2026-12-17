import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { FetchResult, WidgetToday } from "../src/api.js";
import { SharedFetcher } from "../src/api.js";
import { SwitchController } from "../src/switchController.js";
import { activeEntry, nextIndex, renderSwitch, switchCycle } from "../src/switchKey.js";
import type { PluginSettings } from "../src/settings.js";
import { parseTrackerState, readTrackerState, type TrackerState } from "../src/tracker.js";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const P1 = "11111111-1111-4111-8111-111111111111";
const P2 = "22222222-2222-4222-8222-222222222222";
const P3 = "33333333-3333-4333-8333-333333333333";
const projects = [
  { id: P2, name: "Globex", color: "#e0a030", isDefault: false },
  { id: P1, name: "Acme", color: "#2bb3a3", isDefault: true },
  { id: P3, name: "Initech", color: "#9b7be0", isDefault: false },
];
const tracker = (choice: string, workType: TrackerState["workType"] = "work"): TrackerState => ({ pid: 1, choice, workType, projects });
const configured: PluginSettings = { serverUrl: "https://a.app", token: "t", targetHours: 8, intervalSeconds: 60, timeFontSize: 36, aiFontSize: 17, percentFontSize: 17 };
const today: WidgetToday = {
  date: "2026-12-17", workSeconds: 5 * 3600, isActive: true, currentSessionSeconds: 0,
  leisure: { seconds: 600, isActive: false }, total: { seconds: 5 * 3600 + 600, isActive: true },
  projects: projects.map((p, i) => ({ ...p, seconds: (i + 1) * 3600 })), noProjectSeconds: 2400,
};

describe("state file", () => {
  it("reads version 1 and rejects anything else", () => {
    const ok = { version: 1, pid: 5, choice: "DEFAULT", workType: "work", projects, updatedAt: "x" };
    expect(parseTrackerState(JSON.stringify(ok))?.choice).toBe("default");
    expect(parseTrackerState(JSON.stringify({ ...ok, version: 2 }))).toBeNull();
    expect(parseTrackerState(JSON.stringify({ ...ok, workType: "maybe" }))).toBeNull();
    expect(parseTrackerState("{")).toBeNull();
  });

  it("counts a missing file or a dead pid as not running", async () => {
    const dir = mkdtempSync(join(tmpdir(), "wt-"));
    const path = join(dir, "project-state.json");
    expect(await readTrackerState(path, () => true)).toBeNull();
    writeFileSync(path, JSON.stringify({ version: 1, pid: 5, choice: "none", workType: "work", projects: [] }));
    expect(await readTrackerState(path, () => true)).not.toBeNull();
    expect(await readTrackerState(path, () => false)).toBeNull();
  });
});

describe("cycle", () => {
  it("runs default → other projects in order → No project (→ Leisure)", () => {
    expect(switchCycle(tracker("default"), false).map((e) => e.name)).toEqual(["Acme", "Globex", "Initech", "Kein Projekt"]);
    expect(switchCycle(tracker("default"), true).map((e) => e.choice)).toEqual(["default", P2, P3, "none", "leisure"]);
  });

  it("finds the active entry and continues from it", () => {
    const cycle = switchCycle(tracker("default"), false);
    expect(activeEntry(tracker("default"), cycle).name).toBe("Acme");
    expect(activeEntry(tracker(P3), cycle).name).toBe("Initech");
    expect(activeEntry(tracker("none"), cycle).kind).toBe("none");
    expect(activeEntry(tracker("default", "leisure"), cycle).kind).toBe("leisure");
    expect(nextIndex(cycle, P3)).toBe(3);
    expect(nextIndex(cycle, "none")).toBe(0);
    expect(nextIndex(cycle, "leisure")).toBe(0);
  });

  it("follows no project while no default is set", () => {
    const noDefault = { ...tracker("default"), projects: projects.map((p) => ({ ...p, isDefault: false })) };
    const cycle = switchCycle(noDefault, false);
    expect(cycle.map((e) => e.choice)).toEqual([P2, P1, P3, "none"]);
    expect(activeEntry(noDefault, cycle).kind).toBe("none");
  });
});

describe("rendering", () => {
  it("shows the active project with its time and the default marker", () => {
    const entry = switchCycle(tracker("default"), false)[0]!;
    const svg = renderSwitch({ entry, sec: 7200, offline: false });
    expect(svg).toContain("▶ AKTIV");
    expect(svg).toContain(">Acme<");
    expect(svg).toContain("Standard");
    expect(svg).toContain("2:00 heute");
    expect(svg).not.toContain("stroke-dasharray");
  });

  it("shows a pending pick with a dashed frame and the countdown", () => {
    const entry = switchCycle(tracker("default"), false)[2]!;
    const svg = renderSwitch({ entry, pendingSecondsLeft: 1, pendingTotalSeconds: 2, sec: null, offline: false });
    expect(svg).toContain("WECHSEL ZU");
    expect(svg).toContain("übernehme in 1 s");
    expect(svg).toContain('stroke-dasharray="9 7"');
  });

  it("marks unknown time offline and escapes names", () => {
    const svg = renderSwitch({ entry: { choice: "x", kind: "project", name: "A<b", color: "#123456", isDefault: false }, sec: null, offline: true });
    expect(svg).toContain("offline");
    expect(svg).toContain("A&lt;b");
  });

  it("wraps or cuts long names", () => {
    const two = renderSwitch({ entry: { choice: "x", kind: "project", name: "Initech Holding AG", color: "#123456", isDefault: false }, sec: 0, offline: false });
    expect(two.match(/<text/g)!.length).toBe(4); // label, two name lines, time
    const cut = renderSwitch({ entry: { choice: "x", kind: "project", name: "Supercalifragilisticexpialidocious", color: "#123456", isDefault: false }, sec: 0, offline: false });
    expect(cut).toContain("…");
  });
});

describe("SwitchController", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  function setUp(initial: TrackerState | null = tracker("default")) {
    const env = { tracker: initial };
    const switched: string[] = [];
    const render = vi.fn();
    const controller = new SwitchController({
      getSettings: () => configured,
      fetch: async (): Promise<FetchResult> => ({ kind: "ok", data: today }),
      readTracker: async () => env.tracker,
      switchTracker: async (choice) => {
        switched.push(choice);
      },
      readIdleSeconds: async () => 0,
      render,
      localDate: () => "2026-12-17",
      log: () => {},
      includeLeisure: () => false,
    });
    const svg = () => render.mock.calls.at(-1)![0] as string;
    return { env, switched, controller, svg };
  }

  it("applies only the last of several quick presses, after the delay", async () => {
    const { env, switched, controller, svg } = setUp();
    await controller.start();
    expect(svg()).toContain("Acme");
    expect(svg()).toContain("2:00 heute");

    await controller.press(); // Globex
    await controller.press(); // Initech
    expect(svg()).toContain("WECHSEL ZU");
    expect(svg()).toContain("Initech");
    await vi.advanceTimersByTimeAsync(1000);
    expect(switched).toEqual([]);
    env.tracker = tracker(P3);
    await vi.advanceTimersByTimeAsync(1000);
    expect(switched).toEqual([P3]);
    expect(svg()).toContain("▶ AKTIV");
    expect(svg()).toContain("3:00 heute");
    controller.stop();
  });

  it("goes back to the default at once on a long press", async () => {
    const { switched, controller } = setUp(tracker(P2));
    await controller.start();
    await controller.press();
    await controller.longPress();
    expect(switched).toEqual(["default"]);
    await vi.advanceTimersByTimeAsync(3000);
    expect(switched, "the cancelled pick is never applied").toEqual(["default"]);
    controller.stop();
  });

  it("does nothing without a tracker", async () => {
    const { switched, controller, svg } = setUp(null);
    await controller.start();
    expect(svg()).toContain("läuft nicht");
    await controller.press();
    await controller.longPress();
    await vi.advanceTimersByTimeAsync(3000);
    expect(switched).toEqual([]);
    controller.stop();
  });

  it("says so when the tracker never confirms", async () => {
    const { controller, svg } = setUp();
    await controller.start();
    await controller.press();
    await vi.advanceTimersByTimeAsync(2000 + 5000);
    expect(svg()).toContain("übernommen");
    await vi.advanceTimersByTimeAsync(3000);
    expect(svg()).toContain("Acme");
    controller.stop();
  });
});

describe("SharedFetcher", () => {
  it("shares one request between keys and lets an answer with projects serve one without", async () => {
    let now = 0;
    const fetcher = vi.fn(async (): Promise<FetchResult> => ({ kind: "ok", data: today }));
    const shared = new SharedFetcher(fetcher, () => now);
    await Promise.all([shared.fetch(configured, true), shared.fetch(configured, true), shared.fetch(configured, false)]);
    expect(fetcher).toHaveBeenCalledTimes(1);
    now = 10_000;
    await shared.fetch(configured, false);
    expect(fetcher).toHaveBeenCalledTimes(2);
    expect(fetcher.mock.calls.at(-1)).toEqual([configured, false]);
  });
});
