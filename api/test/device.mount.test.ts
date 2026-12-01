// The two entrances of the Worker (specs/DEVICE_SESSION_TDD.md 7.1, 7.2, 7.3, 12; FDD 10 criteria 14, 15, 22).
// Every request goes through the real default export with the switch on unless a test passes
// `DEVICE_SESSIONS: ""`.
import { createExecutionContext, waitOnExecutionContext } from "cloudflare:test";
import { OpenAPIHono } from "@hono/zod-openapi";
import { SignJWT, exportJWK, generateKeyPair } from "jose";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { eq } from "drizzle-orm";
import { trips } from "../src/db/schema";
import type { Env } from "../src/db";
import { STEP_UP_ROUTES } from "../src/lib/mount";
import authRoutes from "../src/routes/auth";
import { seedTrip, seedUser, testDb, type SeededUser } from "./helpers";
import { TEST_ORIGIN } from "./helpers/http";
import {
  CLIENT_HEADER,
  DEVICE_COOKIE,
  SESSION_COOKIE,
  deviceEnv,
  deviceRowsOf,
  enrolledDevice,
  freshToken,
  isCleared,
  send,
  sendToWorker,
  setCookieLines,
  setCookies,
  type DeviceClient,
} from "./helpers/device";

const OFF = { DEVICE_SESSIONS: "" };
const MARK = "x-trips-device";
const uniq = () => crypto.randomUUID().slice(0, 8);
const ip = () => Array.from(crypto.getRandomValues(new Uint8Array(4))).join(".");

let alice: SeededUser;
let admin: SeededUser;

beforeEach(async () => {
  alice = await seedUser(`alice-${uniq()}@example.test`, "viewer", { name: "Alice Test" });
  admin = await seedUser(`admin-${uniq()}@example.test`, "admin", { name: "Admin Test" });
});

afterEach(() => {
  vi.restoreAllMocks();
});

/** A request whose `url` property is the exact string given: workerd's Request normalizes `..` (TDD 7.1, As built). */
function rawRequest(rawUrl: string, init: RequestInit = {}): Request {
  const req = new Request(TEST_ORIGIN + "/api/openapi.json", init);
  Object.defineProperty(req, "url", { value: rawUrl });
  return req;
}

/** A wrapper 404: marked, no-store. */
function expectWrapper404(res: Response, marker: "not-allowed" | "off") {
  expect(res.status).toBe(404);
  expect(res.headers.get(MARK)).toBe(marker);
  expect(res.headers.get("cache-control")).toBe("no-store");
}

/** The step-up guard's own 404: `{ error: "Not found" }`, no-store, and no wrapper marker. */
async function isGuard404(res: Response): Promise<boolean> {
  if (res.status !== 404 || res.headers.get("cache-control") !== "no-store" || res.headers.has(MARK)) return false;
  return JSON.stringify(await res.clone().json()) === JSON.stringify({ error: "Not found" });
}

/** A device-entrance request with the client header and an Origin but no cookie. */
const deviceNoCookie = (path: string, method = "GET", body?: unknown) =>
  send(path, { method, body, client: true, origin: TEST_ORIGIN, headers: { "cf-connecting-ip": ip() } });

// --- Cloudflare Access JWT (the stub of test/acceptance.test.ts) ---------------------------------
const FAKE_TEAM_DOMAIN = "fake-team.access.example.test";
const FAKE_AUDIENCE = "fake-access-audience-tag-0000";
const FAKE_CERTS_URL = `https://${FAKE_TEAM_DOMAIN}/cdn-cgi/access/certs`;
const accessKeys = await generateKeyPair("RS256");
const ACCESS_JWK = { ...(await exportJWK(accessKeys.publicKey)), kid: "fake-access-kid-1", alg: "RS256", use: "sig" };

function stubAccessCerts(): void {
  const real = globalThis.fetch;
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    if (url === FAKE_CERTS_URL) return Response.json({ keys: [ACCESS_JWK] });
    return real(input, init);
  });
}

function userJwt(email: string): Promise<string> {
  const now = Math.floor(Date.now() / 1000);
  return new SignJWT({ sub: `sub-${uniq()}`, email })
    .setProtectedHeader({ alg: "RS256", kid: ACCESS_JWK.kid })
    .setIssuer(`https://${FAKE_TEAM_DOMAIN}`)
    .setAudience(FAKE_AUDIENCE)
    .setIssuedAt(now - 10)
    .setExpirationTime(now + 300)
    .sign(accessKeys.privateKey);
}

const accessOnlyEnv = { CF_ACCESS_TEAM_DOMAIN: FAKE_TEAM_DOMAIN, CF_ACCESS_AUDIENCE: FAKE_AUDIENCE, DEV_MODE: "" };

// --- The web client's paths (gap 6) --------------------------------------------------------------
// Mirrors every path `web/src/lib/api.ts` calls, as written there (`{x}` for an interpolated segment).
// `device`: reachable on the device entrance. `stepup`: on the allow-list, 404 with a session.
// `access`: not on the allow-list; the device entrance answers the `not-allowed` 404.
// `web/test/api.test.ts` keeps its own copy of this array: keep both in step.
export type ClientPathKind = "device" | "stepup" | "access";
export const WEB_CLIENT_PATHS: ReadonlyArray<{ method: string; path: string; kind: ClientPathKind }> = [
  { method: "GET", path: "/trips", kind: "device" },
  { method: "GET", path: "/trips/{id}", kind: "device" },
  { method: "POST", path: "/trips", kind: "device" },
  { method: "PUT", path: "/trips/{id}", kind: "device" },
  { method: "DELETE", path: "/trips/{id}", kind: "device" },
  { method: "GET", path: "/trips/{id}/participants", kind: "device" },
  { method: "POST", path: "/trips/{id}/participants", kind: "device" },
  { method: "PUT", path: "/trips/{id}/participants/{id}", kind: "device" },
  { method: "DELETE", path: "/trips/{id}/participants/{id}", kind: "device" },
  { method: "GET", path: "/trips/{id}/itineraries", kind: "device" },
  { method: "GET", path: "/trips/{id}/itineraries/{id}", kind: "device" },
  { method: "POST", path: "/trips/{id}/itineraries", kind: "device" },
  { method: "PUT", path: "/trips/{id}/itineraries/{id}", kind: "device" },
  { method: "DELETE", path: "/trips/{id}/itineraries/{id}", kind: "device" },
  { method: "GET", path: "/trips/{id}/audit", kind: "device" },
  { method: "GET", path: "/trips/{id}/audit/{type}/{id}", kind: "device" },
  { method: "GET", path: "/trips/{id}/invites", kind: "device" },
  { method: "POST", path: "/trips/{id}/invites", kind: "stepup" },
  { method: "DELETE", path: "/trips/{id}/invites/{id}", kind: "device" },
  { method: "GET", path: "/auth/me", kind: "device" },
  { method: "PUT", path: "/auth/me", kind: "device" },
  { method: "POST", path: "/auth/me/link-token", kind: "stepup" },
  { method: "POST", path: "/auth/me/link-preview", kind: "stepup" },
  { method: "POST", path: "/auth/me/link", kind: "stepup" },
  { method: "DELETE", path: "/auth/me/emails/{id}", kind: "stepup" },
  { method: "PUT", path: "/auth/me/emails/{id}/primary", kind: "stepup" },
  { method: "GET", path: "/auth/me/grants", kind: "device" },
  { method: "DELETE", path: "/auth/me/grants/{id}", kind: "device" },
  { method: "GET", path: "/auth/users", kind: "device" },
  { method: "GET", path: "/auth/invite/{token}", kind: "access" },
  { method: "POST", path: "/auth/invite/{token}/accept", kind: "access" },
  { method: "GET", path: "/admin/users", kind: "device" },
  { method: "POST", path: "/admin/users", kind: "stepup" },
  { method: "PUT", path: "/admin/users/{id}", kind: "stepup" },
  { method: "DELETE", path: "/admin/users/{id}", kind: "stepup" },
  { method: "POST", path: "/admin/users/merge", kind: "stepup" },
  { method: "GET", path: "/admin/service-identities", kind: "device" },
  { method: "POST", path: "/admin/service-identities", kind: "stepup" },
  { method: "DELETE", path: "/admin/service-identities/{id}", kind: "stepup" },
  { method: "GET", path: "/admin/grants", kind: "device" },
  { method: "DELETE", path: "/admin/grants/{id}/{id}", kind: "device" },
  { method: "GET", path: "/admin/oauth-clients", kind: "device" },
  { method: "POST", path: "/admin/oauth-clients", kind: "stepup" },
  { method: "DELETE", path: "/admin/oauth-clients/{id}", kind: "stepup" },
  { method: "GET", path: "/admin/audit", kind: "device" },
];

/** The installed-app lists and revocations of TDD 8.4 (the web client will call them; not in api.ts yet). */
export const DEVICE_LIST_PATHS: ReadonlyArray<{ method: string; path: string }> = [
  { method: "GET", path: "/auth/me/devices" },
  { method: "DELETE", path: "/auth/me/devices/{id}" },
  { method: "GET", path: "/admin/devices" },
  { method: "DELETE", path: "/admin/devices/{id}" },
];

const fill = (p: string) => p.replace(/\{[^}]*\}/g, () => crypto.randomUUID());
const shape = (p: string) => p.replace(/\{[^}]*\}/g, "{}");

// -------------------------------------------------------------------------------------------------

describe("one credential per entrance (criterion 14)", () => {
  it("the device entrance with a valid dev header and no cookie is 401, marked", async () => {
    const res = await send("/api/device/auth/me", { as: alice.email, client: true, origin: TEST_ORIGIN });
    expect(res.status).toBe(401);
    expect(res.headers.get(MARK)).toBe("session");
    // Control: the same header on the Access entrance authenticates.
    expect((await send("/api/auth/me", { as: alice.email })).status).toBe(200);
  });

  it("a real Access JWT in Cf-Access-Jwt-Assertion is 401 on the device entrance and works on the Access entrance", async () => {
    stubAccessCerts();
    const jwt = await userJwt(alice.email);
    const ctl = await send("/api/auth/me", { headers: { "Cf-Access-Jwt-Assertion": jwt }, env: accessOnlyEnv });
    expect(ctl.status, "the stub must make the JWT valid on the Access entrance").toBe(200);
    const res = await send("/api/device/auth/me", {
      headers: { "Cf-Access-Jwt-Assertion": jwt, "cf-connecting-ip": ip() },
      client: true,
      origin: TEST_ORIGIN,
      env: accessOnlyEnv,
    });
    expect(res.status).toBe(401);
    expect(res.headers.get(MARK)).toBe("session");
  });

  it("a real Access JWT in the CF_Authorization cookie is 401 on the device entrance and works on the Access entrance", async () => {
    stubAccessCerts();
    const jwt = await userJwt(alice.email);
    const ctl = await send("/api/auth/me", { cookie: `CF_Authorization=${jwt}`, env: accessOnlyEnv });
    expect(ctl.status, "the stub must make the JWT valid on the Access entrance").toBe(200);
    const res = await send("/api/device/trips", {
      cookie: `CF_Authorization=${jwt}`,
      headers: { "cf-connecting-ip": ip() },
      client: true,
      origin: TEST_ORIGIN,
      env: accessOnlyEnv,
    });
    expect(res.status).toBe(401);
    expect(res.headers.get(MARK)).toBe("session");
  });

  it("the Access entrance with a valid session cookie and no dev header is 401", async () => {
    const dev = await enrolledDevice(alice.email);
    expect((await dev.me()).status).toBe(200); // control: the cookie is valid on the device entrance
    for (const path of ["/api/auth/me", "/api/trips"]) {
      const res = await send(path, { cookie: dev.bothCookies(), client: true, origin: TEST_ORIGIN });
      expect(res.status, path).toBe(401);
      const dev2 = await send(path, { cookie: dev.bothCookies(), env: { DEV_MODE: "" } });
      expect(dev2.status, path).toBe(401);
    }
  });
});

describe("a client-sent x-trips-mount changes nothing", () => {
  it("on /api/trips the Access entrance still needs its own credential", async () => {
    const dev = await enrolledDevice(alice.email);
    const res = await send("/api/trips", { cookie: dev.bothCookies(), headers: { "x-trips-mount": "device" }, client: true, origin: TEST_ORIGIN });
    expect(res.status).toBe(401);
    expect(res.headers.has(MARK)).toBe(false); // not the device gate
  });

  it("the dev header still works on the Access entrance with the header set (it is dropped, not honored)", async () => {
    const res = await send("/api/auth/me", { as: alice.email, headers: { "x-trips-mount": "device" } });
    expect(res.status).toBe(200);
  });

  it("a client x-trips-mount: access on the device entrance does not move it to the Access entrance", async () => {
    const res = await send("/api/device/auth/me", { as: alice.email, headers: { "x-trips-mount": "access" }, client: true, origin: TEST_ORIGIN });
    expect(res.status).toBe(401);
    expect(res.headers.get(MARK)).toBe("session");
  });

  it("on the MCP hostname the header changes nothing", async () => {
    const e = { MCP_HOST: "mcp.example.test", MCP_PUBLIC_URL: "https://mcp.example.test/mcp" };
    const plain = await sendToWorker(new Request("https://mcp.example.test/mcp", { method: "POST", headers: { "content-type": "application/json" }, body: "{}" }), e);
    const marked = await sendToWorker(
      new Request("https://mcp.example.test/mcp", { method: "POST", headers: { "content-type": "application/json", "x-trips-mount": "device" }, body: "{}" }),
      e,
    );
    expect(marked.status).toBe(plain.status);
    expect(marked.headers.has(MARK)).toBe(false);
    expect([401, 400]).toContain(marked.status);
  });
});

describe("the allow-list", () => {
  const notAllowed = [
    "/api/device/eval/evaluate",
    "/api/device/auth/invite/x",
    "/api/device/auth/link/x",
    "/api/device/auth/login",
    "/api/device/auth/device",
    "/api/device/mcp",
    "/api/device/docs",
    "/api/device/openapi.json",
    "/api/devicex",
    "/api/devicex/trips",
    // spike M8, encoded and look-alike forms
    "/api/device/%74rips",
    "/api/device/TRIPS",
    "/api/device/trips%2F..%2F..%2Feval",
    "/api/device/auth/me%2F..%2Flink",
    "/api/device/auth/users/",
    "/api/device/",
    "/api/device",
    "/api/device/auth",
    "/api/device/auth/me2",
    "/api/device/session",
    "/api/device/session/",
    "/api/device/session/exchange/",
    "/api/device/api/device/trips",
    "/api/device/api/trips",
  ];
  for (const path of notAllowed) {
    it(`${path} is 404 not-allowed, with a session and without`, async () => {
      expectWrapper404(await send(path), "not-allowed");
      expectWrapper404(await send(path, { as: admin.email }), "not-allowed");
      const dev = await enrolledDevice(alice.email);
      expectWrapper404(await dev.get(path), "not-allowed");
    });
  }

  it("a client-sent x-trips-mount does not help a path past the allow-list", async () => {
    expectWrapper404(await send("/api/device/openapi.json", { headers: { "x-trips-mount": "device" } }), "not-allowed");
    expectWrapper404(await send("/api/devicex", { headers: { "x-trips-mount": "device" } }), "not-allowed");
  });

  it("the allowed prefixes reach the gate (401 marked) without a session", async () => {
    for (const p of ["/api/device/trips", "/api/device/trips/x", "/api/device/admin/users", "/api/device/auth/me", "/api/device/auth/me/grants", "/api/device/auth/users"]) {
      const res = await deviceNoCookie(p);
      expect(res.status, p).toBe(401);
      expect(res.headers.get(MARK), p).toBe("session");
    }
  });
});

describe("the raw-path rule (TDD 7.1 F7, N3)", () => {
  const raw = [
    "/api/device/../openapi.json",
    "/api/device/%2e%2e/docs",
    "/api/device/%2E%2E/docs",
    "/api//device/../openapi.json",
    "/api/device\\..\\openapi.json",
    "/api/device/%5c..%5copenapi.json",
    "/api/device/%2e%2e%2fopenapi.json",
    "/api/Device/trips",
    "/api/DEVICE/../openapi.json",
  ];
  for (const p of raw) {
    it(`${p} never reaches an Access route (404 not-allowed)`, async () => {
      const res = await sendToWorker(rawRequest(`${TEST_ORIGIN}${p}`, { headers: { "X-Dev-User-Email": admin.email } }));
      expect(res.status, p).toBe(404);
      expect(res.headers.get(MARK), p).toBe("not-allowed");
    });
  }

  it("the rule runs before the switch check: still not-allowed with the switch off", async () => {
    const res = await sendToWorker(rawRequest(`${TEST_ORIGIN}/api/device/../openapi.json`), OFF);
    expect(res.status).toBe(404);
    expect(res.headers.get(MARK)).toBe("not-allowed");
  });

  it("/api/eval/../openapi.json answers 404 and never reaches the document", async () => {
    const res = await sendToWorker(rawRequest(`${TEST_ORIGIN}/api/eval/../openapi.json`));
    expect(res.status).toBe(404);
    expect(res.headers.has(MARK)).toBe(false); // the eval rule's 404 carries no marker
  });

  it("control: the same request without the dot segments is the document", async () => {
    const res = await sendToWorker(rawRequest(`${TEST_ORIGIN}/api/openapi.json`));
    expect(res.status).toBe(200);
  });

  it("query strings and fragments do not confuse the raw path", async () => {
    const res = await sendToWorker(rawRequest(`${TEST_ORIGIN}/api/device/../openapi.json?x=/api/device/trips`));
    expect(res.status).toBe(404);
    expect(res.headers.get(MARK)).toBe("not-allowed");
  });
});

describe("session routes live on the device entrance only", () => {
  it("/api/session/exchange and /api/session/logout answer 404 on the Access entrance", async () => {
    const dev = await enrolledDevice(alice.email);
    for (const p of ["/api/session/exchange", "/api/session/logout"]) {
      const res = await send(p, { method: "POST", cookie: dev.bothCookies(), client: true, origin: TEST_ORIGIN });
      expect(res.status, p).toBe(404);
      expect(res.headers.has(MARK), p).toBe(false); // the guard, not the wrapper
      expect(setCookieLines(res), p).toHaveLength(0);
    }
    // The device row was not touched by either: the cookies still work on the device entrance.
    expect((await dev.me()).status).toBe(200);
  });
});

describe("the switch off", () => {
  const sample = [
    ["GET", "/api/device/trips"],
    ["POST", "/api/device/trips"],
    ["GET", "/api/device/admin/users"],
    ["GET", "/api/device/auth/me"],
    ["GET", "/api/device/auth/users"],
    ["POST", "/api/device/session/exchange"],
    ["POST", "/api/device/session/logout"],
    ["GET", "/api/device/session"],
    ["GET", "/api/device/auth/me/devices"],
  ] as const;
  for (const [method, path] of sample) {
    it(`${method} ${path} is 404 off, no-store`, async () => {
      const dev = await enrolledDevice(alice.email);
      const res = await dev.request(path, { method, env: OFF, body: method === "POST" ? {} : undefined });
      expectWrapper404(res, "off");
      const inSession = path.startsWith("/api/device/session");
      const lines = setCookies(res);
      if (inSession) {
        expect(lines).toHaveLength(2);
        expect(lines.map((c) => c.name).sort()).toEqual([DEVICE_COOKIE, SESSION_COOKIE].sort());
        for (const c of lines) expect(isCleared(c)).toBe(true);
      } else {
        expect(lines).toHaveLength(0);
      }
    });
  }

  it("a path off the allow-list is `off` too while the switch is off, and the Access entrance is unaffected", async () => {
    expectWrapper404(await send("/api/device/openapi.json", { env: OFF }), "off");
    expect((await send("/api/auth/me", { as: alice.email, env: OFF })).status).toBe(200);
  });

  it("only the exact value on counts as on", async () => {
    for (const v of ["", "ON", "true", "1", " on"]) {
      expectWrapper404(await send("/api/device/trips", { env: { DEVICE_SESSIONS: v } }), "off");
    }
  });
});

describe("a route's own 404 is not the wrapper's", () => {
  it("an unknown trip through the device entrance has no X-Trips-Device header", async () => {
    const dev = await enrolledDevice(alice.email);
    const res = await dev.get(`/api/device/trips/${crypto.randomUUID()}`);
    expect(res.status).toBe(404);
    expect(res.headers.has(MARK)).toBe(false);
  });
});

describe("GET /api/*", () => {
  it("still answers 302 to /", async () => {
    const res = await send("/api/*");
    expect(res.status).toBe(302);
    expect(res.headers.get("location")).toBe("/");
    const enc = await send("/api/%2A");
    expect(enc.status).toBe(302);
  });
});

describe("step-up routes (criterion 22, TDD 7.2)", () => {
  let adminDevice: DeviceClient;
  beforeEach(async () => {
    adminDevice = await enrolledDevice(admin.email);
  });

  it("the list names every route of the TDD table", () => {
    expect(STEP_UP_ROUTES).toHaveLength(14);
  });

  for (const r of STEP_UP_ROUTES) {
    const label = `${r.method} ${r.path}`;

    it(`${label}: 404 on the device entrance with a valid session`, async () => {
      const p = fill(r.path);
      const res = await adminDevice.request(`/api/device${p}`, { method: r.method, body: r.method === "DELETE" ? undefined : {} });
      expect(await isGuard404(res), `${res.status}`).toBe(true);
    });

    it(`${label}: the gate's marked 401 without a session`, async () => {
      const res = await deviceNoCookie(`/api/device${fill(r.path)}`, r.method, r.method === "DELETE" ? undefined : {});
      expect(res.status).toBe(401);
      expect(res.headers.get(MARK)).toBe("session");
    });

    it(`${label}: reachable on the Access entrance (not the guard's 404)`, async () => {
      const p = fill(r.path.replace("/trips/{tripId}", `/trips/${(await seedTrip(admin.id)).trip.id}`));
      const res = await send(`/api${p}`, { method: r.method, body: r.method === "DELETE" ? undefined : {}, as: admin.email });
      expect(await isGuard404(res), `${res.status}`).toBe(false);
      expect(res.status).not.toBe(401);
    });
  }

  it("the same routes are 404 at the device entrance for an owner of the trip too (invites)", async () => {
    const { trip } = await seedTrip(alice.id);
    const owner = await enrolledDevice(alice.email);
    const res = await owner.post(`/api/device/trips/${trip.id}/invites`, { email: `x-${uniq()}@example.test`, role: "Viewer" });
    expect(await isGuard404(res)).toBe(true);
    // control: reading the invites stays reachable
    expect((await owner.get(`/api/device/trips/${trip.id}/invites`)).status).toBe(200);
  });

  describe("encoded forms (N1): Hono routes on the decoded path, the guard is on the route", () => {
    it("/api/device/auth/me/link%2Dtoken", async () => {
      expect(await isGuard404(await adminDevice.post("/api/device/auth/me/link%2Dtoken", {}))).toBe(true);
    });
    it("/api/device/auth/me/link%2Dpreview", async () => {
      expect(await isGuard404(await adminDevice.post("/api/device/auth/me/link%2Dpreview", { token: "x" }))).toBe(true);
    });
    it("/api/device/admin/%75sers", async () => {
      expect(await isGuard404(await adminDevice.post("/api/device/admin/%75sers", {}))).toBe(true);
    });
    it("/api/device/admin/users/%6Derge", async () => {
      expect(await isGuard404(await adminDevice.post("/api/device/admin/users/%6Derge", {}))).toBe(true);
    });
    it("/api/device/admin/users/<id> by PUT and DELETE with an encoded segment", async () => {
      const id = crypto.randomUUID();
      expect(await isGuard404(await adminDevice.put(`/api/device/admin/%75sers/${id}`, {}))).toBe(true);
      expect(await isGuard404(await adminDevice.delete(`/api/device/admin/users/%${id.charCodeAt(0).toString(16)}${id.slice(1)}`))).toBe(true);
    });
    it("/api/device/admin/service-%69dentities and /admin/%6Fauth-clients", async () => {
      expect(await isGuard404(await adminDevice.post("/api/device/admin/service-%69dentities", {}))).toBe(true);
      expect(await isGuard404(await adminDevice.post("/api/device/admin/%6Fauth-clients", {}))).toBe(true);
    });
    it("/api/device/auth/me/%65mails/<id>[/primary]", async () => {
      const id = crypto.randomUUID();
      expect(await isGuard404(await adminDevice.delete(`/api/device/auth/me/%65mails/${id}`))).toBe(true);
      expect(await isGuard404(await adminDevice.put(`/api/device/auth/me/emails/${id}/%70rimary`, {}))).toBe(true);
    });
    it("/api/device/trips/<id>/invite%73", async () => {
      const { trip } = await seedTrip(admin.id);
      expect(await isGuard404(await adminDevice.post(`/api/device/trips/${trip.id}/invite%73`, { email: `x-${uniq()}@example.test`, role: "Viewer" }))).toBe(true);
      expect(await isGuard404(await adminDevice.post(`/api/device/%74rips/${trip.id}/invites`, {}))).toBe(false); // not on the allow-list: the wrapper answers
    });
  });

  it("reads and the exempt writes under the same prefixes stay reachable", async () => {
    const { trip } = await seedTrip(admin.id);
    for (const p of ["/api/device/admin/users", "/api/device/admin/grants", "/api/device/admin/service-identities", "/api/device/admin/oauth-clients", "/api/device/auth/me", "/api/device/auth/me/grants", "/api/device/auth/users", `/api/device/trips/${trip.id}`]) {
      const res = await adminDevice.get(p);
      expect(res.status, p).toBe(200);
    }
    expect((await adminDevice.put("/api/device/auth/me", { name: "Admin Renamed" })).status).toBe(200);
  });
});

describe("the participant userId rule (N2)", () => {
  async function ownerSetup() {
    const { trip } = await seedTrip(alice.id);
    const bob = await seedUser(`bob-${uniq()}@example.test`);
    const dev = await enrolledDevice(alice.email);
    return { trip, bob, dev };
  }

  it("POST with a userId is 404 on the device entrance and creates nothing", async () => {
    const { trip, bob, dev } = await ownerSetup();
    const res = await dev.post(`/api/device/trips/${trip.id}/participants`, { name: "Bob", userId: bob.id, role: "Viewer" });
    expect(await isGuard404(res) || (res.status === 404 && !res.headers.has(MARK))).toBe(true);
    const list = (await (await dev.get(`/api/device/trips/${trip.id}/participants`)).json()) as { userId: string | null }[];
    expect(list.some((p) => p.userId === bob.id)).toBe(false);
    // control: the Access entrance links the account
    const ok = await send(`/api/trips/${trip.id}/participants`, { method: "POST", as: alice.email, body: { name: "Bob", userId: bob.id, role: "Viewer" } });
    expect(ok.status).toBe(201);
  });

  it("POST without the key is reachable for an Owner", async () => {
    const { trip, dev } = await ownerSetup();
    const res = await dev.post(`/api/device/trips/${trip.id}/participants`, { name: "Traveler", role: "Viewer", email: `t-${uniq()}@example.test` });
    expect(res.status).toBe(201);
  });

  it("PUT with userId: null is 404; with a userId is 404; without the key is 200", async () => {
    const { trip, bob, dev } = await ownerSetup();
    const created = await dev.post(`/api/device/trips/${trip.id}/participants`, { name: "Traveler", role: "Viewer" });
    expect(created.status).toBe(201);
    const pid = ((await created.json()) as { id: string }).id;
    const url = `/api/device/trips/${trip.id}/participants/${pid}`;
    expect((await dev.put(url, { userId: null })).status).toBe(404);
    expect((await dev.put(url, { userId: bob.id })).status).toBe(404);
    expect((await dev.put(url, { name: "Renamed" })).status).toBe(200);
    // control: Access entrance accepts the key
    const viaAccess = await send(`/api/trips/${trip.id}/participants/${pid}`, { method: "PUT", as: alice.email, body: { userId: null } });
    expect(viaAccess.status).toBe(200);
  });
});

describe("the web client's paths against the allow-list (gap 6)", () => {
  it("every step-up path of the client is in STEP_UP_ROUTES and the reverse", () => {
    const client = WEB_CLIENT_PATHS.filter((p) => p.kind === "stepup").map((p) => `${p.method} ${shape(p.path)}`).sort();
    const server = STEP_UP_ROUTES.map((r) => `${r.method} ${shape(r.path)}`).sort();
    expect(client).toEqual(server);
  });

  for (const e of WEB_CLIENT_PATHS) {
    const label = `${e.kind}: ${e.method} ${e.path}`;
    if (e.kind === "access") {
      it(`${label} is not on the device entrance`, async () => {
        expectWrapper404(await deviceNoCookie(`/api/device${fill(e.path)}`, e.method), "not-allowed");
      });
    } else {
      it(`${label} reaches the device gate`, async () => {
        const res = await deviceNoCookie(`/api/device${fill(e.path)}`, e.method, e.method === "GET" || e.method === "DELETE" ? undefined : {});
        expect(res.status).toBe(401);
        expect(res.headers.get(MARK)).toBe("session");
      });
    }
  }

  for (const e of DEVICE_LIST_PATHS) {
    it(`device list: ${e.method} ${e.path} reaches the device gate`, async () => {
      const res = await deviceNoCookie(`/api/device${fill(e.path)}`, e.method);
      expect(res.status).toBe(401);
      expect(res.headers.get(MARK)).toBe("session");
    });
  }
});

describe("the rewrite keeps method and body", () => {
  it("a POST through the device entrance creates the trip with its body", async () => {
    const dev = await enrolledDevice(admin.email);
    const name = `Via device ${uniq()}`;
    const res = await dev.post("/api/device/trips", { name, destination: "Testville" });
    expect(res.status).toBe(201);
    const body = (await res.json()) as { id: string; name: string; destination: string };
    expect(body.name).toBe(name);
    expect(body.destination).toBe("Testville");
    const [row] = await testDb().select().from(trips).where(eq(trips.id, body.id));
    expect(row.name).toBe(name);
  });

  it("PUT and DELETE keep their methods", async () => {
    const { trip } = await seedTrip(alice.id);
    const dev = await enrolledDevice(alice.email);
    const put = await dev.put(`/api/device/trips/${trip.id}`, { name: "Renamed Trip" });
    expect(put.status).toBe(200);
    expect(((await put.json()) as { name: string }).name).toBe("Renamed Trip");
    expect((await dev.delete(`/api/device/trips/${trip.id}`)).status).toBe(204);
  });

  it("a query string survives the rewrite", async () => {
    const { trip } = await seedTrip(alice.id);
    const dev = await enrolledDevice(alice.email);
    const res = await dev.get(`/api/device/trips/${trip.id}/audit?limit=1`);
    expect(res.status).toBe(200);
  });
});

describe("env sanity", () => {
  it("deviceEnv turns the switch on and overrides win", () => {
    expect(deviceEnv().DEVICE_SESSIONS).toBe("on");
    expect(deviceEnv(OFF).DEVICE_SESSIONS).toBe("");
    expect(freshToken().length).toBeGreaterThan(20);
    expect(CLIENT_HEADER).toBe("X-Trips-Client");
  });
});

// ---------------------------------------------------------------------------------------------
// Second locks (Phase 1 security review): the route modules answer 404 on the device mount even
// when the Worker's allow-list is bypassed. The app is not exported, so the real auth route module
// is mounted in a bare app, with no wrapper to strip or set `x-trips-mount`.
// ---------------------------------------------------------------------------------------------

describe("second locks behind the allow-list", () => {
  const bare = new OpenAPIHono<Env>();
  bare.route("/auth", authRoutes);

  async function viaApp(path: string, method: string, mount: "device" | null, extra: Record<string, string> = {}) {
    const headers = new Headers({ "X-Dev-User-Email": alice.email, [CLIENT_HEADER]: "pwa", Origin: TEST_ORIGIN, ...extra });
    if (mount) headers.set("x-trips-mount", mount);
    const body = method === "POST" ? "{}" : undefined;
    if (body) headers.set("content-type", "application/json");
    const ctx = createExecutionContext();
    const res = await bare.fetch(new Request(TEST_ORIGIN + path, { method, headers, body }), deviceEnv(), ctx);
    await waitOnExecutionContext(ctx);
    return res;
  }

  const cases: Array<{ name: string; method: string; path: string }> = [
    { name: "POST /auth/device", method: "POST", path: "/auth/device" },
    { name: "GET /auth/login", method: "GET", path: "/auth/login" },
    { name: "POST /auth/invite/{token}/accept (jwtOnlyMiddleware)", method: "POST", path: `/auth/invite/${freshToken()}/accept` },
    { name: "GET /auth/link/{token} (jwtOnlyMiddleware)", method: "GET", path: `/auth/link/${freshToken()}` },
    { name: "POST /auth/link/{token}/confirm (jwtOnlyMiddleware)", method: "POST", path: `/auth/link/${freshToken()}/confirm` },
    { name: "POST /auth/link-preview (jwtOnlyMiddleware)", method: "POST", path: "/auth/link-preview" },
    { name: "POST /auth/link (jwtOnlyMiddleware)", method: "POST", path: "/auth/link" },
  ];

  for (const c of cases) {
    it(`${c.name}: 404 { error } on the device mount, and the same request is not a 404 on the Access mount`, async () => {
      const dev = await viaApp(c.path, c.method, "device");
      expect(dev.status).toBe(404);
      expect(await dev.json()).toEqual({ error: "Not found" });
      expect(await deviceRowsOf(alice.id)).toHaveLength(0);
      // Control: the seam reaches the real route, which answers something else.
      const access = await viaApp(c.path, c.method, null);
      const accessBody = await access.text();
      expect(access.status === 404 && accessBody === JSON.stringify({ error: "Not found" })).toBe(false);
    });
  }
});
