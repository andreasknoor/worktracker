/** Plugin settings (global, one key / one server) with per-field validation. */

export interface PluginSettings {
  serverUrl: string;
  token: string;
  targetHours: number;
  intervalSeconds: number;
}

export const DEFAULT_SETTINGS: PluginSettings = { serverUrl: "", token: "", targetHours: 8, intervalSeconds: 60 };

export function isConfigured(s: PluginSettings): boolean {
  return s.serverUrl !== "" && s.token !== "";
}

/** Normalized URL (no trailing slash), "" for empty input, null when not acceptable. */
function parseServerUrl(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (trimmed === "") return "";
  let url: URL;
  try {
    url = new URL(trimmed);
  } catch {
    return null;
  }
  const ok = url.protocol === "https:" || (url.protocol === "http:" && url.hostname === "localhost");
  if (!ok) return null;
  return trimmed.replace(/\/+$/, "");
}

/**
 * Applies user input on top of the previous settings. Each field is validated
 * on its own; an invalid value is rejected and the previous one stays in effect.
 */
export function applySettings(previous: PluginSettings, raw: unknown): PluginSettings {
  if (typeof raw !== "object" || raw === null) return previous;
  const input = raw as Record<string, unknown>;
  const next = { ...previous };

  if ("serverUrl" in input) {
    const url = parseServerUrl(input.serverUrl);
    if (url !== null) next.serverUrl = url;
  }
  if ("token" in input && typeof input.token === "string") next.token = input.token.trim();

  const target = input.targetHours;
  if (typeof target === "number" && target >= 1 && target <= 16 && Number.isInteger(target * 2)) next.targetHours = target;

  const interval = input.intervalSeconds;
  if (typeof interval === "number" && Number.isInteger(interval) && interval >= 15 && interval <= 900) next.intervalSeconds = interval;

  return next;
}
