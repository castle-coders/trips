/**
 * Which entrance a request came in by (specs/DEVICE_SESSION_TDD.md 7.2). The fetch wrapper in
 * index.ts deletes any client-sent `x-trips-mount` and sets "device" itself for
 * `/api/device/*`, so this header is trustworthy inside the app.
 */
import type { Context, MiddlewareHandler } from "hono";
import type { Env } from "../db";

export type Mount = "access" | "device";

/** "device" only when `x-trips-mount` is exactly "device". */
export function mountOf(c: Context<Env>): Mount {
  return c.req.header("x-trips-mount") === "device" ? "device" : "access";
}

/** `404` on the other entrance, before anything else of the route runs. */
export function requireMount(m: Mount): MiddlewareHandler<Env> {
  return async (c, next) => {
    if (mountOf(c) !== m) {
      c.header("Cache-Control", "no-store");
      return c.json({ error: "Not found" }, 404);
    }
    return next();
  };
}

/**
 * Routes that need an Access sign-in and answer 404 on the device entrance (7.2). Only a list:
 * each route attaches `requireMount("access")` in its own definition, through Hono's router, and
 * never by comparing path strings. device.mount.test.ts walks this list. Paths are OpenAPI-style.
 */
export const STEP_UP_ROUTES: ReadonlyArray<{ method: "POST" | "PUT" | "DELETE"; path: string }> = [
  { method: "POST", path: "/auth/me/link-token" },
  { method: "POST", path: "/auth/me/link-preview" },
  { method: "POST", path: "/auth/me/link" },
  { method: "DELETE", path: "/auth/me/emails/{emailId}" },
  { method: "PUT", path: "/auth/me/emails/{emailId}/primary" },
  { method: "POST", path: "/admin/users" },
  { method: "PUT", path: "/admin/users/{userId}" },
  { method: "DELETE", path: "/admin/users/{userId}" },
  { method: "POST", path: "/admin/users/merge" },
  { method: "POST", path: "/admin/service-identities" },
  { method: "DELETE", path: "/admin/service-identities/{identityId}" },
  { method: "POST", path: "/admin/oauth-clients" },
  { method: "DELETE", path: "/admin/oauth-clients/{clientId}" },
  { method: "POST", path: "/trips/{tripId}/invites" },
];
