import streamDeck, {
  action,
  SingletonAction,
  type DidReceiveSettingsEvent,
  type KeyDownEvent,
  type KeyUpEvent,
  type WillAppearEvent,
  type WillDisappearEvent,
} from "@elgato/streamdeck";
import type { SharedFetcher } from "../api.js";
import { TodayController } from "../controller.js";
import type { GlobalSettingsStore } from "../globalSettings.js";
import { readIdleSeconds } from "../idle.js";
import { PressDetector } from "../press.js";
import { isConfigured } from "../settings.js";
import { parseEntry } from "../state.js";

/**
 * Per-key settings: the entry (mode or project id) survives page switches and
 * restarts; `includeProjects` adds the projects to the cycle (default off).
 */
type KeySettings = { mode?: string; includeProjects?: boolean };

const pad = (n: number) => String(n).padStart(2, "0");
export const localDate = () => {
  const d = new Date();
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
};

@action({ UUID: "com.worktracker.today.show" })
export class TodayAction extends SingletonAction<KeySettings> {
  private readonly controllers = new Map<string, TodayController>();
  private readonly presses = new Map<string, PressDetector>();
  private readonly keySettings = new Map<string, KeySettings>();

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
    const controller = new TodayController({
      getSettings: () => this.settings.get(),
      fetch: (s, withProjects) => this.fetcher.fetch(s, withProjects),
      includeProjects: () => this.keySettings.get(key.id)?.includeProjects === true,
      readIdleSeconds: () => readIdleSeconds(),
      render: (svg) => key.setImage(`data:image/svg+xml,${encodeURIComponent(svg)}`),
      localDate,
      initialMode: parseEntry(ev.payload.settings.mode),
      saveMode: (mode) => {
        const next = { ...this.keySettings.get(key.id), mode };
        this.keySettings.set(key.id, next);
        return key.setSettings(next);
      },
      log: (message) => streamDeck.logger.info(message),
    });
    this.controllers.get(key.id)?.stop();
    this.controllers.set(key.id, controller);
    this.presses.get(key.id)?.cancel();
    this.presses.set(
      key.id,
      new PressDetector(
        () => void controller.press(),
        () => {
          const settings = this.settings.get();
          if (isConfigured(settings)) void streamDeck.system.openUrl(settings.serverUrl);
        },
      ),
    );
    await controller.start();
  }

  override onWillDisappear(ev: WillDisappearEvent<KeySettings>): void {
    this.controllers.get(ev.action.id)?.stop();
    this.controllers.delete(ev.action.id);
    this.presses.get(ev.action.id)?.cancel();
    this.presses.delete(ev.action.id);
    this.keySettings.delete(ev.action.id);
  }

  override async onDidReceiveSettings(ev: DidReceiveSettingsEvent<KeySettings>): Promise<void> {
    const before = this.keySettings.get(ev.action.id)?.includeProjects === true;
    this.keySettings.set(ev.action.id, ev.payload.settings);
    if ((ev.payload.settings.includeProjects === true) !== before) await this.controllers.get(ev.action.id)?.refresh();
  }

  override onKeyDown(ev: KeyDownEvent<KeySettings>): void {
    this.presses.get(ev.action.id)?.down();
  }

  override onKeyUp(ev: KeyUpEvent<KeySettings>): void {
    this.presses.get(ev.action.id)?.up();
  }
}
