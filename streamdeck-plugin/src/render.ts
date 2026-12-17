/**
 * Pure rendering of the "hour ring" key image (variant D of the prototype,
 * https://claude.ai/artifact/PkbGGU4Ld8N4GTouaPrFoM) as a 144 x 144 SVG string.
 */

import { DEFAULT_SETTINGS, type PluginSettings } from "./settings.js";
import type { Mode, ViewModel } from "./state.js";

export type FontSizes = Pick<PluginSettings, "timeFontSize" | "aiFontSize" | "percentFontSize">;

export interface RingView {
  /** What is counted; default work. Only work has percentage and overtime. */
  mode?: Mode | "project";
  /** Project mode: the ring's color and the name below the time. */
  color?: string;
  label?: string;
  /** Total mode: share of work in work + leisure, splits the ring's color. */
  workShare?: number;
  /** Today's time in this mode in seconds. */
  sec: number;
  /** Daily target in seconds (100 %). */
  target: number;
  /** Whether a work session is running right now. */
  active: boolean;
  /** Today's time in AI tools in seconds; below a minute (or absent) hides the AI ring and value. */
  aiSec?: number;
}

const FONT = "-apple-system, 'SF Pro Display', 'Helvetica Neue', Arial, sans-serif";
type Palette = { fg: string; muted: string; work: string; leisure: string; track: string; good: string; over: string; sep: string; ai: string };
const LIVE: Palette = { fg: "#ffffff", muted: "#8d939c", work: "#3987e5", leisure: "#d95926", track: "#1b2532", good: "#34c26a", over: "#e5534b", sep: "#000000", ai: "#ffffff" };
const GREY: Palette = { fg: "#8a8a8a", muted: "#5c5c5c", work: "#4a4a4a", leisure: "#707070", track: "#1a1a1a", good: "#6a6a6a", over: "#7a7a7a", sep: "#000000", ai: "#9a9a9a" };

/** A color for SVG attributes: `#rrggbb` only, anything else becomes `fallback`. */
export const safeColor = (value: string | undefined, fallback: string) =>
  value && /^#[0-9a-f]{6}$/i.test(value) ? value : fallback;

export function formatHm(sec: number): string {
  const m = Math.floor(sec / 60);
  return `${Math.floor(m / 60)}:${String(m % 60).padStart(2, "0")}`;
}

const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;");

function text(x: number, y: number, size: number, fill: string, str: string, weight = 700): string {
  return `<text x="${x}" y="${y}" font-family="${FONT}" font-size="${size}" font-weight="${weight}" fill="${fill}" text-anchor="middle">${esc(str)}</text>`;
}

/** Rough upper bound of a text's width in em (bold SF / Helvetica). */
function widthEm(str: string): number {
  let w = 0;
  for (const ch of str) w += ":I ilrt".includes(ch) ? 0.3 : ch === "%" ? 0.9 : ch === "A" ? 0.7 : 0.63;
  return w;
}

const CAP = 0.72; // digit height in em

/**
 * The largest size up to `wanted` at which `str` stays inside a circle of
 * `radius`. `nearEdge` is how far the text's edge facing the center is from
 * the center; null means the text is centered itself.
 */
function fitSize(str: string, wanted: number, radius: number, nearEdge: number | null): number {
  for (let size = wanted; size > 8; size -= 0.5) {
    const farEdge = nearEdge === null ? (size * CAP) / 2 : nearEdge + size * CAP;
    if (farEdge < radius && widthEm(str) * size <= 2 * Math.sqrt(radius ** 2 - farEdge ** 2)) return size;
  }
  return 8;
}

export function renderRing(view: RingView, C: Palette = LIVE, fonts: FontSizes = DEFAULT_SETTINGS): string {
  const r = 60, cx = 72, cy = 72, sw = 11;
  // The AI ring sits inside the work ring, on the same scale (full = daily target).
  const aiR = 49, aiSw = 5;
  const aiSec = view.aiSec && view.aiSec >= 60 ? view.aiSec : 0;
  const sepHalf = 6; // just covers the work ring, so it never cuts the AI ring
  const pct = Math.min(view.sec / view.target, 1);
  const mode = view.mode ?? "work";
  const overPct = mode === "work" ? Math.max(Math.min((view.sec - view.target) / view.target, 1), 0) : 0;

  let seps = "";
  for (let h = 0; h * 3600 < view.target; h++) {
    const a = ((h * 3600) / view.target) * 2 * Math.PI - Math.PI / 2;
    const x1 = cx + (r - sepHalf) * Math.cos(a), y1 = cy + (r - sepHalf) * Math.sin(a);
    const x2 = cx + (r + sepHalf) * Math.cos(a), y2 = cy + (r + sepHalf) * Math.sin(a);
    seps += `<line x1="${x1.toFixed(1)}" y1="${y1.toFixed(1)}" x2="${x2.toFixed(1)}" y2="${y2.toFixed(1)}" stroke="${C.sep}" stroke-width="3"/>`;
  }
  const arc = (p: number, col: string, r: number, sw: number) => {
    const circ = 2 * Math.PI * r;
    return p <= 0
      ? ""
      : `<circle cx="${cx}" cy="${cy}" r="${r}" fill="none" stroke="${col}" stroke-width="${sw}" stroke-dasharray="${(circ * p).toFixed(2)} ${circ.toFixed(2)}" transform="rotate(-90 ${cx} ${cy})"/>`;
  };
  const track = (r: number, sw: number) => `<circle cx="${cx}" cy="${cy}" r="${r}" fill="none" stroke="${C.track}" stroke-width="${sw}"/>`;

  const over = mode === "work" ? view.sec - view.target : 0;
  const time = formatHm(view.sec);
  const worked =
    mode === "project"
      ? arc(pct, C === LIVE ? safeColor(view.color, C.work) : C.work, r, sw)
      : mode === "work"
      ? arc(pct, C.work, r, sw)
      : arc(pct, C.leisure, r, sw) + (mode === "total" ? arc(pct * (view.workShare ?? 1), C.work, r, sw) : "");

  // Three centered lines inside the innermost ring: AI value, time, percent (or the mode).
  const textRadius = (aiSec ? aiR - aiSw / 2 : r - sw / 2) - 2;
  const gap = 7;
  const timeSize = fitSize(time, fonts.timeFontSize, textRadius, null);
  const timeHalf = (timeSize * CAP) / 2;
  const aiStr = "AI " + formatHm(aiSec);
  const aiSize = fitSize(aiStr, fonts.aiFontSize, textRadius, timeHalf + gap);
  let label = view.label ?? "";
  // A long project name is cut rather than shrunk to an unreadable size.
  while (mode === "project" && label.length > 3 && fitSize(label, fonts.percentFontSize, textRadius, ((fitSize(time, fonts.timeFontSize, textRadius, null) * CAP) / 2) + 7) < 11) {
    label = label.slice(0, -2).trimEnd() + "…";
  }
  const subStr =
    mode === "project" ? label
    : mode === "leisure" ? "Leisure" : mode === "total" ? "Total" : over > 0 ? "+" + formatHm(over) : Math.round(pct * 100) + " %";
  const subSize = fitSize(subStr, fonts.percentFontSize, textRadius, timeHalf + gap);
  const y = (v: number) => Math.round(v * 10) / 10;
  const subColor = over > 0 ? C.over : mode === "project" && C === LIVE ? safeColor(view.color, C.muted) : C.muted;
  const sub = text(72, y(cy + timeHalf + gap + subSize * CAP), subSize, subColor, subStr, mode === "project" ? 700 : 600);

  return (
    `<svg viewBox="0 0 144 144" xmlns="http://www.w3.org/2000/svg"><rect width="144" height="144" fill="#000"/>` +
    track(r, sw) + worked + arc(overPct, C.over, r, sw) + seps +
    (aiSec ? track(aiR, aiSw) + arc(Math.min(aiSec / view.target, 1), C.ai, aiR, aiSw) + text(72, y(cy - timeHalf - gap), aiSize, C.ai, aiStr) : "") +
    `<circle cx="12" cy="12" r="6" fill="${view.active ? C.good : C.muted}"/>` +
    text(72, y(cy + timeHalf), timeSize, C.fg, time) + sub +
    `</svg>`
  );
}

const svgDoc = (inner: string) =>
  `<svg viewBox="0 0 144 144" xmlns="http://www.w3.org/2000/svg"><rect width="144" height="144" fill="#000"/>${inner}</svg>`;

const OFFLINE_BADGE = `<g transform="translate(130 14)"><circle r="11" fill="#2a1414"/><path d="M-5 -5 L5 5 M5 -5 L-5 5" stroke="#e5534b" stroke-width="2.6" stroke-linecap="round"/></g>`;

function unconfigured(): string {
  const ticks = [0, 45, 90, 135, 180, 225, 270, 315]
    .map((a) => `<line x1="0" y1="-19" x2="0" y2="-26" transform="rotate(${a})" stroke-linecap="round"/>`)
    .join("");
  return svgDoc(
    `<g transform="translate(72 52)" fill="none" stroke="#8d939c" stroke-width="5"><circle r="15"/>${ticks}</g>` +
      text(72, 108, 17, "#ffffff", "Einrichten", 600) +
      text(72, 128, 12, "#8d939c", "URL + Token fehlen", 500),
  );
}

function unauthorized(): string {
  return svgDoc(
    `<rect x="54" y="46" width="36" height="28" rx="5" fill="#f2b33d"/><path d="M61 46 V38 a11 11 0 0 1 22 0 V46" fill="none" stroke="#f2b33d" stroke-width="5"/>` +
      text(72, 106, 17, "#f2b33d", "Token prüfen", 600) +
      text(72, 126, 12, "#8d939c", "Server meldet 401", 500),
  );
}

/** Renders whatever the state module decided the key should show. */
export function renderViewModel(vm: ViewModel, fonts: FontSizes = DEFAULT_SETTINGS): string {
  switch (vm.kind) {
    case "unconfigured":
      return unconfigured();
    case "unauthorized":
      return unauthorized();
    case "ring": {
      const ring = renderRing(vm.view, vm.offline ? GREY : LIVE, fonts);
      return vm.offline ? ring.replace("</svg>", `${OFFLINE_BADGE}</svg>`) : ring;
    }
  }
}
