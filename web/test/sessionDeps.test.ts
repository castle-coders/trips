// DEVICE_SESSION_TDD 10.4a G9: the wiring of startSession and endSession. `sessionDeps()` must hand
// the session layer the resolver that starts from the device entrance (not plain `getMe`), and the
// four device functions of `deviceSession.ts`, compared by identity, so a wrong function or a
// missing `device` fails here and not only on a phone.
//
// `INSTALLED` is fixed when `env.ts` loads, so each case builds its own module graph with
// `freshDevice` and imports `sessionDeps` from that same graph.
import { afterEach, describe, expect, it, vi } from "vitest";
import { freshDevice } from "./helpers";

afterEach(() => {
  vi.unstubAllEnvs();
});

async function wiring(installed: boolean) {
  const f = await freshDevice({ installed });
  const { sessionDeps } = await import("../src/lib/offline/sessionDeps");
  const env = await import("../src/lib/offline/env");
  return { ...f, deps: sessionDeps(), env };
}

describe("sessionDeps (G9)", () => {
  it.each([[true], [false]])("installed=%s: getMe is account.resolveIdentity, not account.getMe", async (installed) => {
    const { deps, api } = await wiring(installed);
    expect(deps.getMe).toBe(api.account.resolveIdentity);
    expect(deps.getMe).not.toBe(api.account.getMe);
  });

  it.each([[true], [false]])("installed=%s: device carries getAccessMe, enroll, endDevice and deviceIdle by identity", async (installed) => {
    const { deps, api, device } = await wiring(installed);
    expect(deps.device).toBeDefined();
    expect(deps.device?.getAccessMe).toBe(api.account.getAccessMe);
    expect(deps.device?.enroll).toBe(device.enroll);
    expect(deps.device?.endDevice).toBe(device.endDevice);
    expect(deps.device?.deviceIdle).toBe(device.deviceIdle);
    expect(Object.keys(deps.device ?? {}).sort()).toEqual(["deviceIdle", "endDevice", "enroll", "getAccessMe"]);
  });

  it.each([[true], [false]])("installed follows INSTALLED (%s)", async (installed) => {
    const { deps, env } = await wiring(installed);
    expect(env.INSTALLED).toBe(installed);
    expect(deps.installed).toBe(installed);
  });

  it("now() is the current time", async () => {
    const { deps } = await wiring(true);
    const before = Date.now();
    const t = deps.now().getTime();
    expect(t).toBeGreaterThanOrEqual(before);
    expect(t).toBeLessThanOrEqual(Date.now());
  });
});
