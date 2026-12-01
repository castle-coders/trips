import { drizzle } from "drizzle-orm/d1";
import type { OAuthHelpers } from "@cloudflare/workers-oauth-provider";
import * as schema from "./schema";

export interface AuthUser {
  id: string;
  email: string;
  name: string;
  role: string;
}

export type Channel = "web" | "service_token" | "mcp_stage1" | "mcp_oauth" | "dev" | "device_session";

export interface Actor extends AuthUser {
  channel: Channel;
  /** OAuth client id (mcp_oauth) or service identity common name (service_token, mcp_stage1). */
  clientId: string | null;
  /**
   * Human-readable client name for the Activity feed's "via" badge: the OAuth client's registered
   * `client_name` (mcp_oauth; null for CIMD or unknown clients) or the service identity common
   * name (service_token, mcp_stage1). Null for web and dev.
   */
  clientName: string | null;
  /** Cloudflare cf-ray when present. */
  requestId: string | null;
}

/**
 * The `cf-ray` header as a request id, or null. Cloudflare sets the header at the edge, but
 * nothing guarantees that for direct or dev requests, so the value is bounded and charset-checked
 * before it is stored in audit_events (AUDIT_TDD 4.3).
 */
export function requestIdFrom(header: string | null | undefined): string | null {
  if (!header) return null;
  const v = header.trim();
  return v.length > 0 && v.length <= 64 && /^[A-Za-z0-9._-]+$/.test(v) ? v : null;
}

export interface CfIdentity {
  email: string;
  name: string;
}

/** Cloudflare Workers ratelimit binding (`[[unsafe.bindings]] type = "ratelimit"`). */
export interface RateLimiter {
  limit(opts: { key: string }): Promise<{ success: boolean }>;
}

export type Env = {
  Bindings: {
    DB: D1Database;
    CF_ACCESS_TEAM_DOMAIN: string;
    CF_ACCESS_AUDIENCE: string;
    CF_ACCESS_INVITE_AUDIENCE: string;
    WEB_APP_ORIGIN?: string;
    BOOTSTRAP_ADMIN_EMAIL?: string;
    DEV_MODE?: string;
    EXTERNAL_EVAL_PRIVATE_KEY: string;
    EXTERNAL_EVAL_KEY_ID?: string;
    /** Per-IP limiter on the External Evaluation endpoints (namespace 1001). */
    EVAL_RATE_LIMITER?: RateLimiter;
    /** Per-user limiter on MCP tool calls, keyed on userId (namespace 1002). */
    MCP_RATE_LIMITER?: RateLimiter;

    // --- Stage 2: OAuth authorization server on the MCP hostname (TDD 7, 8) ---

    /** OAuth provider storage: clients, grants, hashed tokens, consent and upstream state. */
    OAUTH_KV: KVNamespace;
    /**
     * Set by the library only inside `OAuthProvider.fetch` (MCP hostname). Main-hostname
     * code must use `getOAuthApi(buildProviderOptions(env), env)` instead.
     */
    OAUTH_PROVIDER?: OAuthHelpers;
    /** Per-IP limiter on /authorize, /oauth/token, /oauth/register, keyed on cf-connecting-ip (namespace 1003). */
    OAUTH_RATE_LIMITER?: RateLimiter;
    /** Bare MCP hostname. Empty or unset disables Stage 2 dispatch entirely. */
    MCP_HOST?: string;
    /** Public MCP endpoint, `https://<mcp-host>/mcp`; the OAuth protected-resource identifier. */
    MCP_PUBLIC_URL?: string;
    /** Access for SaaS (OIDC) upstream endpoints and issuer. */
    ACCESS_AUTHORIZATION_URL?: string;
    ACCESS_TOKEN_URL?: string;
    ACCESS_JWKS_URL?: string;
    ACCESS_ISSUER?: string;
    /** Secrets (`wrangler secret put`): Access for SaaS OIDC client credentials. */
    ACCESS_CLIENT_ID?: string;
    ACCESS_CLIENT_SECRET?: string;

    // --- Device sessions (DEVICE_SESSION_TDD 2) ---

    /** "on" enables the device entrance and enrollment; anything else leaves them answering 404. */
    DEVICE_SESSIONS?: string;
    /** Whole-number durations as strings; read only through deviceSessionConfig. */
    DEVICE_SESSION_TTL_HOURS?: string;
    DEVICE_IDLE_DAYS?: string;
    DEVICE_MAX_AGE_DAYS?: string;
    /** Per-IP limiter on the device session routes (namespace 1004). */
    SESSION_RATE_LIMITER?: RateLimiter;
    /** Per-IP limiter counting refused device-session requests (namespace 1005). */
    DEVICE_AUTH_RATE_LIMITER?: RateLimiter;
  };
  Variables: {
    user: Actor;
    cfIdentity: CfIdentity;
    /** ISO time the verified Access token was issued (`iat`); the dev header sets the request time. */
    accessIssuedAt?: string;
  };
};

export function getDb(d1: D1Database) {
  return drizzle(d1, { schema });
}
