import { OpenAPIHono } from "@hono/zod-openapi";
import { apiReference } from "@scalar/hono-api-reference";
import { authMiddleware } from "./middleware/auth";
import { requireAdmin } from "./middleware/admin";
import { requireTripEditor } from "./middleware/tripRole";
import { evalRateLimit } from "./middleware/rateLimit";
import type { Env } from "./db";
import authRoutes from "./routes/auth";
import adminRoutes from "./routes/admin";
import tripRoutes from "./routes/trips";
import participantRoutes from "./routes/participants";
import expenseRoutes from "./routes/expenses";
import documentRoutes from "./routes/documents";
import itineraryRoutes from "./routes/itineraries";
import inviteRoutes from "./routes/invites";
import auditRoutes from "./routes/audit";
import evalRoutes from "./routes/eval";
import mcpStage1 from "./mcp/stage1";
import { cors } from "hono/cors";
import { ServiceError, SERVICE_ERROR_STATUS, serviceErrorBody } from "./services/errors";
import { getOAuthProvider, OAUTH_RATE_LIMITED_PATHS } from "./oauth/provider";
import { deviceSessionConfig } from "./services/deviceSessions";
import { clearSessionCookieLines } from "./lib/sessionCookies";
import sessionRoutes from "./routes/session";

const app = new OpenAPIHono<Env>();

// Map service-layer errors to HTTP. Anything else keeps Hono's default handler behavior
// (HTTPException -> its response; otherwise log and 500 "Internal Server Error").
app.onError((err, c) => {
  if (err instanceof ServiceError) {
    return c.json(serviceErrorBody(err), SERVICE_ERROR_STATUS[err.code]);
  }
  if ("getResponse" in err) {
    const res = err.getResponse();
    return c.newResponse(res.body, res);
  }
  console.error(err);
  return c.text("Internal Server Error", 500);
});

app.use("*", (c, next) => {
  const allowedOrigins = ["http://localhost:5173", c.env.WEB_APP_ORIGIN].filter(Boolean);
  return cors({
    origin: (origin) => {
      if (allowedOrigins.includes(origin)) return origin;
      if (origin.endsWith(".trips-web-cm1.pages.dev")) return origin;
      return null;
    },
    allowHeaders: ["Content-Type", "Authorization", "CF-Access-Jwt-Assertion", "X-Dev-User-Email"],
    allowMethods: ["POST", "GET", "OPTIONS", "PUT", "DELETE"],
    exposeHeaders: ["Content-Length"],
    maxAge: 600,
    credentials: true,
  })(c, next);
});

// Public routes (no auth required)
app.route("/auth", authRoutes);
// Device entrance only (requireMount("device") inside); the Access entrance gets 404.
app.route("/session", sessionRoutes);
app.use("/eval/*", evalRateLimit);
app.route("/eval", evalRoutes);
// OpenAPI spec + docs (public)
app.doc("/openapi.json", {
  openapi: "3.1.0",
  info: {
    title: "Trips API",
    version: "1.0.0",
    description: "Travel itinerary management API for Openclaw",
  },
});
app.get(
  "/docs",
  apiReference({
    url: "/openapi.json",
  })
);

// Authenticated routes
app.use("/trips/*", authMiddleware);
app.use("/admin/*", authMiddleware);

// Block viewers from write operations on trip resources
app.use("/trips/*", requireTripEditor);

// Admin-only routes
app.use("/admin/*", requireAdmin);

// Mount routes
app.route("/trips", tripRoutes);
app.route("/trips/:tripId/participants", participantRoutes);
app.route("/trips/:tripId/expenses", expenseRoutes);
app.route("/trips/:tripId/documents", documentRoutes);
app.route("/trips/:tripId/itineraries", itineraryRoutes);
app.route("/trips/:tripId/invites", inviteRoutes);
app.route("/trips/:tripId/audit", auditRoutes);
app.route("/admin", adminRoutes);
// MCP (Cloudflare Access); the route itself applies authMiddleware, so /api/mcp is never unauthenticated
app.route("/", mcpStage1);

/** Query parameters that look like credentials. Tokens are accepted only in the Authorization header. */
const QUERY_CREDENTIAL_PARAMS: ReadonlySet<string> = new Set(["token", "access_token", "apikey"]);

function hasQueryCredential(url: URL): boolean {
  for (const name of url.searchParams.keys()) {
    if (QUERY_CREDENTIAL_PARAMS.has(name.toLowerCase())) return true;
  }
  return false;
}

/** Stage 2: everything on the MCP hostname goes through the OAuth provider (TDD 5). No CORS here. */
async function handleMcpHost(request: Request, url: URL, env: Env["Bindings"], ctx: ExecutionContext): Promise<Response> {
  // Before the provider: otherwise a query-only token gets the library's 401 first (spike 8).
  if (hasQueryCredential(url)) {
    return Response.json(
      { error: "invalid_request", error_description: "Credentials must be sent in the Authorization header, not the URL" },
      { status: 400, headers: { "Cache-Control": "no-store" } },
    );
  }
  // Per-IP limit on the OAuth endpoints; the library serves token and registration itself.
  if (OAUTH_RATE_LIMITED_PATHS.has(url.pathname) && env.OAUTH_RATE_LIMITER) {
    const ip = request.headers.get("cf-connecting-ip") ?? "unknown";
    const { success } = await env.OAUTH_RATE_LIMITER.limit({ key: ip });
    if (!success) {
      return Response.json({ error: "Too many requests" }, { status: 429 });
    }
  }
  return getOAuthProvider(env).fetch(request, env, ctx);
}

/** The device entrance (DEVICE_SESSION_TDD 7.1). `/api/device/*` is the path Access lets through. */
const DEVICE_PREFIX = "/api/device";
/** The "Trips - Eval" Access Bypass prefix; the same raw-path rule applies to it. */
const EVAL_PREFIX = "/api/eval";
/** What the device entrance can reach, as paths after the prefix. */
const DEVICE_ALLOWED: readonly RegExp[] = [
  /^\/session\/(exchange|logout)$/,
  /^\/trips(\/|$)/,
  /^\/admin(\/|$)/,
  /^\/auth\/me(\/|$)/,
  /^\/auth\/users$/,
];

/** The part of the request URL between the authority and `?`/`#`, as written (not normalized). */
function rawPathOf(requestUrl: string): string {
  const m = /^[a-z][a-z0-9+.-]*:\/\/[^/\\?#]*([^?#]*)/i.exec(requestUrl);
  return m ? m[1] : "";
}

/**
 * The raw path as an edge that reads it differently might see it (7.1, F7, N3): lowercased,
 * `%2e` and `%2f` decoded, a backslash a slash, repeated slashes collapsed. For the prefix test
 * only; never used to route.
 */
function foldRawPath(raw: string): string {
  return raw
    .toLowerCase()
    .replace(/%2e/g, ".")
    .replace(/%2f/g, "/")
    .replace(/%5c/g, "/")
    .replace(/\\/g, "/")
    .replace(/\/{2,}/g, "/");
}

function isUnder(pathname: string, prefix: string): boolean {
  return pathname === prefix || pathname.startsWith(`${prefix}/`);
}

/** A wrapper `404`. `X-Trips-Device` says why (7.1); no route sets it. */
function wrapperNotFound(marker: "off" | "not-allowed" | null, setCookies: readonly string[] = []): Response {
  const headers = new Headers({ "Cache-Control": "no-store" });
  if (marker) headers.set("X-Trips-Device", marker);
  for (const line of setCookies) headers.append("Set-Cookie", line);
  return new Response("Not found", { status: 404, headers });
}

export default {
  fetch(request: Request, env: unknown, ctx: ExecutionContext) {
    // Taken before anything rebuilds the request, which would normalize the URL.
    const rawPath = foldRawPath(rawPathOf(request.url));
    // A client cannot choose its entrance: its own header is removed before any path sees it,
    // the MCP hostname included. The wrapper sets the real value for /api/device/* below.
    if (request.headers.has("x-trips-mount")) {
      const clean = new Headers(request.headers);
      clean.delete("x-trips-mount");
      request = new Request(request, { headers: clean });
    }
    const url = new URL(request.url);
    const bindings = env as Env["Bindings"];
    // URL.hostname is always lowercase, so compare case-insensitively.
    if (bindings.MCP_HOST && url.hostname === bindings.MCP_HOST.toLowerCase()) {
      return handleMcpHost(request, url, bindings, ctx);
    }
    // The "Trips" Access application covers "<host>/api/*". When Access has no page to return to
    // after a login (the login it offers after sign-out, the App Launcher, an expired login link),
    // it sends the browser to the application's domain as written, which is this literal path.
    if (request.method === "GET" && (url.pathname === "/api/*" || url.pathname === "/api/%2A")) {
      return new Response(null, { status: 302, headers: { Location: "/", "Cache-Control": "no-store" } });
    }
    // Fail closed on a path Access may read differently from the Worker (7.1, F7, N3): a raw path
    // under a Bypass prefix whose parsed path is not under it never reaches a route.
    if (rawPath.startsWith(DEVICE_PREFIX) && !isUnder(url.pathname, DEVICE_PREFIX)) {
      return wrapperNotFound("not-allowed");
    }
    if (rawPath.startsWith(EVAL_PREFIX) && !isUnder(url.pathname, EVAL_PREFIX)) {
      return wrapperNotFound(null);
    }
    // The device prefix is tested first, because `/api/device/...` also starts with `/api/`.
    if (isUnder(url.pathname, DEVICE_PREFIX)) {
      const inner = url.pathname.slice(DEVICE_PREFIX.length) || "/";
      if (!deviceSessionConfig(bindings)) {
        // A sign-out while the switch is off cannot end the row, so clear the cookies (13, F6).
        // No database call: the lines are built from the request URL alone.
        return wrapperNotFound("off", isUnder(inner, "/session") ? clearSessionCookieLines(url) : []);
      }
      if (!DEVICE_ALLOWED.some((re) => re.test(inner))) {
        return wrapperNotFound("not-allowed");
      }
      url.pathname = inner;
      const headers = new Headers(request.headers);
      headers.set("x-trips-mount", "device");
      request = new Request(url, new Request(request, { headers }));
    } else if (url.pathname.startsWith("/api/") || url.pathname === "/api") {
      url.pathname = url.pathname.slice(4) || "/";
      request = new Request(url, request);
    }
    return app.fetch(request, env as never, ctx);
  },
};
