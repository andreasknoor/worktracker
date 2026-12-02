import { describe, expect, it, vi } from "vitest";
import { fetchToday } from "../src/api.js";

const settings = { serverUrl: "https://a.app", token: "tok", targetHours: 8, intervalSeconds: 60, timeFontSize: 36, aiFontSize: 17, percentFontSize: 17 };
const body = { date: "2026-03-09", workSeconds: 20520, isActive: true, currentSessionSeconds: 1830 };

const json = (status: number, data: unknown) => new Response(JSON.stringify(data), { status });

describe("fetchToday", () => {
  it("calls the widget endpoint with the bearer token and returns the data", async () => {
    const fetchFn = vi.fn().mockResolvedValue(json(200, body));
    const result = await fetchToday(settings, fetchFn);
    expect(result).toEqual({ kind: "ok", data: body });
    const [url, init] = fetchFn.mock.calls[0]!;
    expect(url).toBe("https://a.app/api/widget/today?aiOverlay=true&modes=true");
    expect(init.headers.Authorization).toBe("Bearer tok");
  });

  it("maps 401 to unauthorized", async () => {
    expect(await fetchToday(settings, vi.fn().mockResolvedValue(json(401, {})))).toEqual({ kind: "unauthorized" });
  });

  it("maps 5xx to offline", async () => {
    expect(await fetchToday(settings, vi.fn().mockResolvedValue(json(503, {})))).toEqual({ kind: "offline" });
  });

  it("maps other unexpected statuses (e.g. 404) to offline", async () => {
    expect(await fetchToday(settings, vi.fn().mockResolvedValue(json(404, {})))).toEqual({ kind: "offline" });
  });

  it("maps a network error to offline", async () => {
    expect(await fetchToday(settings, vi.fn().mockRejectedValue(new TypeError("fetch failed")))).toEqual({ kind: "offline" });
  });

  it("maps a malformed body to offline", async () => {
    for (const bad of [{}, { date: "x" }, { ...body, workSeconds: "1" }, { ...body, isActive: 1 }, null]) {
      expect(await fetchToday(settings, vi.fn().mockResolvedValue(json(200, bad))), JSON.stringify(bad)).toEqual({ kind: "offline" });
    }
  });

  it("maps invalid JSON to offline", async () => {
    const fetchFn = vi.fn().mockResolvedValue(new Response("<html>", { status: 200 }));
    expect(await fetchToday(settings, fetchFn)).toEqual({ kind: "offline" });
  });

  it("aborts after the timeout and reports offline", async () => {
    vi.useFakeTimers();
    try {
      const fetchFn = vi.fn((_url: string, init: { signal: AbortSignal }) =>
        new Promise((_, reject) => init.signal.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")))),
      );
      const pending = fetchToday(settings, fetchFn as never, 10_000);
      await vi.advanceTimersByTimeAsync(10_001);
      expect(await pending).toEqual({ kind: "offline" });
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("fetchToday: aiSeconds", () => {
  const body = (extra: object) => ({ date: "2026-12-02", workSeconds: 10, isActive: false, currentSessionSeconds: 0, ...extra });
  const settings = { serverUrl: "https://a.app", token: "t", targetHours: 8 } as never;
  const respond = (json: unknown) => async () => new Response(JSON.stringify(json), { status: 200 });

  it("accepts a number or nothing, rejects another type", async () => {
    expect((await fetchToday(settings, respond(body({ aiSeconds: 120 })))).kind).toBe("ok");
    expect((await fetchToday(settings, respond(body({})))).kind).toBe("ok");
    expect((await fetchToday(settings, respond(body({ aiSeconds: "x" })))).kind).toBe("offline");
  });
});

describe("fetchToday: modes", () => {
  it("accepts well-formed leisure and total, rejects malformed ones", async () => {
    const get = (extra: object) => fetchToday(settings, vi.fn().mockResolvedValue(json(200, { ...body, ...extra })));
    const ok = { seconds: 5, isActive: false };
    expect((await get({ leisure: ok, total: { ...ok, aiSeconds: 1 } })).kind).toBe("ok");
    expect((await get({ leisure: { seconds: "5", isActive: false } })).kind).toBe("offline");
    expect((await get({ total: null })).kind).toBe("offline");
  });
});
