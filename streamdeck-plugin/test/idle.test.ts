import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { IDLE_THRESHOLD_SECONDS, isIdle, parseIdleSeconds, readIdleSeconds } from "../src/idle.js";

const sample = readFileSync(new URL("./fixtures/ioreg-iohidsystem.txt", import.meta.url), "utf8");

describe("idle", () => {
  it("parses HIDIdleTime (nanoseconds) from real ioreg output", () => {
    expect(parseIdleSeconds(sample)).toBeCloseTo(10.301154625, 6);
  });

  it("returns null when the key is missing or output is garbage", () => {
    expect(parseIdleSeconds("")).toBeNull();
    expect(parseIdleSeconds("nothing here")).toBeNull();
    expect(parseIdleSeconds('"HIDIdleTime" = abc')).toBeNull();
  });

  it("uses a 5 minute threshold, idle only when strictly above it", () => {
    expect(IDLE_THRESHOLD_SECONDS).toBe(300);
    expect(isIdle(300)).toBe(false);
    expect(isIdle(301)).toBe(true);
    expect(isIdle(0)).toBe(false);
  });

  it("treats unreadable idle time as active", () => {
    expect(isIdle(null)).toBe(false);
  });

  it("reads through an injected process runner and returns null when it fails", async () => {
    expect(await readIdleSeconds(async () => sample)).toBeCloseTo(10.3, 1);
    expect(await readIdleSeconds(async () => { throw new Error("ENOENT"); })).toBeNull();
    expect(await readIdleSeconds(async () => "garbage")).toBeNull();
  });
});
