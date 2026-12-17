import { describe, expect, it } from "vitest";
import type { ClassifiedSlice } from "../src/classification.js";
import {
  attributeProjects,
  defaultProjectAt,
  matchesProjectFilter,
  projectChoiceAt,
  projectChoiceChangesFromEvents,
  workTimeByProject,
  type ProjectSlice,
} from "../src/projectAttribution.js";
import { NO_PROJECT, type DefaultProjectChange, type StampedEvent } from "../src/types.js";

const P1 = "11111111-1111-4111-8111-111111111111";
const P2 = "22222222-2222-4222-8222-222222222222";

const work = (start: number, end: number): ClassifiedSlice => ({ start, end, date: "2026-03-09", workType: "work" });
const leisure = (start: number, end: number): ClassifiedSlice => ({ start, end, date: "2026-03-09", workType: "leisure" });
const ev = (timestamp: number, projectChoice?: string | null): StampedEvent =>
  projectChoice === undefined ? { timestamp, workType: null } : { timestamp, workType: null, projectChoice };
const strip = (slices: readonly ProjectSlice[]) => slices.map(({ start, end, projectId }) => ({ start, end, projectId }));

describe("projectChoiceChangesFromEvents", () => {
  it("keeps one change per run, treating a missing choice as 'follow the default'", () => {
    const events = [ev(30, P1), ev(10), ev(20, null), ev(40, P1), ev(50, NO_PROJECT)];
    expect(projectChoiceChangesFromEvents(events)).toEqual([
      { effectiveFrom: 10, choice: null },
      { effectiveFrom: 30, choice: P1 },
      { effectiveFrom: 50, choice: NO_PROJECT },
    ]);
  });

  it("yields nothing for no events", () => {
    expect(projectChoiceChangesFromEvents([])).toEqual([]);
  });
});

describe("projectChoiceAt / defaultProjectAt", () => {
  it("is 'follow the default' before the first change", () => {
    expect(projectChoiceAt([{ effectiveFrom: 10, choice: P1 }], 5)).toBeNull();
    expect(projectChoiceAt([{ effectiveFrom: 10, choice: P1 }], 10)).toBe(P1);
  });

  it("has no default before the first history row (never backdated)", () => {
    const history: DefaultProjectChange[] = [
      { effectiveFrom: 100, projectId: P1 },
      { effectiveFrom: 200, projectId: null },
      { effectiveFrom: 200, projectId: P2 },
    ];
    expect(defaultProjectAt(history, 50)).toBeNull();
    expect(defaultProjectAt(history, 150)).toBe(P1);
    expect(defaultProjectAt(history, 200)).toBe(P2); // the later of two rows at the same instant wins
    expect(defaultProjectAt([], 150)).toBeNull();
  });
});

describe("attributeProjects", () => {
  it("is 'no project' everywhere without choices and without a default (all existing data)", () => {
    expect(strip(attributeProjects([work(0, 100)], [], []))).toEqual([{ start: 0, end: 100, projectId: null }]);
  });

  it("follows the default in effect at the time, never the current one", () => {
    const history: DefaultProjectChange[] = [
      { effectiveFrom: 40, projectId: P1 },
      { effectiveFrom: 70, projectId: P2 },
    ];
    expect(strip(attributeProjects([work(0, 100)], [], history))).toEqual([
      { start: 0, end: 40, projectId: null },
      { start: 40, end: 70, projectId: P1 },
      { start: 70, end: 100, projectId: P2 },
    ]);
  });

  it("lets an explicit choice win over the default, including an explicit 'no project'", () => {
    const history: DefaultProjectChange[] = [{ effectiveFrom: 0, projectId: P1 }];
    const choices = [
      { effectiveFrom: 0, choice: null },
      { effectiveFrom: 30, choice: P2 },
      { effectiveFrom: 60, choice: NO_PROJECT },
    ];
    expect(strip(attributeProjects([work(0, 90)], choices, history))).toEqual([
      { start: 0, end: 30, projectId: P1 },
      { start: 30, end: 60, projectId: P2 },
      { start: 60, end: 90, projectId: null },
    ]);
  });

  it("never gives leisure time a project", () => {
    const history: DefaultProjectChange[] = [{ effectiveFrom: 0, projectId: P1 }];
    const choices = [{ effectiveFrom: 0, choice: P2 }];
    expect(strip(attributeProjects([leisure(0, 50), work(50, 80)], choices, history))).toEqual([
      { start: 0, end: 50, projectId: null },
      { start: 50, end: 80, projectId: P2 },
    ]);
  });
});

describe("matchesProjectFilter", () => {
  const slice = (workType: "work" | "leisure", projectId: string | null): ProjectSlice => ({
    start: 0,
    end: 1,
    date: "2026-03-09",
    workType,
    projectId,
  });

  it("keeps work time of the project, or work time without one for NO_PROJECT", () => {
    expect(matchesProjectFilter(slice("work", P1), P1)).toBe(true);
    expect(matchesProjectFilter(slice("work", P2), P1)).toBe(false);
    expect(matchesProjectFilter(slice("work", null), NO_PROJECT)).toBe(true);
    expect(matchesProjectFilter(slice("work", P1), NO_PROJECT)).toBe(false);
    expect(matchesProjectFilter(slice("leisure", null), NO_PROJECT)).toBe(false);
  });
});

describe("workTimeByProject", () => {
  it("merges each project across devices on its own and leaves leisure out", () => {
    const tag = (s: ClassifiedSlice, projectId: string | null): ProjectSlice => ({ ...s, projectId });
    const deviceA = [tag(work(0, 50), P1), tag(work(50, 60), null), tag(leisure(60, 90), null)];
    const deviceB = [tag(work(40, 80), P1), tag(work(80, 100), P2)];
    const result = workTimeByProject([deviceA, deviceB]);
    expect(result.get(P1)).toEqual([{ start: 0, end: 80 }]);
    expect(result.get(P2)).toEqual([{ start: 80, end: 100 }]);
    expect(result.get(null)).toEqual([{ start: 50, end: 60 }]);
  });
});
