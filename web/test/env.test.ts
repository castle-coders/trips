import { afterEach, describe, expect, it, vi } from "vitest";

// The dev_force_installed override must only work in a dev build.
async function load(dev: boolean) {
  vi.resetModules();
  vi.stubEnv("DEV", dev);
  vi.stubGlobal("window", { matchMedia: () => ({ matches: false }) });
  vi.stubGlobal("navigator", {});
  vi.stubGlobal("localStorage", { getItem: (k: string) => (k === "dev_force_installed" ? "1" : null) });
  return (await import("../src/lib/offline/env")).INSTALLED;
}

describe("INSTALLED dev override", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
  });
  it("is true in dev with dev_force_installed=1", async () => {
    expect(await load(true)).toBe(true);
  });
  it("is false outside dev even with dev_force_installed=1", async () => {
    expect(await load(false)).toBe(false);
  });
});
