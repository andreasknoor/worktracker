import { describe, expect, it } from "vitest";
import { DEFAULT_SETTINGS } from "../src/settings.js";
import { INITIAL_STATE, applyResult, toViewModel } from "../src/state.js";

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
      view: { sec: 20520, target: 8 * 3600, active: true, aiSec: 0 },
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
      view: { sec: 20520, target: 8 * 3600, active: false, aiSec: 0 },
    });
  });

  it("shows 0:00 offline when there never was a value", () => {
    const s = applyResult(INITIAL_STATE, { kind: "offline" });
    expect(toViewModel(s, configured, "2026-03-09")).toEqual({
      kind: "ring",
      offline: true,
      view: { sec: 0, target: 8 * 3600, active: false, aiSec: 0 },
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
      view: { sec: 0, target: 8 * 3600, active: false, aiSec: 0 },
    });
  });

  it("prefers the setup screen over any state once settings are cleared", () => {
    const s = applyResult(INITIAL_STATE, { kind: "ok", data });
    expect(toViewModel(s, DEFAULT_SETTINGS, "2026-03-09")).toEqual({ kind: "unconfigured" });
  });
});
