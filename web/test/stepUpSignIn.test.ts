// DEVICE_SESSION_TDD 10.4b H4: `stepUpSignIn` does nothing with no connection. There is no DOM here, so the
// provider is rendered once to a string (`react-dom/server`) and the function is taken from the context
// during that render. Effects do not run, which is enough: the function is built from refs and imports.
import { createElement } from "react";
import { renderToString } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";


async function captured(onLine: boolean | undefined) {
  vi.resetModules();
  const navigated = vi.fn();
  vi.stubGlobal("navigator", onLine === undefined ? {} : { onLine });
  vi.stubGlobal("window", { location: { assign: navigated, replace: navigated, href: "/", origin: "https://example.test", pathname: "/", search: "" }, matchMedia: () => ({ matches: false }) });
  vi.doMock("../src/lib/signIn", () => ({ signIn: navigated }));
  const { AuthProvider, useAuth } = await import("../src/lib/auth");
  const session = await import("../src/lib/offline/session");
  const holder: { fn: (() => void) | null } = { fn: null };
  const Probe = ({ take }: { take: (f: () => void) => void }) => {
    take(useAuth().stepUpSignIn);
    return null;
  };
  renderToString(createElement(AuthProvider, null, createElement(Probe, { take: (f) => (holder.fn = f) })));
  return { stepUpSignIn: holder.fn as unknown as () => void, navigated, session };
}

beforeEach(() => vi.resetModules());
afterEach(() => vi.doUnmock("../src/lib/signIn"));

describe("stepUpSignIn (H4)", () => {
  it("offline: neither marks a login attempt nor navigates", async () => {
    const f = await captured(false);
    f.stepUpSignIn();
    expect(f.navigated).not.toHaveBeenCalled();
    expect(f.session.backedOutOfLogin()).toBe(false);
  });

  it.each([[true], [undefined]])("online (navigator.onLine %s): marks the attempt and navigates once", async (onLine) => {
    const f = await captured(onLine);
    f.stepUpSignIn();
    expect(f.navigated).toHaveBeenCalledTimes(1);
    expect(f.session.backedOutOfLogin()).toBe(true);
  });
});
