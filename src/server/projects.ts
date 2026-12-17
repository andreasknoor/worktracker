import { NO_PROJECT, type ProjectChoice } from "@worktracker/core";
import type { Project } from "./repositories/types.js";

/**
 * Input validation and response shapes for projects
 * (docs/PLAN_PROJECT_TRACKING.md). Kept apart from the routes in `app.ts`.
 */

export const PROJECT_NAME_MAX_LENGTH = 40;

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const COLOR_PATTERN = /^#[0-9a-fA-F]{6}$/;

export function isProjectId(value: unknown): value is string {
  return typeof value === "string" && UUID_PATTERN.test(value);
}

/** A valid project name, trimmed, or null: 1–40 characters, no control characters. */
export function normalizeProjectName(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (trimmed.length === 0 || trimmed.length > PROJECT_NAME_MAX_LENGTH) return null;
  if (/[\u0000-\u001f\u007f-\u009f]/.test(trimmed)) return null;
  return trimmed;
}

/** A "#rrggbb" color in lower case, or null. */
export function normalizeProjectColor(value: unknown): string | null {
  return typeof value === "string" && COLOR_PATTERN.test(value) ? value.toLowerCase() : null;
}

/**
 * The `project` field of `POST /api/events`: missing/null or `{ mode:
 * "default" }` = follow the default, `{ mode: "none" }` = explicitly no
 * project, `{ mode: "project", id }` = that project (well-formed id; whether
 * it exists is checked by the caller). Anything else: an error message.
 */
export function parseProjectChoice(value: unknown): ProjectChoice | { error: string } {
  if (value === undefined || value === null) return null;
  const invalid = { error: 'project must be { "mode": "default" | "none" } or { "mode": "project", "id": "<uuid>" }' };
  if (typeof value !== "object" || Array.isArray(value)) return invalid;
  const { mode, id } = value as { mode?: unknown; id?: unknown };
  if (mode === "default") return null;
  if (mode === "none") return NO_PROJECT;
  if (mode === "project" && isProjectId(id)) return id.toLowerCase();
  return invalid;
}

export function projectResponse(project: Project, defaultProjectId: string | null) {
  return {
    id: project.id,
    name: project.name,
    color: project.color,
    sortOrder: project.sortOrder,
    archived: project.archivedAt !== null,
    isDefault: project.id === defaultProjectId,
  };
}
