import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { matchPrecache, getCacheKeyForURL } from "workbox-precaching";

// Criterion 7 (Cache Storage holds no /api/ response): the service worker must not answer or cache /api/ or /cdn-cgi/.
vi.mock("workbox-precaching", () => ({
  cleanupOutdatedCaches: vi.fn(),
  precache: vi.fn(),
  matchPrecache: vi.fn(async () => undefined),
  getCacheKeyForURL: vi.fn(() => "cached"),
}));
vi.mock("workbox-core", () => ({ clientsClaim: vi.fn() }));

type Handler = (e: unknown) => void;
let fetchHandler: Handler;

beforeEach(async () => {
  vi.resetModules();
  vi.stubGlobal("fetch", vi.fn(async () => new Response("ok")));
  const g = globalThis as Record<string, unknown>;
  g.self = {
    skipWaiting: vi.fn(),
    __WB_MANIFEST: [],
    location: { origin: "https://app.example.test" },
    addEventListener: (type: string, h: Handler) => {
      if (type === "fetch") fetchHandler = h;
    },
  };
  await import("../src/sw");
});

function fire(path: string, init: { method?: string; mode?: string; origin?: string } = {}) {
  const respondWith = vi.fn();
  fetchHandler({
    request: { method: init.method ?? "GET", url: `${init.origin ?? "https://app.example.test"}${path}`, mode: init.mode ?? "cors" },
    respondWith,
  });
  return respondWith;
}

describe("service worker fetch handler", () => {
  it.each(["/api/trips", "/api/auth/me", "/api/trips/x/itineraries", "/cdn-cgi/access/logout"])(
    "does not answer %s (navigation or not), so the worker never serves it",
    (p) => {
      expect(fire(p)).not.toHaveBeenCalled();
      expect(fire(p, { mode: "navigate" })).not.toHaveBeenCalled();
    },
  );
  it("does not answer a non-GET request", () => {
    expect(fire("/assets/a.js", { method: "POST" })).not.toHaveBeenCalled();
  });
  const answer = (rw: ReturnType<typeof vi.fn>) => rw.mock.calls[0][0] as Promise<Response>;

  it("a navigation whose fetch rejects resolves to the precached shell", async () => {
    const shell = new Response("shell");
    vi.mocked(matchPrecache).mockResolvedValueOnce(shell);
    vi.mocked(fetch).mockRejectedValueOnce(new TypeError("offline"));
    const rw = fire("/trips/x", { mode: "navigate" });
    expect(await answer(rw)).toBe(shell);
    expect(matchPrecache).toHaveBeenCalledWith("/index.html");
  });

  it("a navigation whose fetch resolves returns that response and never reads the precache", async () => {
    const live = new Response("live");
    vi.mocked(fetch).mockResolvedValueOnce(live);
    vi.mocked(matchPrecache).mockClear();
    const rw = fire("/trips/x", { mode: "navigate" });
    expect(await answer(rw)).toBe(live);
    expect(matchPrecache).not.toHaveBeenCalled();
  });

  describe("timeout", () => {
    afterEach(() => vi.useRealTimers());
    it("a navigation whose fetch never settles falls back to the shell at 3000 ms, not before", async () => {
      vi.useFakeTimers();
      const shell = new Response("shell");
      vi.mocked(matchPrecache).mockResolvedValueOnce(shell);
      vi.mocked(fetch).mockReturnValueOnce(new Promise(() => {}));
      const rw = fire("/trips/x", { mode: "navigate" });
      let result: Response | undefined;
      void answer(rw).then((r) => (result = r));
      await vi.advanceTimersByTimeAsync(2999);
      expect(result).toBeUndefined();
      await vi.advanceTimersByTimeAsync(1);
      expect(result).toBe(shell);
    });
  });

  it("does not answer a request to another origin", () => {
    expect(fire("/trips/x", { mode: "navigate", origin: "https://other.example.test" })).not.toHaveBeenCalled();
    expect(fire("/assets/a.js", { origin: "https://other.example.test" })).not.toHaveBeenCalled();
  });

  it("never opens or writes to Cache Storage itself", async () => {
    const put = vi.fn();
    const open = vi.fn(async () => ({ put }));
    vi.stubGlobal("caches", { open, match: vi.fn() });
    await answer(fire("/trips/x", { mode: "navigate" }));
    await answer(fire("/assets/a.js"));
    expect(open).not.toHaveBeenCalled();
    expect(put).not.toHaveBeenCalled();
  });

  it("answers a precached asset from the precache", async () => {
    const asset = new Response("js");
    vi.mocked(matchPrecache).mockResolvedValueOnce(asset);
    const rw = fire("/assets/a.js");
    expect(rw).toHaveBeenCalledTimes(1);
    expect(await answer(rw)).toBe(asset);
    expect(matchPrecache).toHaveBeenCalledWith("https://app.example.test/assets/a.js");
  });

  it("does not answer a same-origin asset that is not precached", () => {
    vi.mocked(getCacheKeyForURL).mockReturnValueOnce(undefined as never);
    expect(fire("/other.png")).not.toHaveBeenCalled();
  });
});
