import streamDeck, {
  action,
  SingletonAction,
  type DidReceiveSettingsEvent,
  type KeyDownEvent,
  type KeyUpEvent,
  type WillAppearEvent,
  type WillDisappearEvent,
} from "@elgato/streamdeck";
import { watch, type FSWatcher } from "node:fs";
import type { SharedFetcher } from "../api.js";
import type { GlobalSettingsStore } from "../globalSettings.js";
import { readIdleSeconds } from "../idle.js";
import { PressDetector } from "../press.js";
import { SwitchController } from "../switchController.js";
import { readTrackerState, STATE_DIR, STATE_FILE_NAME, switchTracker } from "../tracker.js";
import { localDate } from "./today.js";

/** Per-key settings. */
type KeySettings = { includeLeisure?: boolean };

/**
 * The project switch key: shows the Mac tracker's active project and
 * switches it locally (state file + `worktracker://` URL), never via the server.
 */
@action({ UUID: "com.worktracker.today.project" })
export class ProjectSwitchAction extends SingletonAction<KeySettings> {
  private readonly controllers = new Map<string, SwitchController>();
  private readonly presses = new Map<string, PressDetector>();
  private readonly keySettings = new Map<string, KeySettings>();
  private watcher: FSWatcher | undefined;

  constructor(private readonly settings: GlobalSettingsStore, private readonly fetcher: SharedFetcher) {
    super();
    settings.onChange(() => {
      for (const controller of this.controllers.values()) void controller.settingsChanged();
    });
  }

  override async onWillAppear(ev: WillAppearEvent<KeySettings>): Promise<void> {
    if (!ev.action.isKey()) return;
    const key = ev.action;
    this.keySettings.set(key.id, ev.payload.settings);
    const controller = new SwitchController({
      getSettings: () => this.settings.get(),
      fetch: (s, withProjects) => this.fetcher.fetch(s, withProjects),
      readTracker: () => readTrackerState(),
      switchTracker,
      readIdleSeconds: () => readIdleSeconds(),
      render: (svg) => key.setImage(`data:image/svg+xml,${encodeURIComponent(svg)}`),
      localDate,
      log: (message) => streamDeck.logger.info(message),
      includeLeisure: () => this.keySettings.get(key.id)?.includeLeisure === true,
    });
    this.controllers.get(key.id)?.stop();
    this.controllers.set(key.id, controller);
    this.presses.get(key.id)?.cancel();
    this.presses.set(key.id, new PressDetector(() => void controller.press(), () => void controller.longPress()));
    this.startWatching();
    await controller.start();
  }

  override onWillDisappear(ev: WillDisappearEvent<KeySettings>): void {
    this.controllers.get(ev.action.id)?.stop();
    this.controllers.delete(ev.action.id);
    this.presses.get(ev.action.id)?.cancel();
    this.presses.delete(ev.action.id);
    this.keySettings.delete(ev.action.id);
    if (this.controllers.size === 0) {
      this.watcher?.close();
      this.watcher = undefined;
    }
  }

  override async onDidReceiveSettings(ev: DidReceiveSettingsEvent<KeySettings>): Promise<void> {
    this.keySettings.set(ev.action.id, ev.payload.settings);
    await this.controllers.get(ev.action.id)?.trackerChanged();
  }

  override onKeyDown(ev: KeyDownEvent<KeySettings>): void {
    this.presses.get(ev.action.id)?.down();
  }

  override onKeyUp(ev: KeyUpEvent<KeySettings>): void {
    this.presses.get(ev.action.id)?.up();
  }

  /** Watches the folder: the tracker replaces the file atomically, which a file watch would lose. */
  private startWatching(): void {
    if (this.watcher) return;
    try {
      this.watcher = watch(STATE_DIR, (_event, name) => {
        if (name && name !== STATE_FILE_NAME) return;
        for (const controller of this.controllers.values()) void controller.trackerChanged();
      });
      this.watcher.on("error", () => {
        this.watcher?.close();
        this.watcher = undefined;
      });
    } catch {
      // No folder yet (tracker never ran): the periodic re-read covers it.
    }
  }
}
