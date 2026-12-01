import streamDeck, { action, SingletonAction, type KeyDownEvent, type WillAppearEvent, type WillDisappearEvent } from "@elgato/streamdeck";
import { fetchToday } from "../api.js";
import { TodayController } from "../controller.js";
import type { GlobalSettingsStore } from "../globalSettings.js";
import { readIdleSeconds } from "../idle.js";
import { isConfigured } from "../settings.js";

const pad = (n: number) => String(n).padStart(2, "0");
const localDate = () => {
  const d = new Date();
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
};

@action({ UUID: "com.worktracker.today.show" })
export class TodayAction extends SingletonAction {
  private readonly controllers = new Map<string, TodayController>();

  constructor(private readonly settings: GlobalSettingsStore) {
    super();
    settings.onChange(() => {
      for (const controller of this.controllers.values()) void controller.settingsChanged();
    });
  }

  override async onWillAppear(ev: WillAppearEvent): Promise<void> {
    if (!ev.action.isKey()) return;
    const key = ev.action;
    const controller = new TodayController({
      getSettings: () => this.settings.get(),
      fetch: (s) => fetchToday(s),
      readIdleSeconds: () => readIdleSeconds(),
      render: (svg) => key.setImage(`data:image/svg+xml,${encodeURIComponent(svg)}`),
      localDate,
      log: (message) => streamDeck.logger.info(message),
    });
    this.controllers.get(key.id)?.stop();
    this.controllers.set(key.id, controller);
    await controller.start();
  }

  override onWillDisappear(ev: WillDisappearEvent): void {
    this.controllers.get(ev.action.id)?.stop();
    this.controllers.delete(ev.action.id);
  }

  override async onKeyDown(ev: KeyDownEvent): Promise<void> {
    const settings = this.settings.get();
    if (isConfigured(settings)) await streamDeck.system.openUrl(settings.serverUrl);
    await this.controllers.get(ev.action.id)?.refresh();
  }
}
