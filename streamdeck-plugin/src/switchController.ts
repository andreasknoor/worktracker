import type { FetchResult } from "./api.js";
import { isIdle } from "./idle.js";
import { isConfigured, type PluginSettings } from "./settings.js";
import { INITIAL_STATE, applyResult, type State } from "./state.js";
import { activeEntry, entrySeconds, nextIndex, renderSwitch, renderTrackerMissing, switchCycle, type SwitchEntry } from "./switchKey.js";
import type { TrackerState } from "./tracker.js";

/** A pick is applied once this long passed without another press. */
export const SWITCH_DELAY_SECONDS = 2;
/** How long the tracker may take to confirm a switch in its state file. */
export const CONFIRM_TIMEOUT_MS = 5_000;
/** How often the state file is re-read (a fallback for the file watcher). */
export const TRACKER_POLL_MS = 3_000;
/** How long "not applied" stays on the key. */
export const ERROR_DISPLAY_MS = 3_000;

export interface SwitchControllerDeps {
  getSettings: () => PluginSettings;
  fetch: (settings: PluginSettings, withProjects: boolean) => Promise<FetchResult>;
  readTracker: () => Promise<TrackerState | null>;
  switchTracker: (choice: string) => Promise<void>;
  readIdleSeconds: () => Promise<number | null>;
  render: (svg: string) => void | Promise<void>;
  localDate: () => string;
  log: (message: string) => void;
  /** Per-key setting: Leisure in the cycle (default off). */
  includeLeisure: () => boolean;
}

/**
 * Drives one switch key. The tracker's state file says what is active; a
 * short press steps a pending entry that is applied after
 * `SWITCH_DELAY_SECONDS` without another press (so stepping from P1 to P3
 * never stamps P2); a long press goes back to the default at once. The
 * tracker must confirm each switch in its state file. Time today comes
 * from the server, shared with the Today keys.
 */
export class SwitchController {
  private tracker: TrackerState | null = null;
  private today: State = INITIAL_STATE;
  private pending: { entry: SwitchEntry; secondsLeft: number } | null = null;
  private pendingTimer: ReturnType<typeof setInterval> | undefined;
  private awaiting: { choice: string; timer: ReturnType<typeof setTimeout> } | null = null;
  private errorUntil = 0;
  private errorTimer: ReturnType<typeof setTimeout> | undefined;
  private trackerTimer: ReturnType<typeof setInterval> | undefined;
  private fetchTimer: ReturnType<typeof setInterval> | undefined;
  private appliedInterval = 0;
  private running = false;
  private lastSvg: string | undefined;

  constructor(private readonly deps: SwitchControllerDeps) {}

  async start(): Promise<void> {
    this.running = true;
    this.trackerTimer = setInterval(() => void this.trackerChanged(), TRACKER_POLL_MS);
    this.startFetchTimer();
    await this.trackerChanged();
    await this.fetchNow();
  }

  stop(): void {
    this.running = false;
    clearInterval(this.trackerTimer);
    clearInterval(this.fetchTimer);
    clearInterval(this.pendingTimer);
    clearTimeout(this.errorTimer);
    if (this.awaiting) clearTimeout(this.awaiting.timer);
    this.pending = null;
    this.awaiting = null;
  }

  /** Short press: the next entry after the pending (or active) one. Does nothing without a tracker. */
  async press(): Promise<void> {
    const tracker = this.tracker;
    if (!tracker) return this.draw();
    const cycle = switchCycle(tracker, this.deps.includeLeisure());
    const from = this.pending?.entry ?? activeEntry(tracker, cycle);
    this.pending = { entry: cycle[nextIndex(cycle, from.choice)]!, secondsLeft: SWITCH_DELAY_SECONDS };
    clearInterval(this.pendingTimer);
    this.pendingTimer = setInterval(() => void this.countdown(), 1000);
    await this.draw();
  }

  /** Long press: back to the default project at once. */
  async longPress(): Promise<void> {
    this.cancelPending();
    if (!this.tracker) return this.draw();
    await this.apply("default");
  }

  /** The state file may have changed (watcher, poll, or after a switch). */
  async trackerChanged(): Promise<void> {
    const tracker = await this.deps.readTracker();
    if (!this.running) return;
    const before = JSON.stringify(this.tracker);
    this.tracker = tracker;
    if (!tracker) this.cancelPending();
    if (this.awaiting && tracker && this.confirms(tracker, this.awaiting.choice)) {
      clearTimeout(this.awaiting.timer);
      this.awaiting = null;
      void this.fetchNow(); // the new entry's time
    }
    if (JSON.stringify(tracker) !== before) await this.draw();
  }

  async settingsChanged(): Promise<void> {
    if (!this.running) return;
    if (this.deps.getSettings().intervalSeconds !== this.appliedInterval) {
      clearInterval(this.fetchTimer);
      this.startFetchTimer();
    }
    await this.fetchNow();
  }

  private startFetchTimer(): void {
    this.appliedInterval = this.deps.getSettings().intervalSeconds;
    this.fetchTimer = setInterval(() => void this.scheduledFetch(), this.appliedInterval * 1000);
  }

  private async scheduledFetch(): Promise<void> {
    if (isIdle(await this.deps.readIdleSeconds())) return;
    await this.fetchNow();
  }

  private async fetchNow(): Promise<void> {
    const settings = this.deps.getSettings();
    if (isConfigured(settings)) {
      const result = await this.deps.fetch(settings, true);
      this.today = applyResult(this.today, result);
    }
    if (this.running) await this.draw();
  }

  private async countdown(): Promise<void> {
    if (!this.pending) return;
    this.pending.secondsLeft -= 1;
    if (this.pending.secondsLeft > 0) return this.draw();
    const { entry } = this.pending;
    this.cancelPending();
    const tracker = this.tracker;
    if (tracker && activeEntry(tracker, switchCycle(tracker, this.deps.includeLeisure())).choice === entry.choice) {
      return this.draw(); // stepped all the way round
    }
    await this.apply(entry.choice);
  }

  private cancelPending(): void {
    clearInterval(this.pendingTimer);
    this.pendingTimer = undefined;
    this.pending = null;
  }

  private async apply(choice: string): Promise<void> {
    if (this.awaiting) clearTimeout(this.awaiting.timer);
    this.awaiting = {
      choice,
      timer: setTimeout(() => {
        this.awaiting = null;
        this.deps.log(`switch to ${choice}: not confirmed by the tracker`);
        this.showError();
      }, CONFIRM_TIMEOUT_MS),
    };
    try {
      await this.deps.switchTracker(choice);
      this.deps.log(`switch: ${choice}`);
    } catch (error) {
      clearTimeout(this.awaiting.timer);
      this.awaiting = null;
      this.deps.log(`switch to ${choice} failed: ${String(error)}`);
      this.showError();
      return;
    }
    await this.draw();
    await this.trackerChanged();
  }

  /** Whether the tracker's state shows `choice` as active. */
  private confirms(tracker: TrackerState, choice: string): boolean {
    if (choice === "leisure") return tracker.workType === "leisure";
    if (tracker.workType !== "work") return false;
    return tracker.choice === choice;
  }

  private showError(): void {
    this.errorUntil = Date.now() + ERROR_DISPLAY_MS;
    clearTimeout(this.errorTimer);
    this.errorTimer = setTimeout(() => void this.draw(), ERROR_DISPLAY_MS);
    void this.draw();
  }

  private async draw(): Promise<void> {
    if (!this.running) return;
    const svg = this.svg();
    if (svg === this.lastSvg) return;
    this.lastSvg = svg;
    await this.deps.render(svg);
  }

  private svg(): string {
    if (Date.now() < this.errorUntil) return renderTrackerMissing(["Nicht", "übernommen"]);
    const tracker = this.tracker;
    if (!tracker) return renderTrackerMissing();
    if (this.pending) {
      return renderSwitch({
        entry: this.pending.entry,
        pendingSecondsLeft: this.pending.secondsLeft,
        pendingTotalSeconds: SWITCH_DELAY_SECONDS,
        sec: null,
        offline: false,
      });
    }
    const entry = activeEntry(tracker, switchCycle(tracker, this.deps.includeLeisure()));
    const configured = isConfigured(this.deps.getSettings());
    const last = this.today.last && this.today.last.date === this.deps.localDate() ? this.today.last : null;
    const fresh = this.today.last && !last ? 0 : entrySeconds(entry, last);
    return renderSwitch({
      entry,
      sec: configured ? fresh : null,
      offline: configured && this.today.status !== "ok",
    });
  }
}
