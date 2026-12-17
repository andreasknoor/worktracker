import streamDeck from "@elgato/streamdeck";
import { ProjectSwitchAction } from "./actions/project.js";
import { TodayAction } from "./actions/today.js";
import { SharedFetcher } from "./api.js";
import { GlobalSettingsStore } from "./globalSettings.js";

const settings = new GlobalSettingsStore();
// One fetcher for all keys, so several keys don't multiply requests.
const fetcher = new SharedFetcher();
streamDeck.actions.registerAction(new TodayAction(settings, fetcher));
streamDeck.actions.registerAction(new ProjectSwitchAction(settings, fetcher));

// Connect first: loading the global settings needs the connection. Keys that
// appear before the settings arrive show the setup prompt, and the store's
// change notification then triggers their first fetch.
await streamDeck.connect();
await settings.init();
