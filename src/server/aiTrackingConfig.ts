/**
 * Which apps count as "AI tools", maintained in the dashboard and fetched by
 * the Mac tracker (`GET /api/tracker/ai-config`). The tracker matches the
 * frontmost app's bundle id against this list locally and stamps only the
 * matched tool's `name` on its events, so no other app name ever leaves the
 * Mac. The server doesn't need the list to compute anything: event rows carry
 * the tool name as a free label. See docs/PLAN_AI_TOOL_TRACKING.md.
 */

export interface AiAppConfig {
  /** Label stamped on events and shown in the dashboard. */
  name: string;
  /** macOS bundle identifiers of the app (several, if it has shipped under more than one). */
  bundleIds: string[];
}

export interface ClaudeCodeConfig {
  enabled: boolean;
  /** How recent the Claude Code hook heartbeat must be for the time to count. */
  freshnessSeconds: number;
  /** Apps Claude Code runs in (terminals, IDEs, the Claude desktop app's Code tab). */
  hostBundleIds: string[];
}

export interface AiTrackingConfig {
  enabled: boolean;
  apps: AiAppConfig[];
  claudeCode: ClaudeCodeConfig;
}

/** The label the tracker stamps for Claude Code time. */
export const CLAUDE_CODE_TOOL_NAME = "Claude Code";

/** Upper bound for a tool name, on events and in the config. */
export const AI_TOOL_NAME_MAX_LENGTH = 40;

const MAX_APPS = 50;
const MAX_BUNDLE_IDS_PER_APP = 10;
const MAX_HOST_BUNDLE_IDS = 50;
const BUNDLE_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,199}$/;
const MIN_FRESHNESS_SECONDS = 30;
const MAX_FRESHNESS_SECONDS = 86_400;

export const DEFAULT_AI_TRACKING_CONFIG: AiTrackingConfig = {
  enabled: true,
  apps: [
    { name: "Claude", bundleIds: ["com.anthropic.claudefordesktop"] },
    { name: "ChatGPT", bundleIds: ["com.openai.chat", "com.openai.codex"] },
    { name: "Perplexity", bundleIds: ["ai.perplexity.macv3", "ai.perplexity.mac"] },
  ],
  claudeCode: {
    enabled: true,
    freshnessSeconds: 600,
    hostBundleIds: [
      "com.apple.Terminal",
      "com.googlecode.iterm2",
      "com.mitchellh.ghostty",
      "com.microsoft.VSCode",
      "com.todesktop.230313mzl4w4u92",
      "com.anthropic.claudefordesktop",
    ],
  },
};

/**
 * A valid tool name for an event or the config: trimmed, 1–40 characters,
 * no control characters. Returns the trimmed name, or null if invalid.
 */
export function normalizeAiToolName(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (trimmed.length === 0 || trimmed.length > AI_TOOL_NAME_MAX_LENGTH) return null;
  // eslint-free "no control characters" check: C0, DEL and C1 ranges.
  if (/[\u0000-\u001f\u007f-\u009f]/.test(trimmed)) return null;
  return trimmed;
}

/** A valid bundle id, trimmed, or null. */
export function normalizeBundleId(value: unknown): string | null {
  const id = typeof value === "string" ? value.trim() : "";
  return BUNDLE_ID_PATTERN.test(id) ? id : null;
}

function normalizeBundleIds(value: unknown, max: number, label: string): string[] | string {
  if (!Array.isArray(value) || value.length > max) return `${label} must be a list of at most ${max} bundle ids`;
  const ids: string[] = [];
  for (const raw of value) {
    const id = typeof raw === "string" ? raw.trim() : "";
    if (!BUNDLE_ID_PATTERN.test(id)) return `${label} contains an invalid bundle id`;
    if (!ids.includes(id)) ids.push(id);
  }
  return ids;
}

/** Validates and normalizes a config sent by the dashboard. Returns an error message on failure. */
export function parseAiTrackingConfig(input: unknown): AiTrackingConfig | string {
  if (typeof input !== "object" || input === null) return "Body must be a JSON object";
  const body = input as Record<string, unknown>;

  if (typeof body.enabled !== "boolean") return "enabled must be a boolean";

  if (!Array.isArray(body.apps) || body.apps.length > MAX_APPS) return `apps must be a list of at most ${MAX_APPS} apps`;
  const apps: AiAppConfig[] = [];
  const seenNames = new Set<string>();
  for (const raw of body.apps) {
    if (typeof raw !== "object" || raw === null) return "Every app must be an object";
    const app = raw as Record<string, unknown>;
    const name = normalizeAiToolName(app.name);
    if (name === null) return `App names must be 1-${AI_TOOL_NAME_MAX_LENGTH} characters without control characters`;
    const key = name.toLowerCase();
    if (seenNames.has(key)) return `Duplicate app name: ${name}`;
    seenNames.add(key);
    const bundleIds = normalizeBundleIds(app.bundleIds, MAX_BUNDLE_IDS_PER_APP, `bundleIds of ${name}`);
    if (typeof bundleIds === "string") return bundleIds;
    if (bundleIds.length === 0) return `${name} needs at least one bundle id`;
    apps.push({ name, bundleIds });
  }

  if (typeof body.claudeCode !== "object" || body.claudeCode === null) return "claudeCode must be an object";
  const cc = body.claudeCode as Record<string, unknown>;
  if (typeof cc.enabled !== "boolean") return "claudeCode.enabled must be a boolean";
  if (
    !Number.isInteger(cc.freshnessSeconds) ||
    (cc.freshnessSeconds as number) < MIN_FRESHNESS_SECONDS ||
    (cc.freshnessSeconds as number) > MAX_FRESHNESS_SECONDS
  ) {
    return `claudeCode.freshnessSeconds must be an integer between ${MIN_FRESHNESS_SECONDS} and ${MAX_FRESHNESS_SECONDS}`;
  }
  const hostBundleIds = normalizeBundleIds(cc.hostBundleIds, MAX_HOST_BUNDLE_IDS, "claudeCode.hostBundleIds");
  if (typeof hostBundleIds === "string") return hostBundleIds;

  return {
    enabled: body.enabled,
    apps,
    claudeCode: { enabled: cc.enabled, freshnessSeconds: cc.freshnessSeconds as number, hostBundleIds },
  };
}

/**
 * Adds one app to the list, as the tracker's "add the frontmost app" menu item
 * does: the bundle id joins the app of that name if there is one (names compare
 * case-insensitively), otherwise a new app is appended. Returns the new list,
 * or an error message when the bundle id already belongs to another app or a
 * limit is hit. The result is re-validated like any saved list.
 */
export function addAppToConfig(config: AiTrackingConfig, nameInput: unknown, bundleIdInput: unknown): AiTrackingConfig | string {
  const name = normalizeAiToolName(nameInput);
  if (name === null) return `name must be 1-${AI_TOOL_NAME_MAX_LENGTH} characters without control characters`;
  const bundleId = normalizeBundleId(bundleIdInput);
  if (bundleId === null) return "bundleId is not a valid bundle identifier";

  const owner = config.apps.find((app) => app.bundleIds.some((id) => id.toLowerCase() === bundleId.toLowerCase()));
  if (owner) {
    return owner.name.toLowerCase() === name.toLowerCase() ? config : `${bundleId} is already listed as ${owner.name}`;
  }

  const existing = config.apps.find((app) => app.name.toLowerCase() === name.toLowerCase());
  const apps = existing
    ? config.apps.map((app) => (app === existing ? { ...app, bundleIds: [...app.bundleIds, bundleId] } : app))
    : [...config.apps, { name, bundleIds: [bundleId] }];
  return parseAiTrackingConfig({ ...config, apps });
}

/** Reads a stored config, falling back to the defaults if it's missing or no longer valid. */
export function parseStoredAiTrackingConfig(stored: string | undefined): AiTrackingConfig {
  if (!stored) return DEFAULT_AI_TRACKING_CONFIG;
  try {
    const parsed = parseAiTrackingConfig(JSON.parse(stored));
    return typeof parsed === "string" ? DEFAULT_AI_TRACKING_CONFIG : parsed;
  } catch {
    return DEFAULT_AI_TRACKING_CONFIG;
  }
}
