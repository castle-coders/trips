import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  clearAutoSignInAt,
  clearLoginAttemptMark,
  isLoginAttemptMarked,
  markLoginAttempt,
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
import {
  bumpDeviceExchangedAt,
  clearDeviceEndPending,
  clearDeviceEnrollAfter,
  clearDeviceEnrolled,
  DEVICE_ENROLL_BLOCK_MAX_MS,
  getDeviceEnrollAfter,
  getDeviceEnrolled,
  getDeviceExchangedAt,
  getDeviceUser,
  isDeviceEndPending,
  isDeviceEnrolled,
  isDeviceEnrollBlocked,
  setDeviceEndPending,
  setDeviceEnrollAfter,
  setDeviceEnrolled,
  setDeviceUser,
} from "../src/lib/offline/flags";
import { MemoryStorage } from "./helpers";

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

describe("login attempt mark", () => {
  // The module keeps a copy of the mark in a variable that outlives a test, so each test clears
  // it first, and the module-copy tests load a fresh module with vi.resetModules().
  beforeEach(() => {
    vi.stubGlobal("sessionStorage", new MemoryStorage());
    clearLoginAttemptMark();
  });
  afterEach(() => clearLoginAttemptMark());

  it("is unset, set, read, cleared", () => {
    expect(isLoginAttemptMarked()).toBe(false);
    markLoginAttempt();
    expect(isLoginAttemptMarked()).toBe(true);
    expect(sessionStorage.getItem("offline_login_attempt")).toBe("1");
    clearLoginAttemptMark();
    expect(isLoginAttemptMarked()).toBe(false);
    expect(sessionStorage.getItem("offline_login_attempt")).toBeNull();
  });

  it("is per window: it is not written to localStorage", () => {
    markLoginAttempt();
    expect(localStorage.getItem("offline_login_attempt")).toBeNull();
  });

  it("blocked sessionStorage: read is false, write does not throw, the module copy holds", async () => {
    vi.resetModules();
    const fresh = await import("../src/lib/offline/flags");
    const boom = () => {
      throw new Error("blocked");
    };
    vi.stubGlobal("sessionStorage", { getItem: boom, setItem: boom, removeItem: boom, clear: boom });
    expect(fresh.isLoginAttemptMarked()).toBe(false);
    expect(() => fresh.markLoginAttempt()).not.toThrow();
    expect(fresh.isLoginAttemptMarked()).toBe(true);
    expect(() => fresh.clearLoginAttemptMark()).not.toThrow();
    expect(fresh.isLoginAttemptMarked()).toBe(false);
  });

  it("module copy survives sessionStorage being cleared; a fresh module does not have it", async () => {
    vi.resetModules();
    const a = await import("../src/lib/offline/flags");
    a.markLoginAttempt();
    sessionStorage.clear();
    expect(a.isLoginAttemptMarked()).toBe(true);
    vi.resetModules();
    const b = await import("../src/lib/offline/flags");
    expect(b.isLoginAttemptMarked()).toBe(false);
  });

  it("sessionStorage alone is enough in a fresh module (same window, new document)", async () => {
    markLoginAttempt();
    vi.resetModules();
    const b = await import("../src/lib/offline/flags");
    expect(b.isLoginAttemptMarked()).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// DEVICE_SESSION_TDD 10.1: the four device keys
// ---------------------------------------------------------------------------

describe("device flags (DEVICE_SESSION_TDD 10.1)", () => {
  const T = "2026-06-15T12:00:00.000Z";

  it("device_enrolled: not enrolled by default, then set, then cleared", () => {
    expect(getDeviceEnrolled()).toBeNull();
    expect(isDeviceEnrolled()).toBe(false);
    setDeviceEnrolled(T);
    expect(getDeviceEnrolled()).toBe(T);
    expect(isDeviceEnrolled()).toBe(true);
    expect(localStorage.getItem("device_enrolled")).toBe(T);
    clearDeviceEnrolled();
    expect(isDeviceEnrolled()).toBe(false);
    expect(localStorage.getItem("device_enrolled")).toBeNull();
  });

  it("device_user (G2): null by default, set, read back; an empty value is null", () => {
    expect(getDeviceUser()).toBeNull();
    setDeviceUser("user-fx-1");
    expect(getDeviceUser()).toBe("user-fx-1");
    expect(localStorage.getItem("device_user")).toBe("user-fx-1");
    localStorage.setItem("device_user", "");
    expect(getDeviceUser()).toBeNull();
  });

  it("clearDeviceEnrolled removes both device_enrolled and device_user (G2)", () => {
    setDeviceEnrolled(T);
    setDeviceUser("user-fx-1");
    clearDeviceEnrolled();
    expect(localStorage.getItem("device_enrolled")).toBeNull();
    expect(localStorage.getItem("device_user")).toBeNull();
    expect(getDeviceUser()).toBeNull();
    expect(isDeviceEnrolled()).toBe(false);
  });

  it("device_enrolled: an empty value is not enrolled", () => {
    localStorage.setItem("device_enrolled", "");
    expect(isDeviceEnrolled()).toBe(false);
    expect(getDeviceEnrolled()).toBeNull();
  });

  it("device_enroll_after: null by default, set, read back as stored, cleared", () => {
    expect(getDeviceEnrollAfter()).toBeNull();
    setDeviceEnrollAfter(T);
    expect(getDeviceEnrollAfter()).toBe(T);
    expect(localStorage.getItem("device_enroll_after")).toBe(T);
    clearDeviceEnrollAfter();
    expect(getDeviceEnrollAfter()).toBeNull();
  });

  it("device_end_pending: not pending by default, set, cleared", () => {
    expect(isDeviceEndPending()).toBe(false);
    setDeviceEndPending();
    expect(isDeviceEndPending()).toBe(true);
    expect(localStorage.getItem("device_end_pending")).toBe("1");
    clearDeviceEndPending();
    expect(isDeviceEndPending()).toBe(false);
  });

  it("device_exchanged_at: 0 by default, a bump adds one and returns the new value", () => {
    expect(getDeviceExchangedAt()).toBe(0);
    expect(bumpDeviceExchangedAt()).toBe(1);
    expect(bumpDeviceExchangedAt()).toBe(2);
    expect(getDeviceExchangedAt()).toBe(2);
    expect(localStorage.getItem("device_exchanged_at")).toBe("2");
  });

  it.each(["", "abc", "-3", "1.5", "NaN", "99999999999999999999"])("device_exchanged_at: %j reads as 0, and a bump starts from 0", (raw) => {
    localStorage.setItem("device_exchanged_at", raw);
    expect(getDeviceExchangedAt()).toBe(0);
    expect(bumpDeviceExchangedAt()).toBe(1);
  });

  it("blocked storage: reads give the defaults, writes do not throw", () => {
    throwingStorage();
    expect(getDeviceEnrolled()).toBeNull();
    expect(isDeviceEnrolled()).toBe(false);
    expect(getDeviceEnrollAfter()).toBeNull();
    expect(isDeviceEnrollBlocked(new Date())).toBe(false);
    expect(isDeviceEndPending()).toBe(false);
    expect(getDeviceExchangedAt()).toBe(0);
    expect(() => setDeviceEnrolled(T)).not.toThrow();
    expect(() => clearDeviceEnrolled()).not.toThrow();
    expect(() => setDeviceEnrollAfter(T)).not.toThrow();
    expect(() => clearDeviceEnrollAfter()).not.toThrow();
    expect(() => setDeviceEndPending()).not.toThrow();
    expect(() => clearDeviceEndPending()).not.toThrow();
    expect(() => bumpDeviceExchangedAt()).not.toThrow();
    expect(isDeviceEnrolled()).toBe(false);
  });

  describe("isDeviceEnrollBlocked", () => {
    const now = new Date("2026-06-15T12:00:00.000Z");
    const at = (offsetMs: number) => new Date(now.getTime() + offsetMs).toISOString();

    it("is not blocked with no value", () => {
      expect(isDeviceEnrollBlocked(now)).toBe(false);
    });
    it("is not blocked by an unparseable time", () => {
      setDeviceEnrollAfter("not a time");
      expect(isDeviceEnrollBlocked(now)).toBe(false);
    });
    it("is not blocked at exactly now (0 ahead)", () => {
      setDeviceEnrollAfter(at(0));
      expect(isDeviceEnrollBlocked(now)).toBe(false);
    });
    it("is not blocked by a time in the past", () => {
      setDeviceEnrollAfter(at(-1));
      expect(isDeviceEnrollBlocked(now)).toBe(false);
      setDeviceEnrollAfter(at(-DEVICE_ENROLL_BLOCK_MAX_MS));
      expect(isDeviceEnrollBlocked(now)).toBe(false);
    });
    it("is blocked 1 ms ahead", () => {
      setDeviceEnrollAfter(at(1));
      expect(isDeviceEnrollBlocked(now)).toBe(true);
    });
    it("is blocked at 24 hours exactly", () => {
      expect(DEVICE_ENROLL_BLOCK_MAX_MS).toBe(24 * 60 * 60 * 1000);
      setDeviceEnrollAfter(at(DEVICE_ENROLL_BLOCK_MAX_MS));
      expect(isDeviceEnrollBlocked(now)).toBe(true);
    });
    it("is not blocked at 24 hours + 1 ms (written under a wrong clock)", () => {
      setDeviceEnrollAfter(at(DEVICE_ENROLL_BLOCK_MAX_MS + 1));
      expect(isDeviceEnrollBlocked(now)).toBe(false);
    });
    it("is not blocked by a time far in the future", () => {
      setDeviceEnrollAfter("2099-01-01T00:00:00.000Z");
      expect(isDeviceEnrollBlocked(now)).toBe(false);
    });
  });
});
