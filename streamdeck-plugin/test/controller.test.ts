import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { FetchResult } from "../src/api.js";
import { TodayController } from "../src/controller.js";
import { DEFAULT_SETTINGS, type PluginSettings } from "../src/settings.js";

const configured: PluginSettings = { serverUrl: "https://a.app", token: "t", targetHours: 8, intervalSeconds: 60, timeFontSize: 36, aiFontSize: 17, percentFontSize: 17 };
const ok = (workSeconds: number, date = "2026-03-09"): FetchResult => ({
  kind: "ok",
  data: { date, workSeconds, isActive: true, currentSessionSeconds: 10 },
});

function setUp(initial: PluginSettings = configured) {
  const env = {
    settings: initial,
    result: ok(3600) as FetchResult,
    idle: 0 as number | null,
    date: "2026-03-09",
  };
  const fetch = vi.fn(async () => env.result);
  const render = vi.fn();
  const log = vi.fn();
  const saveMode = vi.fn();
  const controller = new TodayController({
    getSettings: () => env.settings,
    fetch,
    readIdleSeconds: async () => env.idle,
    render,
    localDate: () => env.date,
    log,
    saveMode,
  });
  return { env, fetch, render, log, controller, saveMode };
}

const lastSvg = (render: ReturnType<typeof vi.fn>) => render.mock.calls.at(-1)![0] as string;

describe("TodayController", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it("fetches immediately on start and then every interval", async () => {
    const { fetch, controller } = setUp();
    await controller.start();
    expect(fetch).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(fetch).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(120_000);
    expect(fetch).toHaveBeenCalledTimes(4);
    controller.stop();
  });

  it("renders the received value", async () => {
    const { render, controller } = setUp();
    await controller.start();
    expect(lastSvg(render)).toContain(">1:00<");
    controller.stop();
  });

  it("makes no requests after stop", async () => {
    const { fetch, controller } = setUp();
    await controller.start();
    controller.stop();
    await vi.advanceTimersByTimeAsync(300_000);
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it("makes no requests and shows the setup prompt when not configured", async () => {
    const { fetch, render, controller } = setUp(DEFAULT_SETTINGS);
    await controller.start();
    await vi.advanceTimersByTimeAsync(300_000);
    expect(fetch).not.toHaveBeenCalled();
    expect(lastSvg(render)).toContain("Einrichten");
    controller.stop();
  });

  it("skips a tick while the previous fetch is still in flight", async () => {
    const { env, fetch, controller } = setUp();
    let release!: (r: FetchResult) => void;
    fetch.mockImplementationOnce(() => new Promise<FetchResult>((r) => (release = r)));
    const started = controller.start();
    await vi.advanceTimersByTimeAsync(60_000); // tick while first fetch hangs
    expect(fetch).toHaveBeenCalledTimes(1);
    release(env.result);
    await started;
    await vi.advanceTimersByTimeAsync(60_000);
    expect(fetch).toHaveBeenCalledTimes(2);
    controller.stop();
  });

  it("refetches immediately when settings change and uses the new interval", async () => {
    const { env, fetch, controller } = setUp();
    await controller.start();
    env.settings = { ...configured, intervalSeconds: 15 };
    await controller.settingsChanged();
    expect(fetch).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(15_000);
    expect(fetch).toHaveBeenCalledTimes(3);
    controller.stop();
  });

  it("redraws on a text size change without fetching", async () => {
    const { env, fetch, render, controller } = setUp();
    await controller.start();
    const before = lastSvg(render);
    env.settings = { ...configured, timeFontSize: 26 };
    await controller.settingsChanged();
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(lastSvg(render)).not.toBe(before);
    expect(lastSvg(render)).toContain('font-size="26"');
    controller.stop();
  });

  it("press() switches the mode at once, remembers it and refreshes", async () => {
    const { env, fetch, render, controller, saveMode } = setUp();
    const b = { seconds: 7200, isActive: false };
    env.result = { kind: "ok", data: { ...(ok(3600) as { data: object }).data, leisure: b, total: { ...b, seconds: 10800 } } } as FetchResult;
    await controller.start();
    await controller.press();
    expect(lastSvg(render)).toContain(">Leisure<");
    expect(lastSvg(render)).toContain(">2:00<");
    expect(fetch).toHaveBeenCalledTimes(2);
    await controller.press();
    expect(lastSvg(render)).toContain(">Total<");
    await controller.press();
    expect(lastSvg(render)).toContain(">1:00<");
    expect(saveMode.mock.calls.flat()).toEqual(["leisure", "total", "work"]);
    // A redraw without a press keeps the mode.
    await controller.press();
    await vi.advanceTimersByTimeAsync(600_000);
    expect(lastSvg(render)).toContain(">Leisure<");
    controller.stop();
  });

  it("press() only refreshes on a rejected token or an older server", async () => {
    for (const result of [{ kind: "unauthorized" } as FetchResult, ok(3600)]) {
      const { env, fetch, controller, saveMode } = setUp();
      env.result = result;
      await controller.start();
      await controller.press();
      expect(saveMode).not.toHaveBeenCalled();
      expect(fetch).toHaveBeenCalledTimes(2);
      controller.stop();
    }
  });

  it("refresh() fetches right away", async () => {
    const { fetch, controller } = setUp();
    await controller.start();
    await controller.refresh();
    expect(fetch).toHaveBeenCalledTimes(2);
    controller.stop();
  });

  describe("idle handling", () => {
    it("makes no scheduled requests while the Mac is idle and keeps the last value in normal colors", async () => {
      const { env, fetch, render, controller } = setUp();
      await controller.start();
      env.idle = 400;
      await vi.advanceTimersByTimeAsync(15_000); // idle check notices
      const callsBefore = fetch.mock.calls.length;
      await vi.advanceTimersByTimeAsync(10 * 60_000);
      expect(fetch.mock.calls.length).toBe(callsBefore);
      expect(lastSvg(render)).toContain(">1:00<");
      expect(lastSvg(render)).toContain("#3987e5");
      controller.stop();
    });

    it("fetches within 15 s once input resumes", async () => {
      const { env, fetch, controller } = setUp();
      await controller.start();
      env.idle = 400;
      await vi.advanceTimersByTimeAsync(15_000);
      await vi.advanceTimersByTimeAsync(5 * 60_000);
      const callsBefore = fetch.mock.calls.length;
      env.idle = 2;
      await vi.advanceTimersByTimeAsync(15_000);
      expect(fetch.mock.calls.length).toBe(callsBefore + 1);
      controller.stop();
    });

    it("still fetches on refresh() (key press) while idle", async () => {
      const { env, fetch, controller } = setUp();
      await controller.start();
      env.idle = 400;
      await vi.advanceTimersByTimeAsync(15_000);
      const callsBefore = fetch.mock.calls.length;
      await controller.refresh();
      expect(fetch.mock.calls.length).toBe(callsBefore + 1);
      controller.stop();
    });

    it("treats unreadable idle time as active and logs it once", async () => {
      const { env, fetch, log, controller } = setUp();
      env.idle = null;
      await controller.start();
      await vi.advanceTimersByTimeAsync(5 * 60_000);
      expect(fetch.mock.calls.length).toBeGreaterThanOrEqual(5);
      expect(log.mock.calls.filter(([m]) => String(m).includes("idle")).length).toBe(1);
      controller.stop();
    });
  });

  it("shows 0:00 after midnight even without new data", async () => {
    const { env, render, controller } = setUp();
    await controller.start();
    expect(lastSvg(render)).toContain(">1:00<");
    env.date = "2026-03-10";
    env.idle = 400;
    await vi.advanceTimersByTimeAsync(15_000);
    expect(lastSvg(render)).toContain(">0:00<");
    controller.stop();
  });

  it("shows the token prompt on 401 and the offline state on failures, and retries on the next interval", async () => {
    const { env, fetch, render, controller } = setUp();
    env.result = { kind: "unauthorized" };
    await controller.start();
    expect(lastSvg(render)).toContain("Token prüfen");
    env.result = { kind: "offline" };
    await vi.advanceTimersByTimeAsync(60_000);
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(lastSvg(render)).toContain("translate(130 14)");
    controller.stop();
  });
});
