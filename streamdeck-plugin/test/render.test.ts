import { describe, expect, it } from "vitest";
import { formatHm, renderRing, renderViewModel } from "../src/render.js";

const H = 3600;
const ring = (sec: number, target = 8 * H, active = true) => renderRing({ sec, target, active });
const count = (svg: string, re: RegExp) => (svg.match(re) ?? []).length;
const separators = (svg: string) => count(svg, /<line [^>]*stroke="#000000" stroke-width="3"\/>/g);

describe("formatHm", () => {
  it("formats seconds as h:mm", () => {
    expect(formatHm(0)).toBe("0:00");
    expect(formatHm(5 * H + 42 * 60)).toBe("5:42");
    expect(formatHm(9 * H + 30 * 60)).toBe("9:30");
  });
});

describe("ring", () => {
  it("shows time and percentage on a normal day (5:42 of 8 h = 71 %)", () => {
    const svg = ring(5 * H + 42 * 60);
    expect(svg).toContain(">5:42<");
    expect(svg).toContain(">71 %<");
  });

  it("shows an empty ring on 0:00", () => {
    const svg = ring(0);
    expect(svg).toContain(">0:00<");
    expect(svg).toContain(">0 %<");
    expect(svg).not.toContain("#3987e5"); // no work arc
  });

  it("has one segment per full hour of the target", () => {
    expect(separators(ring(0, 8 * H))).toBe(8);
    expect(separators(ring(0, 6 * H))).toBe(6);
  });

  it("gives a half-hour target a final half-size segment", () => {
    expect(separators(ring(0, 7.5 * H))).toBe(8);
  });

  it("draws overtime as a full ring plus a red second lap and +h:mm in red", () => {
    const svg = ring(9 * H + 30 * 60);
    expect(svg).toContain(">9:30<");
    expect(svg).toMatch(/fill="#e5534b"[^>]*>\+1:30</);
    // second lap = 1.5/8 of the circumference
    const circ = 2 * Math.PI * 60;
    expect(svg).toContain(`stroke-dasharray="${(circ * (1.5 / 8)).toFixed(2)} ${circ.toFixed(2)}"`);
    // work arc is complete
    expect(svg).toContain(`stroke-dasharray="${circ.toFixed(2)} ${circ.toFixed(2)}"`);
  });

  it("colors the dot green while a session runs and grey otherwise", () => {
    expect(ring(100, 8 * H, true)).toContain('r="6" fill="#34c26a"');
    expect(ring(100, 8 * H, false)).toContain('r="6" fill="#8d939c"');
  });

  it("applies the text sizes, shrinking what would not fit", () => {
    const size = (svg: string, t: string) => Number(new RegExp(`font-size="([\\d.]+)"[^>]*>${t}<`).exec(svg)![1]);
    const fonts = { timeFontSize: 44, aiFontSize: 22, percentFontSize: 22 };
    const at = (sec: number, aiSec: number, f = fonts) => renderRing({ sec, target: 8 * H, active: true, aiSec }, undefined, f);
    expect(size(at(10 * H, 0), "10:00")).toBeLessThan(size(at(5 * H, 0), "5:00"));
    // The requested sizes apply when they fit ...
    const small = at(5 * H, H, { timeFontSize: 28, aiFontSize: 12, percentFontSize: 13 });
    expect([size(small, "5:00"), size(small, "AI 1:00"), size(small, "63 %")]).toEqual([28, 12, 13]);
    // ... and are reduced, not drawn over the ring, when they don't.
    expect(size(at(10 * H, 9 * H), "AI 9:00")).toBeLessThan(22);
  });
});

describe("view models", () => {
  const view = { sec: 5 * H, target: 8 * H, active: true };

  it("renders the setup prompt", () => {
    const svg = renderViewModel({ kind: "unconfigured" });
    expect(svg).toContain("Einrichten");
    expect(svg).toContain("URL + Token fehlen");
  });

  it("renders the token prompt", () => {
    const svg = renderViewModel({ kind: "unauthorized" });
    expect(svg).toContain("Token prüfen");
    expect(svg).toContain("Server meldet 401");
  });

  it("renders offline in grey with a badge and no blue or green", () => {
    const svg = renderViewModel({ kind: "ring", view: { ...view, active: false }, offline: true });
    expect(svg).toContain(">5:00<");
    expect(svg).not.toContain("#3987e5");
    expect(svg).not.toContain("#34c26a");
    expect(svg).toContain("translate(130 14)"); // offline badge
  });

  it("renders online in normal colors without a badge", () => {
    const svg = renderViewModel({ kind: "ring", view, offline: false });
    expect(svg).toContain("#3987e5");
    expect(svg).not.toContain("translate(130 14)");
  });
});

describe("AI ring", () => {
  const base = { sec: 5 * H, target: 8 * H, active: true };
  it("shows today's AI time above the work time", () => {
    expect(renderRing({ ...base, aiSec: 90 * 60 })).toContain("AI 1:30");
  });
  it("draws the AI ring on the scale of the daily target", () => {
    const circ = 2 * Math.PI * 49;
    expect(renderRing({ ...base, aiSec: 2 * H })).toContain(`stroke-dasharray="${(circ / 4).toFixed(2)} ${circ.toFixed(2)}"`);
  });
  it("keeps the AI ring full beyond the target, with the real value as text", () => {
    const circ = 2 * Math.PI * 49;
    const svg = renderRing({ sec: 11 * H, target: 8 * H, active: true, aiSec: 9 * H });
    expect(svg).toContain(`stroke-dasharray="${circ.toFixed(2)} ${circ.toFixed(2)}"`);
    expect(svg).toContain(">AI 9:00<");
  });
  it("has no AI ring without AI time", () => {
    expect(renderRing(base)).not.toContain('r="49"');
  });
  it("is hidden without AI time (or on an older server)", () => {
    expect(renderRing(base)).not.toContain("AI ");
    expect(renderRing({ ...base, aiSec: 0 })).not.toContain("AI ");
    expect(renderRing({ ...base, aiSec: 30 })).not.toContain("AI ");
  });
});

describe("modes", () => {
  const at = (mode: "leisure" | "total", sec: number, workShare?: number) =>
    renderRing({ mode, sec, target: 8 * H, active: false, workShare });
  it("draws leisure in orange with its name and no percentage", () => {
    const svg = at("leisure", 2 * H);
    expect(svg).toContain("#d95926");
    expect(svg).not.toContain("#3987e5");
    expect(svg).toContain(">Leisure<");
    expect(svg).not.toContain("%");
  });
  it("splits the total ring by work share and has no overtime", () => {
    const circ = 2 * Math.PI * 60;
    const svg = at("total", 4 * H, 0.75);
    expect(svg).toContain(`stroke="#d95926" stroke-width="11" stroke-dasharray="${(circ / 2).toFixed(2)} `);
    expect(svg).toContain(`stroke="#3987e5" stroke-width="11" stroke-dasharray="${(circ * 0.375).toFixed(2)} `);
    expect(at("total", 10 * H, 0.75)).not.toContain("#e5534b");
  });
});
