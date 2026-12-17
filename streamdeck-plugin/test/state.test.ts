import { describe, expect, it } from "vitest";
import { DEFAULT_SETTINGS } from "../src/settings.js";
import { INITIAL_STATE, applyResult, nextMode, parseMode, toViewModel } from "../src/state.js";

const configured = { ...DEFAULT_SETTINGS, serverUrl: "https://a.app", token: "t" };
const data = { date: "2026-03-09", workSeconds: 20520, isActive: true, currentSessionSeconds: 100 };

describe("state", () => {
  it("shows the setup screen when not configured", () => {
    expect(toViewModel(INITIAL_STATE, DEFAULT_SETTINGS, "2026-03-09")).toEqual({ kind: "unconfigured" });
  });

  it("shows the ring with the received value when ok", () => {
    const s = applyResult(INITIAL_STATE, { kind: "ok", data });
    expect(toViewModel(s, configured, "2026-03-09")).toEqual({
      kind: "ring",
      offline: false,
      view: { mode: "work", sec: 20520, target: 8 * 3600, active: true, aiSec: 0 },
    });
  });

  it("uses the configured target", () => {
    const s = applyResult(INITIAL_STATE, { kind: "ok", data });
    const vm = toViewModel(s, { ...configured, targetHours: 6 }, "2026-03-09");
    expect(vm.kind === "ring" && vm.view.target).toBe(6 * 3600);
  });

  it("shows the token screen on 401", () => {
    const s = applyResult(INITIAL_STATE, { kind: "unauthorized" });
    expect(toViewModel(s, configured, "2026-03-09")).toEqual({ kind: "unauthorized" });
  });

  it("keeps the last value, offline and without an active dot, when the server is unreachable", () => {
    let s = applyResult(INITIAL_STATE, { kind: "ok", data });
    s = applyResult(s, { kind: "offline" });
    expect(toViewModel(s, configured, "2026-03-09")).toEqual({
      kind: "ring",
      offline: true,
      view: { mode: "work", sec: 20520, target: 8 * 3600, active: false, aiSec: 0 },
    });
  });

  it("shows 0:00 offline when there never was a value", () => {
    const s = applyResult(INITIAL_STATE, { kind: "offline" });
    expect(toViewModel(s, configured, "2026-03-09")).toEqual({
      kind: "ring",
      offline: true,
      view: { mode: "work", sec: 0, target: 8 * 3600, active: false, aiSec: 0 },
    });
  });

  it("recovers from offline and unauthorized on the next ok", () => {
    let s = applyResult(INITIAL_STATE, { kind: "unauthorized" });
    s = applyResult(s, { kind: "ok", data });
    expect(toViewModel(s, configured, "2026-03-09").kind).toBe("ring");
  });

  it("shows 0:00 once the last value belongs to an earlier date", () => {
    const s = applyResult(INITIAL_STATE, { kind: "ok", data });
    expect(toViewModel(s, configured, "2026-03-10")).toEqual({
      kind: "ring",
      offline: false,
      view: { mode: "work", sec: 0, target: 8 * 3600, active: false, aiSec: 0 },
    });
  });

  it("prefers the setup screen over any state once settings are cleared", () => {
    const s = applyResult(INITIAL_STATE, { kind: "ok", data });
    expect(toViewModel(s, DEFAULT_SETTINGS, "2026-03-09")).toEqual({ kind: "unconfigured" });
  });

  describe("modes", () => {
    const full = {
      ...data,
      aiSeconds: 60,
      leisure: { seconds: 6840, isActive: false, aiSeconds: 120 },
      total: { seconds: 25000, isActive: true, aiSeconds: 180 },
    };
    const view = (d: typeof data, mode: "work" | "leisure" | "total", date = "2026-03-09") => {
      const vm = toViewModel(applyResult(INITIAL_STATE, { kind: "ok", data: d }), configured, date, mode);
      return vm.kind === "ring" ? vm.view : null;
    };

    it("shows each mode's own time, activity and AI time", () => {
      expect(view(full, "work")).toMatchObject({ mode: "work", sec: 20520, active: true, aiSec: 60 });
      expect(view(full, "leisure")).toMatchObject({ mode: "leisure", sec: 6840, active: false, aiSec: 120 });
      expect(view(full, "total")).toMatchObject({ mode: "total", sec: 25000, active: true, aiSec: 180, workShare: 0.75 });
    });

    it("falls back to work on an older server and shows 0:00 in the mode after midnight", () => {
      expect(view(data, "leisure")).toMatchObject({ mode: "work", sec: 20520 });
      expect(view(full, "leisure", "2026-03-10")).toMatchObject({ mode: "leisure", sec: 0 });
      expect(view(full, "total", "2026-03-10")).toMatchObject({ mode: "total", sec: 0, workShare: 1 });
    });

    it("cycles work, leisure, total and parses unknown values as work", () => {
      expect([nextMode("work"), nextMode("leisure"), nextMode("total")]).toEqual(["leisure", "total", "work"]);
      expect([parseMode("total"), parseMode("x"), parseMode(undefined)]).toEqual(["total", "work", "work"]);
    });
  });
});

describe("project entries", async () => {
  const { nextEntry, parseEntry, entryCycle } = await import("../src/state.js");
  const P1 = "11111111-1111-4111-8111-111111111111";
  const data = {
    date: "2026-03-09", workSeconds: 7200, isActive: true, currentSessionSeconds: 0,
    leisure: { seconds: 0, isActive: false }, total: { seconds: 7200, isActive: true },
    projects: [{ id: P1, name: "Acme", color: "#2bb3a3", isDefault: true, seconds: 3600 }], noProjectSeconds: 1800,
  };
  const s = applyResult(INITIAL_STATE, { kind: "ok", data });
  const settings = { ...DEFAULT_SETTINGS, serverUrl: "https://a.app", token: "t" };

  it("cycles through the projects only when enabled", () => {
    expect(entryCycle(s, false)).toEqual(["work", "leisure", "total"]);
    expect(entryCycle(s, true)).toEqual(["work", P1, "none", "leisure", "total"]);
    expect(nextEntry("work", s, true)).toBe(P1);
    expect(nextEntry(P1, s, false)).toBe("work");
  });

  it("parses stored entries", () => {
    expect([parseEntry(P1.toUpperCase()), parseEntry("none"), parseEntry("total"), parseEntry("x")]).toEqual([P1, "none", "total", "work"]);
  });

  it("shows a project's time in its color, and work for a project that's gone", () => {
    const vm = toViewModel(s, settings, "2026-03-09", P1);
    expect(vm).toMatchObject({ kind: "ring", view: { mode: "project", sec: 3600, color: "#2bb3a3", label: "Acme" } });
    expect(toViewModel(s, settings, "2026-03-09", "none")).toMatchObject({ view: { sec: 1800, label: "Kein Projekt" } });
    expect(toViewModel(s, settings, "2026-03-09", "22222222-2222-4222-8222-222222222222")).toMatchObject({ view: { mode: "work", sec: 7200 } });
  });
});
