/**
 * Local link to the Mac tracker (docs/PLAN_PROJECT_TRACKING.md): the tracker
 * writes its project state to a file and takes switch commands through its
 * `worktracker://` URL scheme. Nothing here talks to the server.
 */

import { execFile } from "node:child_process";
import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";

export interface TrackerProject {
  id: string;
  name: string;
  color: string;
  isDefault: boolean;
}

/** `project-state.json`, version 1. */
export interface TrackerState {
  pid: number;
  /** "default", "none" or a project id. */
  choice: string;
  resolvedProjectId?: string;
  workType: "work" | "leisure" | "server";
  projects: TrackerProject[];
}

export const STATE_DIR = join(homedir(), "Library", "Application Support", "WorkTracker");
export const STATE_FILE_NAME = "project-state.json";

function isTrackerProject(value: unknown): value is TrackerProject {
  if (typeof value !== "object" || value === null) return false;
  const v = value as Record<string, unknown>;
  return typeof v.id === "string" && typeof v.name === "string" && typeof v.color === "string" && typeof v.isDefault === "boolean";
}

/** The state from the file's text; null for anything but a readable version 1. */
export function parseTrackerState(text: string): TrackerState | null {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return null;
  }
  if (typeof raw !== "object" || raw === null) return null;
  const v = raw as Record<string, unknown>;
  if (
    v.version !== 1 ||
    typeof v.pid !== "number" ||
    typeof v.choice !== "string" ||
    !(v.resolvedProjectId === undefined || v.resolvedProjectId === null || typeof v.resolvedProjectId === "string") ||
    !["work", "leisure", "server"].includes(v.workType as string) ||
    !Array.isArray(v.projects) ||
    !v.projects.every(isTrackerProject)
  ) {
    return null;
  }
  return {
    pid: v.pid,
    choice: v.choice.toLowerCase(),
    ...(typeof v.resolvedProjectId === "string" ? { resolvedProjectId: v.resolvedProjectId.toLowerCase() } : {}),
    workType: v.workType as TrackerState["workType"],
    projects: v.projects.map((p) => ({ ...p, id: p.id.toLowerCase() })),
  };
}

const isRunning = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    // EPERM: the process exists but belongs to someone else.
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
};

/** The tracker's state, or null when it isn't running (no file, unreadable, stale pid). */
export async function readTrackerState(
  path = join(STATE_DIR, STATE_FILE_NAME),
  alive: (pid: number) => boolean = isRunning,
): Promise<TrackerState | null> {
  try {
    const state = parseTrackerState(await readFile(path, "utf8"));
    return state && alive(state.pid) ? state : null;
  } catch {
    return null;
  }
}

/** Asks the tracker to switch, exactly like a click in its menu. */
export function switchTracker(choice: string): Promise<void> {
  const url = `worktracker://project?choice=${encodeURIComponent(choice)}`;
  return new Promise((resolve, reject) => {
    // -g: don't bring the tracker to the front.
    execFile("/usr/bin/open", ["-g", url], (error) => (error ? reject(error) : resolve()));
  });
}
