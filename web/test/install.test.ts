import { afterEach, describe, expect, it, vi } from "vitest";
import { installKind, shouldReloadForDisplayMode, type InstallKindInput } from "../src/lib/offline/install";

const IPHONE = "Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 Safari/604.1";
const IPAD = "Mozilla/5.0 (iPad; CPU OS 17_0 like Mac OS X) AppleWebKit/605.1.15 Safari/604.1";
const IPOD = "Mozilla/5.0 (iPod touch; CPU iPhone OS 15_0 like Mac OS X) AppleWebKit/605.1.15 Safari/604.1";
const MAC = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 Safari/605.1.15";
const WIN = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/120.0 Safari/537.36";
const ANDROID = "Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 Chrome/120.0 Mobile Safari/537.36";

const base: InstallKindInput = { installed: false, hasPrompt: false, userAgent: WIN, platform: "Win32", maxTouchPoints: 0 };
const kind = (o: Partial<InstallKindInput>) => installKind({ ...base, ...o });

describe("installKind", () => {
  it("installed gives none (criterion 20: no install card in the installed app)", () => {
    expect(kind({ installed: true })).toBe("none");
  });
  it("a held prompt gives prompt", () => {
    expect(kind({ hasPrompt: true })).toBe("prompt");
  });
  it.each([["iPhone", IPHONE], ["iPad", IPAD], ["iPod", IPOD]])("%s user agent gives ios", (_n, userAgent) => {
    expect(kind({ userAgent, platform: "iPhone", maxTouchPoints: 5 })).toBe("ios");
    expect(kind({ userAgent })).toBe("ios");
  });
  it("iPadOS (MacIntel with touch points) gives ios", () => {
    expect(kind({ userAgent: MAC, platform: "MacIntel", maxTouchPoints: 5 })).toBe("ios");
  });
  it("MacIntel: 0 and 1 touch point give none, 5 gives ios (1 does not count: the code needs more than one)", () => {
    expect(kind({ userAgent: MAC, platform: "MacIntel", maxTouchPoints: 0 })).toBe("none");
    expect(kind({ userAgent: MAC, platform: "MacIntel", maxTouchPoints: 1 })).toBe("none");
    expect(kind({ userAgent: MAC, platform: "MacIntel", maxTouchPoints: 2 })).toBe("ios");
    expect(kind({ userAgent: MAC, platform: "MacIntel", maxTouchPoints: 5 })).toBe("ios");
  });
  it("touch points on a non-Mac platform do not give ios", () => {
    expect(kind({ userAgent: WIN, platform: "Win32", maxTouchPoints: 10 })).toBe("none");
  });
  it("a desktop Mac, Windows and Android Chrome without a prompt give none", () => {
    expect(kind({ userAgent: MAC, platform: "MacIntel", maxTouchPoints: 0 })).toBe("none");
    expect(kind({ userAgent: WIN, platform: "Win32" })).toBe("none");
    expect(kind({ userAgent: ANDROID, platform: "Linux armv81", maxTouchPoints: 5 })).toBe("none");
  });
  it("Android Chrome with a prompt gives prompt", () => {
    expect(kind({ userAgent: ANDROID, platform: "Linux armv81", maxTouchPoints: 5, hasPrompt: true })).toBe("prompt");
  });
  it("installed wins over a prompt and over every iOS signal", () => {
    expect(kind({ installed: true, hasPrompt: true })).toBe("none");
    expect(kind({ installed: true, userAgent: IPHONE })).toBe("none");
    expect(kind({ installed: true, hasPrompt: true, userAgent: MAC, platform: "MacIntel", maxTouchPoints: 5 })).toBe("none");
  });
  it("a prompt wins over an iOS user agent", () => {
    expect(kind({ hasPrompt: true, userAgent: IPHONE })).toBe("prompt");
  });
});

describe("shouldReloadForDisplayMode", () => {
  it.each([
    [false, false, false],
    [true, true, false],
    [false, true, true],
    [true, false, true],
  ])("installedAtLoad %s, standaloneNow %s gives %s", (installedAtLoad, standaloneNow, want) => {
    expect(shouldReloadForDisplayMode({ installedAtLoad, standaloneNow })).toBe(want);
  });

  // An installed app's window in fullscreen reports display-mode fullscreen, not standalone.
  // It is still the installed app: reloading would run it as a tab with no saved trips.
  it.each([
    [true, false],
    [true, true],
    [false, false],
    [false, true],
  ])("never reloads in fullscreen (installedAtLoad %s, standaloneNow %s)", (installedAtLoad, standaloneNow) => {
    expect(shouldReloadForDisplayMode({ installedAtLoad, standaloneNow, fullscreenNow: true })).toBe(false);
  });

  it("leaving fullscreen back to the app window does not reload; a real move to a tab does", () => {
    expect(shouldReloadForDisplayMode({ installedAtLoad: true, standaloneNow: true, fullscreenNow: false })).toBe(false);
    expect(shouldReloadForDisplayMode({ installedAtLoad: true, standaloneNow: false, fullscreenNow: false })).toBe(true);
  });
});

describe("initInstallCapture (stubbed window)", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.resetModules();
  });

  async function setup(standaloneAtLoad: boolean) {
    vi.resetModules();
    const winL: Record<string, (e: unknown) => void> = {};
    const mqL: Array<[string, (e: { matches: boolean }) => void]> = [];
    const reload = vi.fn();
    const mq = {
      matches: standaloneAtLoad,
      addEventListener: (t: string, h: (e: { matches: boolean }) => void) => mqL.push([t, h]),
    };
    // The handler also asks whether the window is in fullscreen: not in these cases.
    const matchMedia = vi.fn((query: string) =>
      query.includes("fullscreen") ? { matches: false, addEventListener: () => {} } : mq,
    );
    vi.stubGlobal("window", {
      matchMedia,
      location: { reload },
      addEventListener: (t: string, h: (e: unknown) => void) => {
        winL[t] = h;
      },
    });
    vi.stubGlobal("navigator", { userAgent: "x", platform: "Win32", maxTouchPoints: 0 });
    const mod = await import("../src/lib/offline/install");
    expect(reload).not.toHaveBeenCalled();
    mod.initInstallCapture();
    expect(reload).not.toHaveBeenCalled(); // nothing reloads at load time
    return { mod, winL, mqL, reload, matchMedia };
  }

  it("reloads once when the display mode changes from the load-time value, not when it is the same", async () => {
    const { mqL, reload, matchMedia } = await setup(false);
    expect(matchMedia).toHaveBeenCalledWith("(display-mode: standalone)");
    expect(mqL).toHaveLength(1);
    expect(mqL[0][0]).toBe("change");
    mqL[0][1]({ matches: false });
    expect(reload).not.toHaveBeenCalled();
    mqL[0][1]({ matches: true });
    expect(reload).toHaveBeenCalledTimes(1);
  });

  it("reloads when an installed window becomes a tab", async () => {
    const { mqL, reload } = await setup(true);
    mqL[0][1]({ matches: true });
    expect(reload).not.toHaveBeenCalled();
    mqL[0][1]({ matches: false });
    expect(reload).toHaveBeenCalledTimes(1);
  });

  it("beforeinstallprompt gets preventDefault and appinstalled is handled (the held option is only readable through React hooks, so not asserted)", async () => {
    const { winL } = await setup(false);
    const preventDefault = vi.fn();
    winL["beforeinstallprompt"]({ preventDefault });
    expect(preventDefault).toHaveBeenCalledTimes(1);
    expect(() => winL["appinstalled"]({})).not.toThrow();
  });
});
