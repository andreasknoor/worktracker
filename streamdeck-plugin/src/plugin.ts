import streamDeck from "@elgato/streamdeck";
import { TodayAction } from "./actions/today.js";
import { GlobalSettingsStore } from "./globalSettings.js";

const settings = new GlobalSettingsStore();
streamDeck.actions.registerAction(new TodayAction(settings));

// Connect first: loading the global settings needs the connection. Keys that
// appear before the settings arrive show the setup prompt, and the store's
// change notification then triggers their first fetch.
await streamDeck.connect();
await settings.init();
