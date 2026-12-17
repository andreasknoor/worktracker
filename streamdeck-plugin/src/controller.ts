import type { FetchResult } from "./api.js";
import { isIdle } from "./idle.js";
import { renderViewModel } from "./render.js";
import { isConfigured, type PluginSettings } from "./settings.js";
import { INITIAL_STATE, applyResult, nextEntry, supportsModes, toViewModel, type Entry, type State } from "./state.js";

/** How often the Mac's input idle time is checked (local only, no network). */
export const IDLE_CHECK_INTERVAL_MS = 15_000;

export interface ControllerDeps {
  getSettings: () => PluginSettings;
  /** `withProjects`: also ask for today's time per project. */
  fetch: (settings: PluginSettings, withProjects: boolean) => Promise<FetchResult>;
  readIdleSeconds: () => Promise<number | null>;
  /** Receives the SVG for the key. Only called when the image changed. */
  render: (svg: string) => void | Promise<void>;
  /** The Mac's current local date as yyyy-MM-dd. */
  localDate: () => string;
  log: (message: string) => void;
  /** Entry (mode or project) the key was last left in; default work. */
  initialMode?: Entry;
  /** Called when a press changed the entry, to remember it. */
  saveMode?: (mode: Entry) => void | Promise<void>;
  /** Whether the cycle includes the projects (per-key setting, default off). */
  includeProjects?: () => boolean;
}

/**
 * Drives one visible key: scheduled fetches while the key is visible and the
 * Mac isn't idle, immediate fetches on start / settings change / key press,
 * and re-rendering when only the date changed (midnight).
 */
export class TodayController {
  private state: State = INITIAL_STATE;
  private mode: Entry;
  private fetchTimer: ReturnType<typeof setInterval> | undefined;
  private idleTimer: ReturnType<typeof setInterval> | undefined;
  private appliedFetchSettings = "";
  private inFlight = false;
  private idle = false;
  private idleUnreadableLogged = false;
  private running = false;
  private lastSvg: string | undefined;

  constructor(private readonly deps: ControllerDeps) {
    this.mode = deps.initialMode ?? "work";
  }

  async start(): Promise<void> {
    this.running = true;
    this.idle = false;
    this.startTimers();
    await this.fetchNow();
  }

  stop(): void {
    this.running = false;
    this.clearTimers();
  }

  /** Short key press: next mode (from data already here), then refresh. */
  async press(): Promise<void> {
    const ready = isConfigured(this.deps.getSettings()) && this.state.status !== "unauthorized" && supportsModes(this.state);
    if (ready) {
      this.mode = nextEntry(this.mode, this.state, this.deps.includeProjects?.() ?? false);
      await this.draw();
      await this.deps.saveMode?.(this.mode);
    }
    await this.refresh();
  }

  /** Immediate fetch, regardless of idleness. */
  async refresh(): Promise<void> {
    await this.fetchNow();
  }

  async settingsChanged(): Promise<void> {
    if (!this.running) return;
    // Text sizes and target only change the picture: redraw at once, so moving
    // a slider neither waits for nor causes requests.
    if (this.fetchSettings() === this.appliedFetchSettings) {
      await this.draw();
      return;
    }
    this.clearTimers();
    this.startTimers();
    await this.fetchNow();
  }

  private fetchSettings(): string {
    const { serverUrl, token, intervalSeconds } = this.deps.getSettings();
    return JSON.stringify([serverUrl, token, intervalSeconds]);
  }

  private startTimers(): void {
    this.appliedFetchSettings = this.fetchSettings();
    const intervalMs = this.deps.getSettings().intervalSeconds * 1000;
    this.fetchTimer = setInterval(() => void this.scheduledTick(), intervalMs);
    this.idleTimer = setInterval(() => void this.idleTick(), IDLE_CHECK_INTERVAL_MS);
  }

  private clearTimers(): void {
    clearInterval(this.fetchTimer);
    clearInterval(this.idleTimer);
    this.fetchTimer = undefined;
    this.idleTimer = undefined;
  }

  private async scheduledTick(): Promise<void> {
    if (this.idle) return;
    await this.fetchNow();
  }

  private async idleTick(): Promise<void> {
    const seconds = await this.deps.readIdleSeconds();
    if (!this.running) return;
    if (seconds === null && !this.idleUnreadableLogged) {
      this.idleUnreadableLogged = true;
      this.deps.log("idle time unreadable, treating the Mac as active");
    }
    const wasIdle = this.idle;
    this.idle = isIdle(seconds);
    if (wasIdle && !this.idle) {
      await this.fetchNow();
    } else {
      await this.draw(); // the date may have rolled over
    }
  }

  private async fetchNow(): Promise<void> {
    const settings = this.deps.getSettings();
    if (!isConfigured(settings)) {
      await this.draw();
      return;
    }
    if (this.inFlight) return;
    this.inFlight = true;
    try {
      const result = await this.deps.fetch(settings, this.deps.includeProjects?.() ?? false);
      this.deps.log(`fetch: ${result.kind}`);
      this.state = applyResult(this.state, result);
    } finally {
      this.inFlight = false;
    }
    if (this.running) await this.draw();
  }

  private async draw(): Promise<void> {
    const settings = this.deps.getSettings();
    const vm = toViewModel(this.state, settings, this.deps.localDate(), this.mode);
    const svg = renderViewModel(vm, settings);
    if (svg === this.lastSvg) return;
    this.lastSvg = svg;
    this.deps.log(`render: ${vm.kind}${vm.kind === "ring" ? ` ${vm.view.sec}s offline=${vm.offline}` : ""}`);
    await this.deps.render(svg);
  }
}
