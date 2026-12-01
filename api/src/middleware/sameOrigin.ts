/**
 * Second defense for the device entrance, the session routes and enrollment
 * (specs/DEVICE_SESSION_TDD.md 7.4). SameSite=Strict on the cookies is the first.
 *
 * - `X-Trips-Client: pwa` is required. A cross-site page cannot add a custom header without a
 *   preflight, and the header is not in the CORS allowHeaders list.
 * - Other than GET and HEAD, an `Origin` must be present and equal the request URL's origin or a
 *   non-empty WEB_APP_ORIGIN. `Origin: null` never matches. Nothing depends on DEV_MODE.
 */
import type { Context, MiddlewareHandler } from "hono";
import type { Env } from "../db";

export const CLIENT_HEADER = "X-Trips-Client";
export const CLIENT_HEADER_VALUE = "pwa";

/** true when the request passes both rules. */
export function isSameOrigin(c: Context<Env>): boolean {
  if (c.req.header(CLIENT_HEADER) !== CLIENT_HEADER_VALUE) return false;
  const method = c.req.method.toUpperCase();
  if (method === "GET" || method === "HEAD") return true;
  const origin = c.req.header("Origin");
  if (!origin || origin === "null") return false;
  if (origin === new URL(c.req.url).origin) return true;
  const configured = c.env.WEB_APP_ORIGIN;
  return typeof configured === "string" && configured.length > 0 && origin === configured;
}

/** The refusal as a response, so deviceAuth and the middleware answer alike. */
export function sameOriginRefusal(c: Context<Env>): Response {
  c.header("Cache-Control", "no-store");
  return c.json({ error: "Forbidden" }, 403);
}

export const sameOrigin: MiddlewareHandler<Env> = async (c, next) => {
  if (!isSameOrigin(c)) return sameOriginRefusal(c);
  return next();
};
