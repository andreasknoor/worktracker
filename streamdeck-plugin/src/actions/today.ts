import streamDeck, { action, SingletonAction, type KeyDownEvent, type KeyUpEvent, type WillAppearEvent, type WillDisappearEvent } from "@elgato/streamdeck";
import { fetchToday } from "../api.js";
import { TodayController } from "../controller.js";
import type { GlobalSettingsStore } from "../globalSettings.js";
import { readIdleSeconds } from "../idle.js";
import { PressDetector } from "../press.js";
import { isConfigured } from "../settings.js";
import { parseMode } from "../state.js";

/** Per-key settings: the mode survives page switches and restarts. */
type KeySettings = { mode?: string };

const pad = (n: number) => String(n).padStart(2, "0");
const localDate = () => {
  const d = new Date();
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
};

@action({ UUID: "com.worktracker.today.show" })
export class TodayAction extends SingletonAction<KeySettings> {
  private readonly controllers = new Map<string, TodayController>();
  private readonly presses = new Map<string, PressDetector>();

  constructor(private readonly settings: GlobalSettingsStore) {
    super();
    settings.onChange(() => {
      for (const controller of this.controllers.values()) void controller.settingsChanged();
    });
  }

  override async onWillAppear(ev: WillAppearEvent<KeySettings>): Promise<void> {
    if (!ev.action.isKey()) return;
    const key = ev.action;
    const controller = new TodayController({
      getSettings: () => this.settings.get(),
      fetch: (s) => fetchToday(s),
      readIdleSeconds: () => readIdleSeconds(),
      render: (svg) => key.setImage(`data:image/svg+xml,${encodeURIComponent(svg)}`),
      localDate,
      initialMode: parseMode(ev.payload.settings.mode),
      saveMode: (mode) => key.setSettings({ mode }),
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
  }

  override onKeyDown(ev: KeyDownEvent<KeySettings>): void {
    this.presses.get(ev.action.id)?.down();
  }

  override onKeyUp(ev: KeyUpEvent<KeySettings>): void {
    this.presses.get(ev.action.id)?.up();
  }
}
