import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { LONG_PRESS_MS, PressDetector } from "../src/press.js";

describe("PressDetector", () => {
  const short = vi.fn();
  const long = vi.fn();
  let press: PressDetector;
  beforeEach(() => {
    vi.useFakeTimers();
    short.mockClear();
    long.mockClear();
    press = new PressDetector(short, long);
  });
  afterEach(() => vi.useRealTimers());

  it("reports a short press on release", () => {
    press.down();
    vi.advanceTimersByTime(LONG_PRESS_MS - 1);
    expect(short).not.toHaveBeenCalled();
    press.up();
    vi.advanceTimersByTime(LONG_PRESS_MS);
    expect([short.mock.calls.length, long.mock.calls.length]).toEqual([1, 0]);
  });

  it("reports a long press while held, and no short press on release", () => {
    press.down();
    vi.advanceTimersByTime(LONG_PRESS_MS);
    expect(long).toHaveBeenCalledTimes(1);
    press.up();
    expect(short).not.toHaveBeenCalled();
  });

  it("reports nothing once cancelled", () => {
    press.down();
    press.cancel();
    vi.advanceTimersByTime(LONG_PRESS_MS);
    press.up();
    expect([short.mock.calls.length, long.mock.calls.length]).toEqual([0, 0]);
  });
});
