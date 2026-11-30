// The invite page's sign-in rules (PWA_TDD 10.4, invite page). Pure: no navigation happens here.

import { describe, expect, it } from "vitest";
import { ApiError } from "../src/lib/api";
import { inviteFailure, inviteSignInPath } from "../src/lib/invite";

describe("inviteSignInPath", () => {
  it("is the Worker's invite page for the token, under the Invites & Linking application", () => {
    expect(inviteSignInPath("3f2b8c1e-0000-4000-8000-000000000000")).toBe(
      "/api/auth/invite/3f2b8c1e-0000-4000-8000-000000000000",
    );
  });

  it("never points at the main sign-in, which admits only existing users", () => {
    expect(inviteSignInPath("abc")).not.toContain("/auth/login");
  });

  it.each(["../../auth/login", "a/b", "a?next=//evil.example", "a#frag", "//evil.example", "%2e%2e", "a\\b"])(
    "encodes %s so it stays one segment under /api/auth/invite/",
    (token) => {
      const path = inviteSignInPath(token);
      expect(path.startsWith("/api/auth/invite/")).toBe(true);
      const segment = path.slice("/api/auth/invite/".length);
      expect(segment).not.toMatch(/[/?#\\]/);
      expect(decodeURIComponent(segment)).toBe(token);
      // A same-origin path: the URL parser keeps it on this origin and under the invite route.
      const url = new URL(path, "https://host.example");
      expect(url.origin).toBe("https://host.example");
      expect(url.pathname.startsWith("/api/auth/invite/")).toBe(true);
    },
  );
});

describe("inviteFailure: what the invite page does when a read or the accept fails", () => {
  it.each([
    ["an Access redirect (no Invites & Linking session)", new ApiError("access_redirect", "Unauthorized"), "sign-in"],
    ["no answer", new ApiError("network", "No connection"), "needs-connection"],
    ["a read timeout", new ApiError("timeout", "No connection"), "needs-connection"],
    ["a 503", new ApiError("http", "Request failed: 503", 503), "needs-connection"],
    ["an unknown or expired invite (404)", new ApiError("http", "Invite not found", 404), "error"],
    ["an invite already used (400)", new ApiError("http", "Invite already used", 400), "error"],
    ["a 401 from the Worker", new ApiError("http", "Unauthorized", 401), "error"],
    ["a non-API error", new Error("boom"), "error"],
    ["a thrown string", "boom", "error"],
  ] as const)("%s -> %s", (_label, err, expected) => {
    expect(inviteFailure(err)).toBe(expected);
  });

  it("only an Access redirect leads to a sign-in, and that sign-in is the invite page's", () => {
    const failures = [
      new ApiError("access_redirect", "Unauthorized"),
      new ApiError("network", "No connection"),
      new ApiError("http", "Invite not found", 404),
    ];
    const signIns = failures.filter((e) => inviteFailure(e) === "sign-in");
    expect(signIns).toHaveLength(1);
    expect(inviteSignInPath("t")).toBe("/api/auth/invite/t");
  });
});
