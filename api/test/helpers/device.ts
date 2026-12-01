// Test client for the device entrance (specs/DEVICE_SESSION_TDD.md 12, amended for spike items 5 and 7).
//
// Every request goes through `worker.fetch(req, { ...env, DEVICE_SESSIONS: "on" }, ctx)` as
// test/grants.test.ts does for MCP_HOST, because `asUser` runs with the pool's env where the
// switch is unset. Switched-off cases pass `{ DEVICE_SESSIONS: "" }` as the env override.
//
// Origin is TEST_ORIGIN (reaches the Worker unchanged, so cookie names are the https ones and carry
// `Secure`). Cookies are read with `headers.getSetCookie()`, never `headers.get("set-cookie")`.
// Tokens are never fixed in a test: use `freshToken()` or read them from the jar. Never print them.
import { createExecutionContext, waitOnExecutionContext } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { eq } from "drizzle-orm";
import type { Env } from "../../src/db";
import { deviceSessions } from "../../src/db/schema";
import worker from "../../src/index";
import { testDb } from "./db";
import { TEST_ORIGIN } from "./http";

export type Bindings = Env["Bindings"];
/** Env overrides for one request, layered over the pool env and the switch. */
export type EnvOverride = Partial<Record<keyof Bindings | "SESSION_RATE_LIMITER" | "DEVICE_AUTH_RATE_LIMITER", unknown>>;

export const SESSION_COOKIE = "__Secure-trips_session";
export const DEVICE_COOKIE = "__Secure-trips_device";
export const SESSION_PATH = "/api/device";
export const DEVICE_PATH = "/api/device/session";
export const CLIENT_HEADER = "X-Trips-Client";

/** The env a device test runs with: the pool env, the switch on, then the overrides. */
export function deviceEnv(over: EnvOverride = {}): Bindings {
  return { ...(env as unknown as Bindings), DEVICE_SESSIONS: "on", ...over } as Bindings;
}

/** A limiter binding that refuses every call (429 from the route that uses it). */
export function refusingLimiter(): { limit(o: { key: string }): Promise<{ success: boolean }>; calls: number } {
  const l = {
    calls: 0,
    async limit() {
      l.calls++;
      return { success: false };
    },
  };
  return l;
}

/** A limiter that admits every call and counts them (to prove a route never calls it). */
export function countingLimiter(): { limit(o: { key: string }): Promise<{ success: boolean }>; calls: number } {
  const l = {
    calls: 0,
    async limit() {
      l.calls++;
      return { success: true };
    },
  };
  return l;
}

/** A random value for a cookie or a planted token. Never a fixed string that could look real. */
export function freshToken(): string {
  const b = crypto.getRandomValues(new Uint8Array(32));
  return btoa(String.fromCharCode(...b)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

/** Send a prepared request through the real Worker with the switch on (or as overridden). */
export async function sendToWorker(req: Request, over: EnvOverride = {}): Promise<Response> {
  const ctx = createExecutionContext();
  const res = await worker.fetch(req, deviceEnv(over), ctx);
  await waitOnExecutionContext(ctx);
  return res;
}

export interface SendOptions {
  method?: string;
  /** JSON body (a string is sent as is). */
  body?: unknown;
  headers?: Record<string, string>;
  /** Raw `Cookie` header, sent exactly as given (for planted duplicates and arbitrary cookies). */
  cookie?: string;
  /** Dev header identity (Access entrance). */
  as?: string;
  /** Add `X-Trips-Client: pwa`. Default false for `send`, true for the DeviceClient. */
  client?: boolean;
  /** `Origin` header: a string, `null` for none. Default none for `send`, TEST_ORIGIN for the client. */
  origin?: string | null;
  env?: EnvOverride;
}

/** Send any request: nothing is added that the options do not name. `path` is relative to the test origin. */
export function send(path: string, opts: SendOptions = {}): Promise<Response> {
  const headers = new Headers(opts.headers);
  if (opts.as) headers.set("X-Dev-User-Email", opts.as);
  if (opts.client) headers.set(CLIENT_HEADER, "pwa");
  if (opts.origin) headers.set("Origin", opts.origin);
  if (opts.cookie !== undefined) headers.set("Cookie", opts.cookie);
  let body: string | undefined;
  if (opts.body !== undefined) {
    body = typeof opts.body === "string" ? opts.body : JSON.stringify(opts.body);
    if (!headers.has("content-type")) headers.set("content-type", "application/json");
  }
  const method = opts.method ?? (body !== undefined ? "POST" : "GET");
  const url = /^https?:\/\//.test(path) ? path : TEST_ORIGIN + path;
  return sendToWorker(new Request(url, { method, headers, body }), opts.env);
}

// --- Set-Cookie ---

export interface ParsedCookie {
  name: string;
  value: string;
  path: string | null;
  maxAge: number | null;
  httpOnly: boolean;
  secure: boolean;
  sameSite: string | null;
  domain: string | null;
  /** Attribute names, lowercased, as they appeared. */
  attributes: string[];
  raw: string;
}

export function parseSetCookie(line: string): ParsedCookie {
  const [pair, ...attrs] = line.split(";").map((s) => s.trim());
  const eq = pair.indexOf("=");
  const out: ParsedCookie = {
    name: pair.slice(0, eq),
    value: pair.slice(eq + 1),
    path: null,
    maxAge: null,
    httpOnly: false,
    secure: false,
    sameSite: null,
    domain: null,
    attributes: [],
    raw: line,
  };
  for (const a of attrs) {
    const i = a.indexOf("=");
    const k = (i < 0 ? a : a.slice(0, i)).toLowerCase();
    const v = i < 0 ? "" : a.slice(i + 1);
    out.attributes.push(k);
    if (k === "path") out.path = v;
    else if (k === "max-age") out.maxAge = Number(v);
    else if (k === "httponly") out.httpOnly = true;
    else if (k === "secure") out.secure = true;
    else if (k === "samesite") out.sameSite = v;
    else if (k === "domain") out.domain = v;
  }
  return out;
}

/** The raw Set-Cookie lines. `getSetCookie` is missing from this project's lib typings, so it is cast here once. */
export function setCookieLines(res: Response): string[] {
  return (res.headers as unknown as { getSetCookie(): string[] }).getSetCookie();
}

/** Every Set-Cookie line of a response, parsed. */
export function setCookies(res: Response): ParsedCookie[] {
  return setCookieLines(res).map(parseSetCookie);
}

/** True for a clearing line: empty value and `Max-Age=0`. */
export function isCleared(c: ParsedCookie): boolean {
  return c.value === "" && c.maxAge === 0;
}

// --- Cookie jar ---

/** A browser-like jar: keyed by name and path, sent only to matching paths, emptied by `Max-Age<=0`. */
export class CookieJar {
  private cookies = new Map<string, ParsedCookie>();
  private key = (name: string, path: string | null) => `${name}\u0000${path ?? "/"}`;

  update(res: Response): void {
    for (const c of setCookies(res)) {
      if (c.maxAge !== null && c.maxAge <= 0) this.cookies.delete(this.key(c.name, c.path));
      else this.cookies.set(this.key(c.name, c.path), c);
    }
  }
  /** The value stored under a name (first path found), or undefined. */
  get(name: string, path?: string): string | undefined {
    for (const c of this.cookies.values()) if (c.name === name && (path === undefined || c.path === path)) return c.value;
    return undefined;
  }
  set(name: string, value: string, path: string): void {
    this.cookies.set(this.key(name, path), { ...parseSetCookie(`${name}=${value}; Path=${path}`) });
  }
  delete(name: string, path: string): void {
    this.cookies.delete(this.key(name, path));
  }
  has(name: string, path?: string): boolean {
    return this.get(name, path) !== undefined;
  }
  clear(): void {
    this.cookies.clear();
  }
  /** Parsed cookies currently held (for attribute checks). */
  all(): ParsedCookie[] {
    return [...this.cookies.values()];
  }
  /** The `Cookie` header a browser would send to `pathname`, or null when none match (path-match rule). */
  headerFor(pathname: string): string | null {
    const parts: string[] = [];
    for (const c of this.cookies.values()) {
      const p = c.path ?? "/";
      if (pathname === p || pathname.startsWith(p.endsWith("/") ? p : `${p}/`)) parts.push(`${c.name}=${c.value}`);
    }
    return parts.length ? parts.join("; ") : null;
  }
}

// --- The device client ---

export interface RequestOptions {
  method?: string;
  body?: unknown;
  headers?: Record<string, string>;
  /** Replace the jar's Cookie header with this exact one (null: send no Cookie header at all). */
  cookie?: string | null;
  /** Extra raw cookies appended to what the jar sends (planted duplicates). */
  extraCookie?: string;
  /** Leave out `X-Trips-Client`. */
  noClient?: boolean;
  /** `Origin`: a string, or null for none. Default TEST_ORIGIN. */
  origin?: string | null;
  env?: EnvOverride;
  /** Do not read Set-Cookie into the jar. */
  keepJar?: boolean;
}

/**
 * A device as the installed app sees it: a jar of both cookies, requests with the client header and
 * an Origin, and the jar kept in step with every Set-Cookie (deletions included).
 */
export class DeviceClient {
  readonly jar = new CookieJar();
  /** `cf-connecting-ip` of this client: the limiters are keyed on it, so each client has its own counter. */
  readonly ip = Array.from(crypto.getRandomValues(new Uint8Array(4))).join(".");
  /** Set by `enroll`. */
  id = "";
  constructor(public readonly email: string) {}

  /** Request to a public path (`/api/device/...` or `/api/...`), with the jar's cookies for that path. */
  async request(path: string, opts: RequestOptions = {}): Promise<Response> {
    const headers: Record<string, string> = { "cf-connecting-ip": this.ip, ...(opts.headers ?? {}) };
    if (!opts.noClient) headers[CLIENT_HEADER] = "pwa";
    let cookie: string | null;
    if (opts.cookie !== undefined) cookie = opts.cookie;
    else cookie = this.jar.headerFor(new URL(TEST_ORIGIN + path).pathname);
    if (opts.extraCookie) cookie = cookie ? `${cookie}; ${opts.extraCookie}` : opts.extraCookie;
    const res = await send(path, {
      method: opts.method,
      body: opts.body,
      headers,
      cookie: cookie ?? undefined,
      origin: opts.origin === undefined ? TEST_ORIGIN : opts.origin,
      env: opts.env,
    });
    if (!opts.keepJar) this.jar.update(res);
    return res;
  }

  get = (path: string, o: RequestOptions = {}) => this.request(path, { ...o, method: "GET" });
  post = (path: string, body?: unknown, o: RequestOptions = {}) => this.request(path, { ...o, method: "POST", body });
  put = (path: string, body?: unknown, o: RequestOptions = {}) => this.request(path, { ...o, method: "PUT", body });
  delete = (path: string, o: RequestOptions = {}) => this.request(path, { ...o, method: "DELETE" });

  /** Enroll through the Access entrance with the dev header, as the signed-in tab does. */
  async enroll(opts: { env?: EnvOverride; userAgent?: string; headers?: Record<string, string> } = {}): Promise<Response> {
    const res = await send("/api/auth/device", {
      method: "POST",
      as: this.email,
      client: true,
      origin: TEST_ORIGIN,
      headers: { "cf-connecting-ip": this.ip, "User-Agent": opts.userAgent ?? "Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 Version/17.0 Mobile/15E148 Safari/604.1", ...(opts.headers ?? {}) },
      env: opts.env,
    });
    if (res.status === 201) {
      this.jar.update(res);
      const body = (await res.clone().json()) as { id?: string };
      if (body.id) this.id = body.id;
    }
    return res;
  }

  exchange(o: RequestOptions = {}): Promise<Response> {
    return this.post("/api/device/session/exchange", undefined, o);
  }
  logout(o: RequestOptions = {}): Promise<Response> {
    return this.post("/api/device/session/logout", undefined, o);
  }
  /** Authenticated read at the device entrance: GET /api/device/auth/me. */
  me(o: RequestOptions = {}): Promise<Response> {
    return this.get("/api/device/auth/me", o);
  }

  session(): string | undefined {
    return this.jar.get(SESSION_COOKIE);
  }
  deviceToken(): string | undefined {
    return this.jar.get(DEVICE_COOKIE);
  }
  /** `Cookie` header of both cookies as a browser would send to the session routes. */
  bothCookies(): string {
    return `${SESSION_COOKIE}=${this.session()}; ${DEVICE_COOKIE}=${this.deviceToken()}`;
  }
}

/** Enroll a new device for an existing user (`seedUser` first) and return its client. Throws unless 201. */
export async function enrolledDevice(email: string, opts: { env?: EnvOverride; userAgent?: string } = {}): Promise<DeviceClient> {
  const client = new DeviceClient(email);
  const res = await client.enroll(opts);
  if (res.status !== 201) throw new Error(`enrollment answered ${res.status}`);
  return client;
}

// --- D1 rows (to age a device) ---

export type DeviceRow = typeof deviceSessions.$inferSelect;

export async function deviceRow(id: string): Promise<DeviceRow> {
  const [row] = await testDb().select().from(deviceSessions).where(eq(deviceSessions.id, id));
  if (!row) throw new Error("no such device row");
  return row;
}

export async function deviceRowsOf(userId: string): Promise<DeviceRow[]> {
  return testDb().select().from(deviceSessions).where(eq(deviceSessions.userId, userId));
}

/** Rewrite columns of one row, to age it (`sessionExpiresAt`, `lastSeenAt`, `maxExpiresAt`) or the like. */
export async function updateDeviceRow(id: string, patch: Partial<Omit<DeviceRow, "id">>): Promise<void> {
  await testDb().update(deviceSessions).set(patch).where(eq(deviceSessions.id, id));
}

/** An ISO time `ms` from now (negative: in the past). */
export function isoFromNow(ms: number): string {
  return new Date(Date.now() + ms).toISOString();
}

// --- Race hook ---

/**
 * A db whose first `select` runs `step` after the select has resolved and before its result is
 * returned to the service. It puts a second request between a service's read and its write.
 * `step` should use `testDb()` (unhooked). Only the first `select` is hooked.
 */
export function dbAfterFirstSelect(real: ReturnType<typeof testDb>, step: () => Promise<void>): ReturnType<typeof testDb> {
  const hook = (q: unknown): unknown =>
    new Proxy(q as object, {
      get(t, p) {
        if (p === "then") {
          return (res: (v: unknown) => void, rej: (e: unknown) => void) =>
            Promise.resolve(t)
              .then(async (v) => {
                await step();
                return v;
              })
              .then(res, rej);
        }
        const v = (t as Record<string | symbol, unknown>)[p];
        return typeof v === "function" ? (...a: unknown[]) => hook((v as (...x: unknown[]) => unknown).apply(t, a)) : v;
      },
    });
  let hooked = false;
  return new Proxy(real, {
    get(t, p) {
      const v = (t as unknown as Record<string | symbol, unknown>)[p];
      if (p === "select" && !hooked) {
        hooked = true;
        return (...a: unknown[]) => hook((v as (...x: unknown[]) => unknown).apply(t, a));
      }
      return typeof v === "function" ? (v as (...x: unknown[]) => unknown).bind(t) : v;
    },
  }) as ReturnType<typeof testDb>;
}
