import { describe, expect, it } from "vitest";
import {
  aiIntervalsByTool,
  anyAiIntervals,
  clipAiToSessions,
  combineAiOverlays,
  intersectSessions,
} from "../src/aiAttribution.js";
import type { StampedEvent, WorkSession } from "../src/types.js";

const SEC = 1000;
const MIN = 60 * SEC;
const POLL = 30 * SEC;
const IDLE = 30 * MIN;

const ev = (timestamp: number, aiTool: string | null = null): StampedEvent => ({ timestamp, workType: null, aiTool });
const s = (start: number, end: number): WorkSession => ({ start, end });

describe("aiIntervalsByTool", () => {
  it("covers the poll interval before an AI event", () => {
    const result = aiIntervalsByTool([ev(10 * MIN, "Claude Code")], POLL, IDLE);
    expect(result.get("Claude Code")).toEqual([s(10 * MIN - POLL, 10 * MIN)]);
  });

  it("ignores events without a tool and events from trackers that don't report one", () => {
    const events: StampedEvent[] = [ev(MIN), { timestamp: 2 * MIN, workType: null }, ev(3 * MIN, null)];
    expect(aiIntervalsByTool(events, POLL, IDLE).size).toBe(0);
  });

  it("bridges consecutive events of the same tool within the idle threshold (reading an answer)", () => {
    const result = aiIntervalsByTool([ev(0, "ChatGPT"), ev(5 * MIN, "ChatGPT")], POLL, IDLE);
    expect(result.get("ChatGPT")).toEqual([s(-POLL, 5 * MIN)]);
  });

  it("bridges a gap of exactly the idle threshold but not a longer one", () => {
    const exact = aiIntervalsByTool([ev(0, "A"), ev(IDLE, "A")], POLL, IDLE);
    expect(exact.get("A")).toEqual([s(-POLL, IDLE)]);

    const longer = aiIntervalsByTool([ev(0, "A"), ev(IDLE + SEC, "A")], POLL, IDLE);
    expect(longer.get("A")).toEqual([s(-POLL, 0), s(IDLE + SEC - POLL, IDLE + SEC)]);
  });

  it("does not bridge across an event of another tool or without one", () => {
    const withOther = aiIntervalsByTool([ev(0, "A"), ev(5 * MIN, "B"), ev(10 * MIN, "A")], POLL, IDLE);
    expect(withOther.get("A")).toEqual([s(-POLL, 0), s(10 * MIN - POLL, 10 * MIN)]);
    expect(withOther.get("B")).toEqual([s(5 * MIN - POLL, 5 * MIN)]);

    const withPlain = aiIntervalsByTool([ev(0, "A"), ev(5 * MIN), ev(10 * MIN, "A")], POLL, IDLE);
    expect(withPlain.get("A")).toEqual([s(-POLL, 0), s(10 * MIN - POLL, 10 * MIN)]);
  });

  it("merges the poll windows of back-to-back events into one interval, whatever the input order", () => {
    const result = aiIntervalsByTool([ev(60 * SEC, "A"), ev(0, "A"), ev(30 * SEC, "A")], POLL, IDLE);
    expect(result.get("A")).toEqual([s(-POLL, 60 * SEC)]);
  });
});

describe("intersectSessions", () => {
  it("returns the overlaps", () => {
    expect(intersectSessions([s(0, 10), s(20, 30)], [s(5, 25)])).toEqual([s(5, 10), s(20, 25)]);
  });

  it("drops zero-length overlaps and handles empty input", () => {
    expect(intersectSessions([s(0, 10)], [s(10, 20)])).toEqual([]);
    expect(intersectSessions([], [s(0, 10)])).toEqual([]);
    expect(intersectSessions([s(0, 10)], [])).toEqual([]);
  });

  it("is symmetric and tolerates unsorted, overlapping input", () => {
    const a = [s(20, 30), s(0, 12), s(10, 15)];
    const b = [s(14, 22), s(1, 2)];
    expect(intersectSessions(a, b)).toEqual([s(1, 2), s(14, 15), s(20, 22)]);
    expect(intersectSessions(b, a)).toEqual(intersectSessions(a, b));
  });
});

describe("clipAiToSessions", () => {
  it("keeps AI time inside sessions only and drops tools left without time", () => {
    const byTool = new Map([
      ["A", [s(0, 10), s(50, 60)]],
      ["B", [s(100, 110)]],
    ]);
    const clipped = clipAiToSessions([s(5, 55)], byTool);
    expect(clipped.get("A")).toEqual([s(5, 10), s(50, 55)]);
    expect(clipped.has("B")).toBe(false);
  });
});

describe("combineAiOverlays", () => {
  it("counts a minute once per tool and once in total across devices", () => {
    const device1 = new Map([["A", [s(0, 10)]]]);
    const device2 = new Map([
      ["A", [s(5, 15)]],
      ["B", [s(8, 12)]],
    ]);
    const overlay = combineAiOverlays([device1, device2]);
    expect(overlay.byTool.get("A")).toEqual([s(0, 15)]);
    expect(overlay.byTool.get("B")).toEqual([s(8, 12)]);
    expect(overlay.total).toEqual([s(0, 15)]);
  });

  it("is empty without input", () => {
    expect(combineAiOverlays([])).toEqual({ total: [], byTool: new Map() });
  });
});

describe("anyAiIntervals", () => {
  it("unions all tools", () => {
    const byTool = new Map([
      ["A", [s(0, 10)]],
      ["B", [s(10, 20), s(30, 40)]],
    ]);
    expect(anyAiIntervals(byTool)).toEqual([s(0, 20), s(30, 40)]);
  });
});
