import streamDeck from "@elgato/streamdeck";
import { DEFAULT_SETTINGS, applySettings, type PluginSettings } from "./settings.js";

type Listener = () => void;

/**
 * Holds the validated global settings. The property inspector writes raw
 * values; anything rejected by validation is written back sanitized, so the
 * inspector snaps back to the value that stays in effect.
 */
export class GlobalSettingsStore {
  private current: PluginSettings = DEFAULT_SETTINGS;
  private listeners = new Set<Listener>();

  get(): PluginSettings {
    return this.current;
  }

  onChange(listener: Listener): void {
    this.listeners.add(listener);
  }

  async init(): Promise<void> {
    streamDeck.settings.onDidReceiveGlobalSettings((ev) => void this.receive(ev.settings));
    await this.receive(await streamDeck.settings.getGlobalSettings());
  }

  private async receive(raw: unknown): Promise<void> {
    const applied = applySettings(this.current, raw);
    const changed = JSON.stringify(applied) !== JSON.stringify(this.current);
    this.current = applied;
    if (JSON.stringify(applied) !== JSON.stringify(raw)) {
      await streamDeck.settings.setGlobalSettings({ ...applied });
    }
    if (changed) this.listeners.forEach((l) => l());
  }
}
