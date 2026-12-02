/**
 * Pure rendering of the "hour ring" key image (variant D of the prototype,
 * https://claude.ai/artifact/PkbGGU4Ld8N4GTouaPrFoM) as a 144 x 144 SVG string.
 */

import type { ViewModel } from "./state.js";

export interface RingView {
  /** Today's work time in seconds. */
  sec: number;
  /** Daily target in seconds (100 %). */
  target: number;
  /** Whether a work session is running right now. */
  active: boolean;
  /** Today's time in AI tools in seconds; 0 or absent hides the line. */
  aiSec?: number;
}

const FONT = "-apple-system, 'SF Pro Display', 'Helvetica Neue', Arial, sans-serif";
type Palette = { fg: string; muted: string; work: string; track: string; good: string; over: string; sep: string; ai: string };
const LIVE: Palette = { fg: "#ffffff", muted: "#8d939c", work: "#3987e5", track: "#1b2532", good: "#34c26a", over: "#e5534b", sep: "#000000", ai: "#9085e9" };
const GREY: Palette = { fg: "#8a8a8a", muted: "#5c5c5c", work: "#4a4a4a", track: "#1a1a1a", good: "#6a6a6a", over: "#7a7a7a", sep: "#000000", ai: "#5c5c5c" };

export function formatHm(sec: number): string {
  const m = Math.floor(sec / 60);
  return `${Math.floor(m / 60)}:${String(m % 60).padStart(2, "0")}`;
}

const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;");

function text(x: number, y: number, size: number, fill: string, str: string, weight = 700): string {
  return `<text x="${x}" y="${y}" font-family="${FONT}" font-size="${size}" font-weight="${weight}" fill="${fill}" text-anchor="middle">${esc(str)}</text>`;
}

export function renderRing(view: RingView, C: Palette = LIVE): string {
  const r = 56, cx = 72, cy = 72, sw = 11;
  const circ = 2 * Math.PI * r;
  const pct = Math.min(view.sec / view.target, 1);
  const overPct = Math.max(Math.min((view.sec - view.target) / view.target, 1), 0);

  let seps = "";
  for (let h = 0; h * 3600 < view.target; h++) {
    const a = ((h * 3600) / view.target) * 2 * Math.PI - Math.PI / 2;
    const x1 = cx + (r - sw) * Math.cos(a), y1 = cy + (r - sw) * Math.sin(a);
    const x2 = cx + (r + sw) * Math.cos(a), y2 = cy + (r + sw) * Math.sin(a);
    seps += `<line x1="${x1.toFixed(1)}" y1="${y1.toFixed(1)}" x2="${x2.toFixed(1)}" y2="${y2.toFixed(1)}" stroke="${C.sep}" stroke-width="3"/>`;
  }
  const arc = (p: number, col: string) =>
    p <= 0
      ? ""
      : `<circle cx="${cx}" cy="${cy}" r="${r}" fill="none" stroke="${col}" stroke-width="${sw}" stroke-dasharray="${(circ * p).toFixed(2)} ${circ.toFixed(2)}" transform="rotate(-90 ${cx} ${cy})"/>`;

  const over = view.sec - view.target;
  const time = formatHm(view.sec);
  const sub =
    over > 0 ? text(72, 104, 15, C.over, "+" + formatHm(over), 600) : text(72, 104, 14, C.muted, Math.round(pct * 100) + " %", 500);

  return (
    `<svg viewBox="0 0 144 144" xmlns="http://www.w3.org/2000/svg"><rect width="144" height="144" fill="#000"/>` +
    `<circle cx="${cx}" cy="${cy}" r="${r}" fill="none" stroke="${C.track}" stroke-width="${sw}"/>` +
    arc(pct, C.work) + arc(overPct, C.over) + seps +
    `<circle cx="72" cy="45" r="4.5" fill="${view.active ? C.good : C.muted}"/>` +
    text(72, 84, time.length > 4 ? 30 : 36, C.fg, time) + sub +
    (view.aiSec && view.aiSec >= 60 ? text(72, 124, 12, C.ai, "AI " + formatHm(view.aiSec), 600) : "") +
    `</svg>`
  );
}

const svgDoc = (inner: string) =>
  `<svg viewBox="0 0 144 144" xmlns="http://www.w3.org/2000/svg"><rect width="144" height="144" fill="#000"/>${inner}</svg>`;

const OFFLINE_BADGE = `<g transform="translate(122 20)"><circle r="11" fill="#2a1414"/><path d="M-5 -5 L5 5 M5 -5 L-5 5" stroke="#e5534b" stroke-width="2.6" stroke-linecap="round"/></g>`;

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
export function renderViewModel(vm: ViewModel): string {
  switch (vm.kind) {
    case "unconfigured":
      return unconfigured();
    case "unauthorized":
      return unauthorized();
    case "ring": {
      const ring = renderRing(vm.view, vm.offline ? GREY : LIVE);
      return vm.offline ? ring.replace("</svg>", `${OFFLINE_BADGE}</svg>`) : ring;
    }
  }
}
