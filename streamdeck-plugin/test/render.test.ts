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
    const circ = 2 * Math.PI * 56;
    expect(svg).toContain(`stroke-dasharray="${(circ * (1.5 / 8)).toFixed(2)} ${circ.toFixed(2)}"`);
    // work arc is complete
    expect(svg).toContain(`stroke-dasharray="${circ.toFixed(2)} ${circ.toFixed(2)}"`);
  });

  it("colors the dot green while a session runs and grey otherwise", () => {
    expect(ring(100, 8 * H, true)).toContain('r="4.5" fill="#34c26a"');
    expect(ring(100, 8 * H, false)).toContain('r="4.5" fill="#8d939c"');
  });

  it("uses a smaller font for double-digit hours", () => {
    expect(ring(10 * H)).toContain('font-size="30"');
    expect(ring(5 * H)).toContain('font-size="36"');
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
    expect(svg).toContain("translate(122 20)"); // offline badge
  });

  it("renders online in normal colors without a badge", () => {
    const svg = renderViewModel({ kind: "ring", view, offline: false });
    expect(svg).toContain("#3987e5");
    expect(svg).not.toContain("translate(122 20)");
  });
});

describe("AI share line", () => {
  const base = { sec: 5 * H, target: 8 * H, active: true };
  it("shows today's AI time under the percentage", () => {
    expect(renderRing({ ...base, aiSec: 90 * 60 })).toContain("AI 1:30");
  });
  it("is hidden without AI time (or on an older server)", () => {
    expect(renderRing(base)).not.toContain("AI ");
    expect(renderRing({ ...base, aiSec: 0 })).not.toContain("AI ");
    expect(renderRing({ ...base, aiSec: 30 })).not.toContain("AI ");
  });
});
