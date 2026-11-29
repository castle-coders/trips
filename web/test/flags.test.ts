import { describe, expect, it, vi } from "vitest";
import {
  clearAutoSignInAt,
  clearOwnerMirror,
  clearSignoutPending,
  clearWipePending,
  dismissInstallCard,
  getAutoSignInAt,
  getOwnerMirror,
  isAutoSignInSignedOut,
  isInstallCardDismissed,
  isSignoutPending,
  getSignoutAttemptAt,
  isWipePending,
  markSignoutAttempt,
  setAutoSignInAt,
  setAutoSignInSignedOut,
  setOwnerMirror,
  setSignoutPending,
  setWipePending,
} from "../src/lib/offline/flags";

function throwingStorage() {
  const boom = () => {
    throw new Error("storage blocked");
  };
  vi.stubGlobal("localStorage", { getItem: boom, setItem: boom, removeItem: boom, clear: boom });
}

describe("owner mirror", () => {
  it("is null by default, then set, then cleared", () => {
    expect(getOwnerMirror()).toBeNull();
    setOwnerMirror("user-a");
    expect(getOwnerMirror()).toBe("user-a");
    expect(localStorage.getItem("offline_owner_id")).toBe("user-a");
    clearOwnerMirror();
    expect(getOwnerMirror()).toBeNull();
  });
});

describe("install card", () => {
  it("is not dismissed by default, then dismissed", () => {
    expect(isInstallCardDismissed()).toBe(false);
    dismissInstallCard();
    expect(isInstallCardDismissed()).toBe(true);
    expect(localStorage.getItem("offline_install_card_dismissed")).toBe("1");
  });
});

describe("sign-out pending", () => {
  const KEY = "offline_signout_pending";
  const T = "2026-06-15T12:00:00.000Z";

  it("is not pending by default and has no attempt", () => {
    expect(isSignoutPending()).toBe(false);
    expect(getSignoutAttemptAt()).toBeNull();
  });

  it("setSignoutPending stores \"1\", returns true, and there is no attempt yet", () => {
    expect(setSignoutPending()).toBe(true);
    expect(localStorage.getItem(KEY)).toBe("1");
    expect(isSignoutPending()).toBe(true);
    expect(getSignoutAttemptAt()).toBeNull();
  });

  it("markSignoutAttempt keeps it pending and records the time", () => {
    setSignoutPending();
    markSignoutAttempt(T);
    expect(isSignoutPending()).toBe(true);
    expect(getSignoutAttemptAt()).toBe(T);
    expect(localStorage.getItem(KEY)).toBe(T);
  });

  it("returns an unparseable stored value as it is", () => {
    localStorage.setItem(KEY, "garbage");
    expect(isSignoutPending()).toBe(true);
    expect(getSignoutAttemptAt()).toBe("garbage");
  });

  it("any stored value counts as pending", () => {
    for (const v of ["1", T, "2", "0", "garbage"]) {
      localStorage.setItem(KEY, v);
      expect(isSignoutPending()).toBe(true);
    }
    localStorage.removeItem(KEY);
    expect(isSignoutPending()).toBe(false);
  });

  it("setSignoutPending resets a stored time back to \"1\"", () => {
    markSignoutAttempt(T);
    expect(setSignoutPending()).toBe(true);
    expect(getSignoutAttemptAt()).toBeNull();
    expect(localStorage.getItem(KEY)).toBe("1");
  });

  it("clearSignoutPending clears a stored time", () => {
    markSignoutAttempt(T);
    clearSignoutPending();
    expect(isSignoutPending()).toBe(false);
    expect(getSignoutAttemptAt()).toBeNull();
  });
});

describe("wipe pending", () => {
  it("round trips", () => {
    expect(isWipePending()).toBe(false);
    setWipePending();
    expect(isWipePending()).toBe(true);
    expect(localStorage.getItem("offline_wipe_pending")).toBe("1");
    clearWipePending();
    expect(isWipePending()).toBe(false);
  });
});

describe("auto sign-in", () => {
  it("is null by default and keeps an ISO time", () => {
    expect(getAutoSignInAt()).toBeNull();
    expect(isAutoSignInSignedOut()).toBe(false);
    setAutoSignInAt("2026-03-01T10:00:00.000Z");
    expect(getAutoSignInAt()).toBe("2026-03-01T10:00:00.000Z");
    expect(isAutoSignInSignedOut()).toBe(false);
  });

  it("can hold signed_out, and a time replaces it", () => {
    setAutoSignInSignedOut();
    expect(isAutoSignInSignedOut()).toBe(true);
    setAutoSignInAt("2026-03-01T10:00:00.000Z");
    expect(isAutoSignInSignedOut()).toBe(false);
  });

  it("clearAutoSignInAt removes the current key, signed_out and the legacy key", () => {
    setAutoSignInSignedOut();
    localStorage.setItem("auto_signin_at", "2026-01-01T00:00:00.000Z");
    clearAutoSignInAt();
    expect(getAutoSignInAt()).toBeNull();
    expect(isAutoSignInSignedOut()).toBe(false);
    expect(localStorage.getItem("auto_signin_at")).toBeNull();
  });
});

describe("storage that throws", () => {
  it("reads give the defaults", () => {
    throwingStorage();
    expect(getOwnerMirror()).toBeNull();
    expect(isInstallCardDismissed()).toBe(false);
    expect(isSignoutPending()).toBe(false);
    expect(getSignoutAttemptAt()).toBeNull();
    expect(isWipePending()).toBe(false);
    expect(getAutoSignInAt()).toBeNull();
    expect(isAutoSignInSignedOut()).toBe(false);
  });

  it("writes do not throw", () => {
    throwingStorage();
    expect(() => {
      setOwnerMirror("user-a");
      clearOwnerMirror();
      dismissInstallCard();
      markSignoutAttempt("2026-06-15T12:00:00.000Z");
      clearSignoutPending();
      setWipePending();
      clearWipePending();
      setAutoSignInAt("2026-03-01T10:00:00.000Z");
      setAutoSignInSignedOut();
      clearAutoSignInAt();
    }).not.toThrow();
  });

  it("setSignoutPending returns false", () => {
    throwingStorage();
    expect(setSignoutPending()).toBe(false);
  });

  it("setSignoutPending returns false when storage accepts the write but does not keep it", () => {
    vi.stubGlobal("localStorage", {
      getItem: () => null,
      setItem: () => {},
      removeItem: () => {},
    });
    expect(setSignoutPending()).toBe(false);
  });
});
