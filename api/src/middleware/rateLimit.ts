import type { Context, MiddlewareHandler } from "hono";
import type { Env } from "../db";

interface RateLimiter {
  limit(opts: { key: string }): Promise<{ success: boolean }>;
}

type EvalEnv = Env & {
  Bindings: Env["Bindings"] & { EVAL_RATE_LIMITER?: RateLimiter };
};

export const evalRateLimit: MiddlewareHandler<EvalEnv> = async (c, next) => {
  const limiter = c.env.EVAL_RATE_LIMITER;
  if (!limiter) return next();

  const ip = c.req.header("cf-connecting-ip") ?? "unknown";
  const { success } = await limiter.limit({ key: ip });
  if (!success) {
    return c.json({ error: "Too many requests" }, 429);
  }
  return next();
};

type McpEnv = Env & {
  Bindings: Env["Bindings"] & { MCP_RATE_LIMITER?: RateLimiter };
};

/** Per-user limit on /mcp. Must run after authMiddleware (needs c.get("user")). No-op without the binding. */
export const mcpRateLimit: MiddlewareHandler<McpEnv> = async (c, next) => {
  const limiter = c.env.MCP_RATE_LIMITER;
  if (!limiter) return next();

  const { success } = await limiter.limit({ key: c.get("user").id });
  if (!success) {
    return c.json({ error: "Too many requests" }, 429);
  }
  return next();
};

/**
 * Per-IP limit on the device exchange and on enrollment (TDD 8.2, 8.5): keyed on cf-connecting-ip,
 * `429` on refusal, a no-op without the binding. Never on logout (F5).
 */
export const sessionRateLimit: MiddlewareHandler<Env> = async (c, next) => {
  const limiter = c.env.SESSION_RATE_LIMITER;
  if (!limiter) return next();

  const ip = c.req.header("cf-connecting-ip") ?? "unknown";
  const { success } = await limiter.limit({ key: ip });
  if (!success) {
    return c.json({ error: "Too many requests" }, 429);
  }
  return next();
};

/**
 * The failed-auth limiter (TDD 7.3, F11, N4). The binding has no read-only check, so call this
 * only after deviceAuth has refused a request: it counts that refusal and returns `false` when the
 * IP is past the limit (the caller then answers 429 instead of 401). A no-op (`true`) without the
 * binding. A request with a valid session, and every logout, never calls it.
 */
export async function countDeviceAuthFailure(c: Context<Env>): Promise<boolean> {
  const limiter = c.env.DEVICE_AUTH_RATE_LIMITER;
  if (!limiter) return true;

  const ip = c.req.header("cf-connecting-ip") ?? "unknown";
  const { success } = await limiter.limit({ key: ip });
  return success;
}
