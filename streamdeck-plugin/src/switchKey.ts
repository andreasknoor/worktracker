/**
 * The project switch key (prototype section B,
 * https://claude.ai/artifact/5tZBRbG6Tc7fcoRiHPyBzG): which entries it
 * cycles through, which one the tracker has active, and its 144 x 144 SVG.
 */

import type { WidgetToday } from "./api.js";
import { formatHm, safeColor } from "./render.js";
import type { TrackerState } from "./tracker.js";

export interface SwitchEntry {
  /** What `worktracker://project?choice=` gets: "default", "none", "leisure" or a project id. */
  choice: string;
  kind: "project" | "none" | "leisure" | "server";
  name: string;
  color: string;
  isDefault: boolean;
  /** The project's id, for its time today. */
  projectId?: string;
}

const NONE_COLOR = "#b7bcc4";
const LEISURE_COLOR = "#d95926";

const noneEntry: SwitchEntry = { choice: "none", kind: "none", name: "Kein Projekt", color: NONE_COLOR, isDefault: false };
const leisureEntry: SwitchEntry = { choice: "leisure", kind: "leisure", name: "Leisure", color: LEISURE_COLOR, isDefault: false };
const serverEntry: SwitchEntry = { choice: "server", kind: "server", name: "Vom Server", color: NONE_COLOR, isDefault: false };

/** Default project → other projects in order → No project (→ Leisure). */
export function switchCycle(tracker: TrackerState, includeLeisure: boolean): SwitchEntry[] {
  const project = (p: TrackerState["projects"][number]): SwitchEntry => ({
    choice: p.isDefault ? "default" : p.id,
    kind: "project",
    name: p.name,
    color: safeColor(p.color, NONE_COLOR),
    isDefault: p.isDefault,
    projectId: p.id,
  });
  const defaults = tracker.projects.filter((p) => p.isDefault).map(project);
  const others = tracker.projects.filter((p) => !p.isDefault).map(project);
  return [...defaults, ...others, noneEntry, ...(includeLeisure ? [leisureEntry] : [])];
}

/** The entry the tracker stamps right now; not always part of the cycle (leisure, "as defined on server"). */
export function activeEntry(tracker: TrackerState, cycle: SwitchEntry[]): SwitchEntry {
  if (tracker.workType === "leisure") return leisureEntry;
  if (tracker.workType === "server") return serverEntry;
  const byChoice = (choice: string) => cycle.find((e) => e.choice === choice);
  if (tracker.choice === "none") return noneEntry;
  if (tracker.choice === "default") return byChoice("default") ?? noneEntry; // no default set: no project
  return cycle.find((e) => e.projectId === tracker.choice) ?? noneEntry;
}

/** The entry after `from` (the active one, or the one pending); entries outside the cycle start it over. */
export function nextIndex(cycle: SwitchEntry[], fromChoice: string): number {
  const index = cycle.findIndex((e) => e.choice === fromChoice);
  return (index + 1) % cycle.length;
}

/** Today's time of an entry; null while unknown. */
export function entrySeconds(entry: SwitchEntry, today: WidgetToday | null): number | null {
  if (!today) return null;
  switch (entry.kind) {
    case "project":
      return today.projects?.find((p) => p.id.toLowerCase() === entry.projectId)?.seconds ?? (today.projects ? 0 : null);
    case "none":
      return today.noProjectSeconds ?? null;
    case "leisure":
      return today.leisure?.seconds ?? null;
    case "server":
      return null;
  }
}

// ---- Rendering ----

const FONT = "-apple-system, 'SF Pro Display', 'Helvetica Neue', Arial, sans-serif";
const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;");
const text = (x: number, y: number, size: number, fill: string, str: string, weight = 700, extra = "") =>
  `<text x="${x}" y="${y}" font-family="${FONT}" font-size="${size}" font-weight="${weight}" fill="${fill}" text-anchor="middle"${extra}>${esc(str)}</text>`;
const svgDoc = (inner: string) =>
  `<svg viewBox="0 0 144 144" xmlns="http://www.w3.org/2000/svg"><rect width="144" height="144" fill="#000"/>${inner}</svg>`;

/** `color` scaled toward black (`f` < 1) or white (`toWhite`). */
function mix(color: string, f: number, toWhite = false): string {
  const channels = [1, 3, 5].map((i) => parseInt(color.slice(i, i + 2), 16));
  return "#" + channels.map((c) => Math.round(toWhite ? c + (255 - c) * f : c * f).toString(16).padStart(2, "0")).join("");
}

/** Rough width of a bold text in em. */
const widthEm = (str: string) => [...str].reduce((w, ch) => w + (" il.:I".includes(ch) ? 0.3 : ch === ch.toUpperCase() && /\p{L}/u.test(ch) ? 0.72 : 0.6), 0);
const MAX_WIDTH = 120;

/** The name in one line (30 px if it fits), two lines, or cut, centered around `cy`. */
function nameLines(name: string, cy: number): string {
  for (const size of [30, 26, 22]) {
    if (widthEm(name) * size <= MAX_WIDTH) return text(72, cy + size * 0.36, size, "#fff", name);
  }
  const words = name.split(/\s+/);
  if (words.length > 1) {
    for (let cut = 1; cut < words.length; cut++) {
      const [a, b] = [words.slice(0, cut).join(" "), words.slice(cut).join(" ")];
      const size = 18;
      if (widthEm(a) * size <= MAX_WIDTH && widthEm(b) * size <= MAX_WIDTH) {
        return text(72, cy - 4, size, "#fff", a) + text(72, cy + 19, size, "#fff", b);
      }
    }
  }
  let cut = name;
  while (cut.length > 2 && widthEm(cut + "…") * 18 > MAX_WIDTH) cut = cut.slice(0, -1);
  return text(72, cy + 6, 18, "#fff", cut === name ? name : cut.trimEnd() + "…");
}

const OFFLINE_BADGE = `<g transform="translate(128 18)"><circle r="10" fill="#2a1414"/><path d="M-4.5 -4.5 L4.5 4.5 M4.5 -4.5 L-4.5 4.5" stroke="#e5534b" stroke-width="2.4" stroke-linecap="round"/></g>`;

export interface SwitchView {
  entry: SwitchEntry;
  /** Seconds until a pending choice is applied; absent when showing the active entry. */
  pendingSecondsLeft?: number;
  pendingTotalSeconds?: number;
  /** Today's time of the entry; null when unknown. */
  sec: number | null;
  offline: boolean;
}

export function renderSwitch(view: SwitchView): string {
  const { entry } = view;
  const color = entry.color;
  const pending = view.pendingSecondsLeft !== undefined;
  const frame = `<rect x="4" y="4" width="136" height="136" rx="14" fill="${mix(color, pending ? 0.12 : 0.25)}" stroke="${color}" stroke-width="4"${pending ? ' stroke-dasharray="9 7"' : ""}/>`;
  const label = text(72, 32, 12, color, pending ? "WECHSEL ZU" : "▶ AKTIV", 700, ' letter-spacing="1.5"');
  const sub = !pending && entry.isDefault ? text(72, 96, 13, mix(color, 0.55, true), "Standard", 600) : "";
  const nameY = pending ? 72 : sub ? 66 : 72;

  let bottom: string;
  if (pending) {
    const total = view.pendingTotalSeconds ?? 2;
    const left = view.pendingSecondsLeft!;
    const done = Math.max(0, Math.min(1, (total - left) / total));
    bottom =
      text(72, 116, 14, mix(color, 0.6, true), `übernehme in ${left} s`, 600) +
      `<rect x="28" y="126" width="88" height="4" rx="2" fill="${mix(color, 0.3)}"/>` +
      (done > 0 ? `<rect x="28" y="126" width="${(88 * done).toFixed(1)}" height="4" rx="2" fill="${color}"/>` : "");
  } else if (view.offline || view.sec === null) {
    bottom = text(72, 124, 16, "#8d939c", view.offline ? "–:–– offline" : "–:––", 600);
  } else {
    bottom = text(72, 124, 16, "#fff", `${formatHm(view.sec)} heute`, 600);
  }

  return svgDoc(frame + label + nameLines(entry.name, nameY) + sub + bottom + (view.offline && !pending ? OFFLINE_BADGE : ""));
}

/** Tracker not running (or too old to have a state file): a press does nothing. */
export function renderTrackerMissing(lines: [string, string] = ["Tracker", "läuft nicht"]): string {
  return svgDoc(
    `<rect x="4" y="4" width="136" height="136" rx="14" fill="#1a1a1a" stroke="#f2b33d" stroke-width="4"/>` +
      `<path d="M72 30 L96 72 H48 Z" fill="none" stroke="#f2b33d" stroke-width="5" stroke-linejoin="round"/>` +
      `<line x1="72" y1="44" x2="72" y2="57" stroke="#f2b33d" stroke-width="5" stroke-linecap="round"/>` +
      `<circle cx="72" cy="65" r="2.8" fill="#f2b33d"/>` +
      text(72, 102, 16, "#f2b33d", lines[0]) +
      text(72, 122, 16, "#f2b33d", lines[1]),
  );
}
