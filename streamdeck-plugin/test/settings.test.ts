import { describe, expect, it } from "vitest";
import { DEFAULT_SETTINGS, applySettings, isConfigured } from "../src/settings.js";

describe("settings", () => {
  it("starts with 8 h target, 60 s interval and no server/token", () => {
    expect(DEFAULT_SETTINGS).toEqual({
      serverUrl: "", token: "", targetHours: 8, intervalSeconds: 60, timeFontSize: 36, aiFontSize: 17, percentFontSize: 17,
    });
  });

  it("keeps defaults when only URL and token are entered", () => {
    const s = applySettings(DEFAULT_SETTINGS, { serverUrl: "https://example.vercel.app", token: "abc" });
    expect(s.targetHours).toBe(8);
    expect(s.intervalSeconds).toBe(60);
    expect(isConfigured(s)).toBe(true);
  });

  it("is not configured without URL or without token", () => {
    expect(isConfigured({ ...DEFAULT_SETTINGS, token: "abc" })).toBe(false);
    expect(isConfigured({ ...DEFAULT_SETTINGS, serverUrl: "https://x.app" })).toBe(false);
  });

  it("rejects a target above 16 h and keeps the previous one", () => {
    const prev = { ...DEFAULT_SETTINGS, targetHours: 6 };
    expect(applySettings(prev, { targetHours: 20 }).targetHours).toBe(6);
  });

  it("rejects a target below 1 h, off the half-hour grid, or not a number", () => {
    const prev = { ...DEFAULT_SETTINGS, targetHours: 7 };
    for (const bad of [0.5, 0, -3, 7.25, "8", null, Number.NaN]) {
      expect(applySettings(prev, { targetHours: bad }).targetHours, String(bad)).toBe(7);
    }
  });

  it("accepts half-hour targets in range", () => {
    for (const ok of [1, 7.5, 8, 16]) {
      expect(applySettings(DEFAULT_SETTINGS, { targetHours: ok }).targetHours).toBe(ok);
    }
  });

  it("limits the interval to 15 to 900 s", () => {
    const prev = { ...DEFAULT_SETTINGS, intervalSeconds: 30 };
    expect(applySettings(prev, { intervalSeconds: 14 }).intervalSeconds).toBe(30);
    expect(applySettings(prev, { intervalSeconds: 901 }).intervalSeconds).toBe(30);
    expect(applySettings(prev, { intervalSeconds: 15 }).intervalSeconds).toBe(15);
    expect(applySettings(prev, { intervalSeconds: 900 }).intervalSeconds).toBe(900);
    expect(applySettings(prev, { intervalSeconds: 60.5 }).intervalSeconds).toBe(30);
  });

  it("limits the text sizes and rejects anything else", () => {
    expect(applySettings(DEFAULT_SETTINGS, { timeFontSize: 44, aiFontSize: 10, percentFontSize: 22 })).toMatchObject({
      timeFontSize: 44, aiFontSize: 10, percentFontSize: 22,
    });
    for (const bad of [0, 99, 20.5, "20", null]) {
      const s = applySettings(DEFAULT_SETTINGS, { timeFontSize: bad, aiFontSize: bad, percentFontSize: bad });
      expect(s, String(bad)).toEqual(DEFAULT_SETTINGS);
    }
  });

  it("accepts https URLs and http://localhost only, and strips trailing slashes", () => {
    expect(applySettings(DEFAULT_SETTINGS, { serverUrl: "https://a.app/" }).serverUrl).toBe("https://a.app");
    expect(applySettings(DEFAULT_SETTINGS, { serverUrl: " http://localhost:3000/ " }).serverUrl).toBe("http://localhost:3000");
    const prev = { ...DEFAULT_SETTINGS, serverUrl: "https://keep.app" };
    for (const bad of ["http://evil.example", "ftp://a.app", "not a url", "javascript:alert(1)"]) {
      expect(applySettings(prev, { serverUrl: bad }).serverUrl, bad).toBe("https://keep.app");
    }
  });

  it("allows clearing URL and token", () => {
    const prev = { ...DEFAULT_SETTINGS, serverUrl: "https://a.app", token: "t" };
    const s = applySettings(prev, { serverUrl: "", token: "" });
    expect(s.serverUrl).toBe("");
    expect(s.token).toBe("");
  });

  it("ignores missing or non-object input", () => {
    expect(applySettings(DEFAULT_SETTINGS, undefined)).toEqual(DEFAULT_SETTINGS);
    expect(applySettings(DEFAULT_SETTINGS, "x")).toEqual(DEFAULT_SETTINGS);
  });
});
