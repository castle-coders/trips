// Device sessions: security (specs/DEVICE_SESSION_TDD.md 6.4, 7.3, 7.4, 8.1, 8.2, 11, 12; FDD 10 criteria 4, 16, 17).
// Everything goes through the real Worker with the switch on. Tokens are random per run and are
// never printed: a failing assertion names the place a secret was found, not the secret.
import { DrizzleQueryError, eq } from "drizzle-orm";
import { SignJWT, exportJWK, generateKeyPair } from "jose";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { deviceSessions, participants, serviceIdentities, trips } from "../src/db/schema";
import {
  authenticateSession,
  deviceSessionConfig,
  endByCredentials,
  enrollDevice,
  exchangeDeviceToken,
  listDevices,
  revokeDevice,
} from "../src/services/deviceSessions";
import { addParticipant, seedTrip, seedUser, testDb, type SeededUser } from "./helpers";
import { auditRows } from "./helpers/audit";
import { TEST_ORIGIN } from "./helpers/http";
import {
  DEVICE_COOKIE,
  DeviceClient,
  SESSION_COOKIE,
  countingLimiter,
  deviceRow,
  deviceRowsOf,
  enrolledDevice,
  freshToken,
  isCleared,
  isoFromNow,
  refusingLimiter,
  send,
  setCookieLines,
  setCookies,
  updateDeviceRow,
  dbAfterFirstSelect,
} from "./helpers/device";

const DAY = 24 * 60 * 60_000;
const HOUR = 60 * 60_000;

let alice: SeededUser;
let admin: SeededUser;

beforeEach(async () => {
  alice = await seedUser(`alice-${crypto.randomUUID().slice(0, 8)}@example.test`, "viewer", { name: "Alice Test" });
  admin = await seedUser(`admin-${crypto.randomUUID().slice(0, 8)}@example.test`, "admin", { name: "Admin Test" });
});

afterEach(() => vi.restoreAllMocks());

async function sha256Hex(value: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

const deviceAudit = async () => (await auditRows()).filter((r) => r.entityType === "device_session");

function expectBothCleared(res: Response) {
  const cookies = setCookies(res);
  expect(cookies.map((c) => c.name).sort()).toEqual([DEVICE_COOKIE, SESSION_COOKIE].sort());
  for (const c of cookies) expect(isCleared(c)).toBe(true);
}

// ---------------------------------------------------------------------------------------------
// Criterion 16: secrets never leave the cookie
// ---------------------------------------------------------------------------------------------

describe("secrets never leave the cookie (criterion 16)", () => {
  it("no response body, header other than Set-Cookie, audit column or device row holds a token or its hash", async () => {
    const seen: Array<{ where: string; text: string }> = [];
    const tokens = new Set<string>();
    const note = async (where: string, res: Response) => {
      const lines: string[] = [];
      res.headers.forEach((v, k) => {
        if (k.toLowerCase() !== "set-cookie") lines.push(`${k}: ${v}`);
      });
      seen.push({ where: `${where} headers`, text: lines.join("\n") });
      seen.push({ where: `${where} body`, text: await res.clone().text() });
    };
    const harvest = (d: DeviceClient) => {
      for (const t of [d.session(), d.deviceToken()]) if (t) tokens.add(t);
    };

    // Enrollment, an ordinary read, an exchange.
    const d = new DeviceClient(alice.email);
    await note("enroll", await d.enroll());
    harvest(d);
    const oldDevice = d.deviceToken()!;
    await note("me", await d.me());
    await note("exchange", await d.exchange());
    harvest(d);
    // The new session is used once, which retires the previous token.
    await note("me after exchange", await d.me());

    // Reuse detection: the retired previous token.
    const reuse = await d.exchange({ cookie: `${DEVICE_COOKIE}=${oldDevice}`, keepJar: true });
    expect(reuse.status).toBe(401);
    await note("reuse", reuse);

    // Revocation from the list, by the user and by an admin; logout.
    const second = await enrolledDevice(alice.email);
    harvest(second);
    await note("list", await second.get("/api/device/auth/me/devices"));
    await note("self revoke", await send(`/api/auth/me/devices/${second.id}`, { method: "DELETE", as: alice.email }));
    const third = await enrolledDevice(alice.email);
    harvest(third);
    await note("admin list", await send("/api/admin/devices", { as: admin.email }));
    await note("admin revoke", await send(`/api/admin/devices/${third.id}`, { method: "DELETE", as: admin.email }));
    const fourth = await enrolledDevice(alice.email);
    harvest(fourth);
    await note("logout", await fourth.logout({ cookie: fourth.bothCookies() }));

    expect(tokens.size).toBeGreaterThanOrEqual(8);
    tokens.add(oldDevice);
    const secrets: Array<{ label: string; value: string }> = [];
    for (const t of tokens) {
      secrets.push({ label: "token", value: t });
      secrets.push({ label: "token hash", value: await sha256Hex(t) });
    }

    for (const s of seen) {
      for (const secret of secrets) expect(s.text.includes(secret.value), `${secret.label} in ${s.where}`).toBe(false);
    }

    const events = await auditRows();
    expect(events.some((e) => e.entityType === "device_session")).toBe(true);
    for (const row of events) {
      const flat = JSON.stringify(row);
      for (const secret of secrets) {
        expect(flat.includes(secret.value), `${secret.label} in audit_events seq ${row.seq}`).toBe(false);
      }
    }

    // The device table keeps hashes only: no literal token anywhere in it.
    const dbRows = JSON.stringify(await testDb().select().from(deviceSessions));
    for (const t of tokens) expect(dbRows.includes(t), "literal token in device_sessions").toBe(false);
    expect(dbRows.includes(await sha256Hex(oldDevice))).toBe(true);
  });
});

// ---------------------------------------------------------------------------------------------
// Criterion 17: the client header and the Origin check
// ---------------------------------------------------------------------------------------------

describe("client header and Origin (criterion 17)", () => {
  type Surface = {
    name: string;
    write: boolean;
    /** Send one request; `client` false leaves out the header, `origin` undefined means none. */
    call(d: DeviceClient, o: { client: boolean; origin: string | null }): Promise<Response>;
    /** True while the device and its credentials are untouched. */
    untouched(d: DeviceClient, before: { tokenHash: string }): Promise<boolean>;
  };
  const surfaces: Surface[] = [
    {
      name: "device entrance GET /api/device/trips",
      write: false,
      call: (d, o) => d.get("/api/device/trips", { noClient: !o.client, origin: o.origin, keepJar: true }),
      untouched: async () => true,
    },
    {
      name: "device entrance POST /api/device/trips",
      write: true,
      call: (d, o) =>
        d.post("/api/device/trips", { name: "Fake Trip", destination: "Testville" }, { noClient: !o.client, origin: o.origin, keepJar: true }),
      untouched: async () => (await testDb().select().from(trips)).length === 0,
    },
    {
      name: "session route exchange",
      write: true,
      call: (d, o) => d.exchange({ cookie: d.bothCookies(), noClient: !o.client, origin: o.origin, keepJar: true }),
      untouched: async (d, before) => (await deviceRow(d.id)).tokenHash === before.tokenHash,
    },
    {
      name: "session route logout",
      write: true,
      call: (d, o) => d.logout({ cookie: d.bothCookies(), noClient: !o.client, origin: o.origin, keepJar: true }),
      untouched: async (d) => (await deviceRow(d.id)).revokedAt === null,
    },
  ];

  for (const s of surfaces) {
    describe(s.name, () => {
      let d: DeviceClient;
      let before: { tokenHash: string };
      beforeEach(async () => {
        // An editor, so the POST /trips control is a success and a 403 can only be the Origin rule.
        const editor = await seedUser(`editor-${crypto.randomUUID().slice(0, 8)}@example.test`, "editor", { name: "Editor Test" });
        d = await enrolledDevice(editor.email);
        before = { tokenHash: (await deviceRow(d.id)).tokenHash };
      });

      it("with the header and the right Origin it is not refused as 403 (control)", async () => {
        const res = await s.call(d, { client: true, origin: TEST_ORIGIN });
        expect(res.status).not.toBe(403);
      });
      it("without X-Trips-Client: 403, nothing done", async () => {
        const res = await s.call(d, { client: false, origin: TEST_ORIGIN });
        expect(res.status).toBe(403);
        expect(setCookieLines(res)).toEqual([]);
        expect(await s.untouched(d, before)).toBe(true);
      });
      if (s.write) {
        it("without an Origin: 403, nothing done", async () => {
          const res = await s.call(d, { client: true, origin: null });
          expect(res.status).toBe(403);
          expect(setCookieLines(res)).toEqual([]);
          expect(await s.untouched(d, before)).toBe(true);
        });
        it("with Origin null: 403, nothing done", async () => {
          const res = await s.call(d, { client: true, origin: "null" });
          expect(res.status).toBe(403);
          expect(await s.untouched(d, before)).toBe(true);
        });
        it("with a foreign Origin: 403, nothing done", async () => {
          const res = await s.call(d, { client: true, origin: "https://evil.example.test" });
          expect(res.status).toBe(403);
          expect(setCookieLines(res)).toEqual([]);
          expect(await s.untouched(d, before)).toBe(true);
        });
      }
    });
  }

  it("Origin null is refused even when WEB_APP_ORIGIN is misconfigured as the string null", async () => {
    const d = await enrolledDevice(alice.email);
    const before = (await deviceRow(d.id)).tokenHash;
    const res = await d.exchange({ cookie: d.bothCookies(), origin: "null", env: { WEB_APP_ORIGIN: "null" }, keepJar: true });
    expect(res.status).toBe(403);
    expect((await deviceRow(d.id)).tokenHash).toBe(before);
  });

  describe("enrollment POST /api/auth/device", () => {
    const enroll = (o: { client: boolean; origin: string | null }) =>
      send("/api/auth/device", { method: "POST", as: alice.email, client: o.client, origin: o.origin });

    it("with the header and the right Origin it enrolls (control)", async () => {
      expect((await enroll({ client: true, origin: TEST_ORIGIN })).status).toBe(201);
    });
    it("without X-Trips-Client: 403 and no row", async () => {
      const res = await enroll({ client: false, origin: TEST_ORIGIN });
      expect(res.status).toBe(403);
      expect(setCookieLines(res)).toEqual([]);
      expect(await deviceRowsOf(alice.id)).toHaveLength(0);
    });
    it("without an Origin: 403 and no row", async () => {
      expect((await enroll({ client: true, origin: null })).status).toBe(403);
      expect(await deviceRowsOf(alice.id)).toHaveLength(0);
    });
    it("with Origin null: 403 and no row", async () => {
      expect((await enroll({ client: true, origin: "null" })).status).toBe(403);
      expect(await deviceRowsOf(alice.id)).toHaveLength(0);
    });
    it("with a foreign Origin: 403 and no row", async () => {
      expect((await enroll({ client: true, origin: "https://evil.example.test" })).status).toBe(403);
      expect(await deviceRowsOf(alice.id)).toHaveLength(0);
    });
  });

  describe("CORS preflight never allows X-Trips-Client", () => {
    const paths = [
      "/api/device/trips",
      "/api/device/session/exchange",
      "/api/device/session/logout",
      "/api/auth/device",
    ];
    for (const path of paths) {
      it(`OPTIONS ${path}`, async () => {
        const res = await send(path, {
          method: "OPTIONS",
          origin: "http://localhost:5173",
          headers: {
            "Access-Control-Request-Method": "POST",
            "Access-Control-Request-Headers": "x-trips-client",
          },
        });
        const allowed = (res.headers.get("Access-Control-Allow-Headers") ?? "").toLowerCase();
        expect(allowed).not.toContain("x-trips-client");
        expect(allowed).not.toContain("*");
      });
    }
  });
});

// ---------------------------------------------------------------------------------------------
// Criterion 4 and who may enroll
// ---------------------------------------------------------------------------------------------

describe("who may enroll", () => {
  const FAKE_TEAM_DOMAIN = "fake-team.access.example.test";
  const FAKE_AUDIENCE = "fake-access-audience-tag-device-security-0000";
  const FAKE_CERTS_URL = `https://${FAKE_TEAM_DOMAIN}/cdn-cgi/access/certs`;
  const FAKE_COMMON_NAME = "fake-device-security-token-id.access";
  const keys = generateKeyPair("RS256");

  async function serviceJwt(): Promise<string> {
    const { privateKey, publicKey } = await keys;
    const jwk = { ...(await exportJWK(publicKey)), kid: "fake-device-security-kid", alg: "RS256", use: "sig" };
    const real = globalThis.fetch;
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url === FAKE_CERTS_URL) return Response.json({ keys: [jwk] });
      return real(input, init);
    });
    const now = Math.floor(Date.now() / 1000);
    return new SignJWT({ sub: "", common_name: FAKE_COMMON_NAME, type: "app" })
      .setProtectedHeader({ alg: "RS256", kid: jwk.kid })
      .setIssuer(`https://${FAKE_TEAM_DOMAIN}`)
      .setAudience(FAKE_AUDIENCE)
      .setIssuedAt(now - 10)
      .setExpirationTime(now + 300)
      .sign(privateKey);
  }
  const accessEnv = { CF_ACCESS_TEAM_DOMAIN: FAKE_TEAM_DOMAIN, CF_ACCESS_AUDIENCE: FAKE_AUDIENCE, DEV_MODE: "" };

  it("a service token authenticates elsewhere but cannot enroll: 403 and no row (criterion 4)", async () => {
    await testDb().insert(serviceIdentities).values({
      id: crypto.randomUUID(),
      cfAccessSubject: FAKE_COMMON_NAME,
      commonName: FAKE_COMMON_NAME,
      userId: alice.id,
      createdAt: new Date().toISOString(),
    });
    const jwt = await serviceJwt();

    const control = await send("/api/auth/me", { headers: { "Cf-Access-Jwt-Assertion": jwt }, env: accessEnv });
    expect(control.status).toBe(200);

    const res = await send("/api/auth/device", {
      method: "POST",
      client: true,
      origin: TEST_ORIGIN,
      headers: { "Cf-Access-Jwt-Assertion": jwt },
      env: accessEnv,
    });
    expect(res.status).toBe(403);
    expect(setCookieLines(res)).toEqual([]);
    expect(await deviceRowsOf(alice.id)).toHaveLength(0);
    expect((await auditRows()).filter((r) => r.entityType === "device_session")).toHaveLength(0);
  });

  it("a device session cannot enroll another device on the Access entrance: refused and no new row", async () => {
    const d = await enrolledDevice(alice.email);
    const res = await send("/api/auth/device", {
      method: "POST",
      client: true,
      origin: TEST_ORIGIN,
      cookie: `${SESSION_COOKIE}=${d.session()}; ${DEVICE_COOKIE}=${d.deviceToken()}`,
    });
    expect(res.status).toBe(401);
    expect(setCookieLines(res)).toEqual([]);
    expect(await deviceRowsOf(alice.id)).toHaveLength(1);
  });

  it("a device session cannot enroll through the device entrance either (not routable)", async () => {
    const d = await enrolledDevice(alice.email);
    const res = await d.post("/api/device/auth/device", undefined, { keepJar: true });
    expect(res.status).toBe(404);
    expect(await deviceRowsOf(alice.id)).toHaveLength(1);
  });
});

// ---------------------------------------------------------------------------------------------
// Duplicate cookie names (7.3)
// ---------------------------------------------------------------------------------------------

describe("duplicate cookie names", () => {
  it("a device request with the session cookie twice is refused as a missing session", async () => {
    const d = await enrolledDevice(alice.email);
    expect((await d.me()).status).toBe(200);
    const res = await d.me({ extraCookie: `${SESSION_COOKIE}=${freshToken()}`, keepJar: true });
    expect(res.status).toBe(401);
    expect(res.headers.get("X-Trips-Device")).toBe("session");
  });

  it("the same two values in the other order are refused too", async () => {
    const d = await enrolledDevice(alice.email);
    const res = await d.me({ cookie: `${SESSION_COOKIE}=${freshToken()}; ${SESSION_COOKIE}=${d.session()}`, keepJar: true });
    expect(res.status).toBe(401);
    expect(res.headers.get("X-Trips-Device")).toBe("session");
  });

  it("an exchange with the device cookie twice is 401 with both cookies cleared, and nothing rotates", async () => {
    const d = await enrolledDevice(alice.email);
    const before = (await deviceRow(d.id)).tokenHash;
    const res = await d.exchange({ cookie: `${DEVICE_COOKIE}=${d.deviceToken()}; ${DEVICE_COOKIE}=${freshToken()}`, keepJar: true });
    expect(res.status).toBe(401);
    expectBothCleared(res);
    expect((await deviceRow(d.id)).tokenHash).toBe(before);
  });
});

// ---------------------------------------------------------------------------------------------
// The failed-auth limiter (7.3, N4)
// ---------------------------------------------------------------------------------------------

describe("failed-auth limiter", () => {
  it("a refused session cookie past the limit is 429 without the exchange marker", async () => {
    const limiter = refusingLimiter();
    const d = new DeviceClient(alice.email);
    const res = await d.get("/api/device/trips", { cookie: `${SESSION_COOKIE}=${freshToken()}`, env: { DEVICE_AUTH_RATE_LIMITER: limiter } });
    expect(res.status).toBe(429);
    expect(res.headers.get("X-Trips-Device")).toBeNull();
    expect(limiter.calls).toBe(1);
  });

  it("no session cookie at all counts one refusal and answers 401 with the marker", async () => {
    const limiter = countingLimiter();
    const d = new DeviceClient(alice.email);
    const res = await d.get("/api/device/trips", { cookie: null, env: { DEVICE_AUTH_RATE_LIMITER: limiter } });
    expect(res.status).toBe(401);
    expect(res.headers.get("X-Trips-Device")).toBe("session");
    expect(limiter.calls).toBe(1);
  });

  it("a valid session never calls the limiter", async () => {
    const d = await enrolledDevice(alice.email);
    const limiter = countingLimiter();
    const res = await d.get("/api/device/trips", { env: { DEVICE_AUTH_RATE_LIMITER: limiter } });
    expect(res.status).toBe(200);
    expect(limiter.calls).toBe(0);
  });

  it("a 403 for the missing client header never calls the limiter", async () => {
    const limiter = refusingLimiter();
    const d = new DeviceClient(alice.email);
    const res = await d.get("/api/device/trips", { noClient: true, cookie: `${SESSION_COOKIE}=${freshToken()}`, env: { DEVICE_AUTH_RATE_LIMITER: limiter } });
    expect(res.status).toBe(403);
    expect(limiter.calls).toBe(0);
  });

  it("logout never calls it either", async () => {
    const limiter = refusingLimiter();
    const d = await enrolledDevice(alice.email);
    const res = await d.logout({ cookie: d.bothCookies(), env: { DEVICE_AUTH_RATE_LIMITER: limiter } });
    expect(res.status).toBe(204);
    expect(limiter.calls).toBe(0);
  });
});

// ---------------------------------------------------------------------------------------------
// Rotation and reuse (6.2)
// ---------------------------------------------------------------------------------------------

describe("rotation and reuse", () => {
  it("the previous device token works once more before it is retired, and yields a fresh pair", async () => {
    const d = await enrolledDevice(alice.email);
    const firstDevice = d.deviceToken()!;
    const firstSession = d.session()!;
    expect((await d.exchange()).status).toBe(200);
    const secondDevice = d.deviceToken()!;

    // The reply to the first exchange "never arrived": the client presents the first token again.
    const retry = await d.exchange({ cookie: `${DEVICE_COOKIE}=${firstDevice}` });
    expect(retry.status).toBe(200);
    expect(d.deviceToken()).not.toBe(firstDevice);
    expect(d.deviceToken()).not.toBe(secondDevice);
    expect(d.session()).not.toBe(firstSession);
    expect((await d.me()).status).toBe(200);
    expect((await deviceRow(d.id)).revokedAt).toBeNull();
  });

  it("the session cookie replaced by an exchange is refused", async () => {
    const d = await enrolledDevice(alice.email);
    const replaced = d.session()!;
    expect((await d.exchange()).status).toBe(200);
    const res = await d.me({ cookie: `${SESSION_COOKIE}=${replaced}`, keepJar: true });
    expect(res.status).toBe(401);
    expect(res.headers.get("X-Trips-Device")).toBe("session");
    expect((await d.me()).status).toBe(200);
  });

  it("after the new session is used, the previous token is reuse: 401, row revoked reuse_detected, one audit record", async () => {
    const d = await enrolledDevice(alice.email);
    const retired = d.deviceToken()!;
    expect((await d.exchange()).status).toBe(200);
    expect((await d.me()).status).toBe(200);

    const first = await d.exchange({ cookie: `${DEVICE_COOKIE}=${retired}` });
    expect(first.status).toBe(401);
    expectBothCleared(first);
    const row = await deviceRow(d.id);
    expect(row.revokedAt).not.toBeNull();
    expect(row.revokedReason).toBe("reuse_detected");

    // Presented again, and the current token and session of the same device are dead too.
    expect((await d.exchange({ cookie: `${DEVICE_COOKIE}=${retired}` })).status).toBe(401);
    const revokes = (await deviceAudit()).filter((r) => r.action === "revoke" && r.entityId === d.id);
    expect(revokes).toHaveLength(1);
    expect(JSON.stringify(revokes[0].metadata)).toContain("reuse_detected");
    expect(revokes[0].channel).toBe("device_session");
  });
});

// ---------------------------------------------------------------------------------------------
// Expiry through the routes
// ---------------------------------------------------------------------------------------------

describe("expiry through the routes", () => {
  it("an expired session is a marked 401 and the device is not revoked", async () => {
    const d = await enrolledDevice(alice.email);
    await updateDeviceRow(d.id, { sessionExpiresAt: isoFromNow(-1000) });
    const res = await d.me({ keepJar: true });
    expect(res.status).toBe(401);
    expect(res.headers.get("X-Trips-Device")).toBe("session");
    expect((await deviceRow(d.id)).revokedAt).toBeNull();
    // The device token still gets a new session.
    expect((await d.exchange()).status).toBe(200);
    expect((await d.me()).status).toBe(200);
  });

  it("a device idle for 31 days: exchange is 401 with cleared cookies and the row is revoked idle", async () => {
    const d = await enrolledDevice(alice.email);
    await updateDeviceRow(d.id, { lastSeenAt: isoFromNow(-31 * DAY) });
    const res = await d.exchange();
    expect(res.status).toBe(401);
    expectBothCleared(res);
    const row = await deviceRow(d.id);
    expect(row.revokedReason).toBe("idle");
    expect(row.revokedAt).not.toBeNull();
    expect((await deviceAudit()).filter((r) => r.action === "revoke" && r.entityId === d.id)).toHaveLength(1);
  });

  it("past the absolute limit with recent activity: 401 and revoked max_age", async () => {
    const d = await enrolledDevice(alice.email);
    await updateDeviceRow(d.id, { maxExpiresAt: isoFromNow(-1000), lastSeenAt: isoFromNow(-1000) });
    const res = await d.exchange();
    expect(res.status).toBe(401);
    expectBothCleared(res);
    expect((await deviceRow(d.id)).revokedReason).toBe("max_age");
  });

  it("a session request past the absolute limit is 401 as well, and revokes max_age", async () => {
    const d = await enrolledDevice(alice.email);
    await updateDeviceRow(d.id, { maxExpiresAt: isoFromNow(-1000) });
    const res = await d.me({ keepJar: true });
    expect(res.status).toBe(401);
    expect(res.headers.get("X-Trips-Device")).toBe("session");
    expect((await deviceRow(d.id)).revokedReason).toBe("max_age");
  });
});

// ---------------------------------------------------------------------------------------------
// A device outlives nothing
// ---------------------------------------------------------------------------------------------

describe("a device outlives nothing", () => {
  it("after logout the old session and the old device token are both refused", async () => {
    const d = await enrolledDevice(alice.email);
    const session = d.session()!;
    const device = d.deviceToken()!;
    const out = await d.logout({ cookie: d.bothCookies() });
    expect(out.status).toBe(204);
    expectBothCleared(out);

    expect((await d.me({ cookie: `${SESSION_COOKIE}=${session}`, keepJar: true })).status).toBe(401);
    const ex = await d.exchange({ cookie: `${DEVICE_COOKIE}=${device}`, keepJar: true });
    expect(ex.status).toBe(401);
    expect((await deviceRow(d.id)).revokedReason).toBe("signed_out");
  });

  it("after the user revokes it from the list, the device's next request is refused", async () => {
    const d = await enrolledDevice(alice.email);
    expect((await d.me()).status).toBe(200);
    const res = await send(`/api/auth/me/devices/${d.id}`, { method: "DELETE", as: alice.email });
    expect(res.status).toBe(204);
    const next = await d.me({ keepJar: true });
    expect(next.status).toBe(401);
    expect((await d.exchange({ keepJar: true })).status).toBe(401);
  });

  it("after the user is deleted, the device's next request is refused and its row is gone", async () => {
    const d = await enrolledDevice(alice.email);
    expect((await d.me()).status).toBe(200);
    const res = await send(`/api/admin/users/${alice.id}`, { method: "DELETE", as: admin.email });
    expect(res.status, await res.clone().text()).toBeLessThan(300);
    const next = await d.me({ keepJar: true });
    expect(next.status).toBe(401);
    expect(await deviceRowsOf(alice.id)).toHaveLength(0);
    expect((await d.exchange({ keepJar: true })).status).toBe(401);
  });

  it("a role change takes effect on the device's next request", async () => {
    const { trip } = await seedTrip(null);
    const p = await addParticipant(trip.id, alice.id, "Editor");
    const d = await enrolledDevice(alice.email);

    const write = () => d.put(`/api/device/trips/${trip.id}`, { name: `Renamed ${freshToken().slice(0, 6)}` });
    expect((await write()).status).toBe(200);
    await testDb().update(participants).set({ role: "Viewer" }).where(eq(participants.id, p.id));
    expect((await write()).status).toBe(403);
    expect((await d.get(`/api/device/trips/${trip.id}`)).status).toBe(200);
  });
});

// ---------------------------------------------------------------------------------------------
// A revoked or expired row is never revived by the touch write (6.3, M6)
// ---------------------------------------------------------------------------------------------

describe("the touch write", () => {
  it("never revives a revoked row", async () => {
    const d = await enrolledDevice(alice.email);
    const revokedAt = isoFromNow(-3 * HOUR);
    await updateDeviceRow(d.id, { revokedAt, revokedReason: "user", lastSeenAt: isoFromNow(-2 * HOUR) });
    const before = await deviceRow(d.id);
    expect((await d.me({ keepJar: true })).status).toBe(401);
    const after = await deviceRow(d.id);
    expect(after.revokedAt).toBe(revokedAt);
    expect(after.revokedReason).toBe("user");
    expect(after.lastSeenAt).toBe(before.lastSeenAt);
  });

  it("never revives a row that was revoked between the read and the touch", async () => {
    const d = await enrolledDevice(alice.email);
    const lastSeenAt = isoFromNow(-2 * HOUR);
    await updateDeviceRow(d.id, { lastSeenAt });
    const revokedAt = new Date().toISOString();
    // After the session lookup resolves, another request revokes the row; then the touch runs.
    const db = dbAfterFirstSelect(testDb(), () => updateDeviceRow(d.id, { revokedAt, revokedReason: "user" }));
    const cfg = deviceSessionConfig({ DEVICE_SESSIONS: "on" } as never)!;
    await authenticateSession(db as never, d.session()!, cfg, new Date(), null);
    const row = await deviceRow(d.id);
    expect(row.revokedAt).toBe(revokedAt);
    expect(row.revokedReason).toBe("user");
    expect(row.lastSeenAt).toBe(lastSeenAt);
  });

  it("never advances an expired session's lastSeenAt", async () => {
    const d = await enrolledDevice(alice.email);
    await updateDeviceRow(d.id, { sessionExpiresAt: isoFromNow(-1000), lastSeenAt: isoFromNow(-2 * HOUR) });
    const before = await deviceRow(d.id);
    expect((await d.me({ keepJar: true })).status).toBe(401);
    expect((await deviceRow(d.id)).lastSeenAt).toBe(before.lastSeenAt);
  });

  it("never revives a row past idle: it is revoked, not touched", async () => {
    const d = await enrolledDevice(alice.email);
    await updateDeviceRow(d.id, { lastSeenAt: isoFromNow(-31 * DAY) });
    expect((await d.me({ keepJar: true })).status).toBe(401);
    const row = await deviceRow(d.id);
    expect(row.revokedReason).toBe("idle");
    // Still dead afterwards.
    expect((await d.me({ keepJar: true })).status).toBe(401);
  });
});

// ---------------------------------------------------------------------------------------------
// Logging (TDD 11, F12)
// ---------------------------------------------------------------------------------------------

describe("logging and query failures (F12)", () => {
  const cfg = deviceSessionConfig({ DEVICE_SESSIONS: "on" } as never)!;
  const now = new Date();

  /** A query failure as Drizzle raises it: the bound parameters, which include a hash, are in the message. */
  function queryFailure(secret: string) {
    return new DrizzleQueryError("select ... where session_hash = ?", [secret], new Error("D1_ERROR: simulated failure"));
  }

  /** A db whose chains resolve to no rows and whose batch/run throw `err`. */
  function failingDb(err: Error, failAt: "select" | "batch") {
    const chain = (): unknown =>
      new Proxy(function () {}, {
        get: (_t, p) => (p === "then" ? (res: (v: unknown[]) => void) => res([]) : chain()),
        apply: () => chain(),
      });
    return new Proxy(
      {},
      {
        get(_t, p) {
          if (p === "batch") return async () => { throw err; };
          if (p === "select" && failAt === "select") return () => { throw err; };
          return () => chain();
        },
      }
    ) as never;
  }

  const calls: Array<[string, (db: never, secret: string) => Promise<unknown>, "select" | "batch"]> = [
    ["authenticate", (db, s) => authenticateSession(db, s, cfg, now, null), "select"],
    ["exchange", (db, s) => exchangeDeviceToken(db, s, cfg, now, null), "select"],
    ["end", (db, s) => endByCredentials(db, { deviceTokens: [s], sessionTokens: [] }, now, null), "select"],
    ["list", (db) => listDevices(db, "user-id", null, cfg, now), "select"],
    [
      "revoke",
      (db) => revokeDevice(db, { id: "u", email: "a@example.test", name: "A", role: "admin", channel: "web", clientId: null, clientName: null, requestId: null }, "dev", "admin", now),
      "select",
    ],
    [
      "enroll",
      (db) => enrollDevice(db, { id: "u", email: "a@example.test", name: "A", role: "viewer", channel: "web", clientId: null, clientName: null, requestId: null }, null, cfg, now, "2099-01-01T00:00:00.000Z"),
      "batch",
    ],
  ];

  for (const [op, run, failAt] of calls) {
    it(`${op}: the rethrown error is "device session ${op} failed: ..." and carries no query parameter`, async () => {
      const secret = await sha256Hex(freshToken());
      const err = queryFailure(secret);
      expect(err.message).toContain(secret); // the premise: Drizzle's own message holds it
      const thrown = await run(failingDb(err, failAt), freshToken()).then(
        () => null,
        (e: unknown) => e as Error
      );
      expect(thrown, "the failure must propagate").toBeInstanceOf(Error);
      expect(thrown!.message).toMatch(new RegExp(`^device session ${op} failed: `));
      expect(thrown!.message).not.toContain(secret);
      expect(thrown!.stack ?? "").not.toContain(secret);
      expect((thrown as { cause?: unknown }).cause).toBeUndefined();
    });
  }

  it("a request that fails in the database logs and answers without any cookie value or hash", async () => {
    const d = await enrolledDevice(alice.email);
    const secrets = [d.session()!, d.deviceToken()!];
    secrets.push(await sha256Hex(secrets[0]), await sha256Hex(secrets[1]));

    const spies = (["error", "log", "warn", "info", "debug"] as const).map((m) => vi.spyOn(console, m).mockImplementation(() => {}));
    // Drizzle's D1 driver wraps a rejection from the statement in a DrizzleQueryError with the params.
    const stmt = () => {
      const s: Record<string, unknown> = {};
      // Throws synchronously inside Drizzle's own async wrapper, so the rejection is always handled.
      const fail = () => {
        throw new Error("D1_ERROR: simulated failure");
      };
      s.bind = () => s;
      s.all = fail;
      s.raw = fail;
      s.run = fail;
      s.first = fail;
      return s;
    };
    const brokenDb = { prepare: stmt, batch: async () => { throw new Error("D1_ERROR: simulated failure"); }, exec: async () => { throw new Error("D1_ERROR: simulated failure"); } };

    const probes = [
      await d.me({ env: { DB: brokenDb }, keepJar: true }),
      await d.exchange({ cookie: d.bothCookies(), env: { DB: brokenDb }, keepJar: true }),
      await d.logout({ cookie: d.bothCookies(), env: { DB: brokenDb }, keepJar: true }),
    ];
    const flat = (a: unknown): string => {
      if (a instanceof Error) {
        const c = (a as { cause?: unknown }).cause;
        return [a.name, a.message, a.stack ?? "", c instanceof Error ? `${c.message}\n${c.stack ?? ""}` : String(c ?? ""), JSON.stringify(a, Object.getOwnPropertyNames(a))].join("\n");
      }
      return typeof a === "string" ? a : JSON.stringify(a) ?? String(a);
    };
    const logged = spies.flatMap((s) => s.mock.calls.flatMap((args) => args.map(flat))).join("\n");
    const bodies = (await Promise.all(probes.map((r) => r.clone().text()))).join("\n");

    expect(probes.some((r) => r.status === 500)).toBe(true);
    expect(spies[0].mock.calls.length, "the failure is logged").toBeGreaterThan(0);
    expect(logged).toContain("device session");
    for (const s of secrets) {
      expect(logged.includes(s), "secret in a console call").toBe(false);
      expect(bodies.includes(s), "secret in a response body").toBe(false);
    }
  });
});

// ---------------------------------------------------------------------------------------------
// Cookie attributes
// ---------------------------------------------------------------------------------------------

describe("cookie attributes", () => {
  it("no Set-Cookie line, set or cleared, has a Domain; every one is Secure over https", async () => {
    const lines: string[] = [];
    const d = new DeviceClient(alice.email);
    lines.push(...setCookieLines(await d.enroll()));
    lines.push(...setCookieLines(await d.exchange()));
    lines.push(...setCookieLines(await d.logout({ cookie: d.bothCookies() })));
    lines.push(...setCookieLines(await d.exchange({ cookie: `${DEVICE_COOKIE}=${freshToken()}`, keepJar: true })));
    lines.push(...setCookieLines(await send("/api/device/session/logout", { method: "POST", client: true, origin: TEST_ORIGIN, env: { DEVICE_SESSIONS: "" } })));

    expect(lines.length).toBeGreaterThanOrEqual(10);
    for (const line of lines) {
      expect(line.toLowerCase()).not.toContain("domain");
      expect(line).toMatch(/;\s*Secure/i);
      expect(line).toMatch(/;\s*HttpOnly/i);
      expect(line).toMatch(/;\s*SameSite=Strict/i);
    }
  });
});

// ---------------------------------------------------------------------------------------------
// Phase 1 reviews: the session cookie outlives the session, unknown users, merges
// ---------------------------------------------------------------------------------------------

describe("a long-lived session cookie (security review L2)", () => {
  it("an expired victim cookie plus a planted session cookie of another user is the marked 401, never that user", async () => {
    const bob = await seedUser(`bob-${crypto.randomUUID().slice(0, 8)}@example.test`, "viewer", { name: "Bob Test" });
    const victim = await enrolledDevice(alice.email);
    const other = await enrolledDevice(bob.email);
    await updateDeviceRow(victim.id, { sessionExpiresAt: isoFromNow(-1000) });
    // The expired cookie is still in the jar: its Max-Age outlives the session.
    expect(victim.session()).toBeDefined();
    expect((await victim.me({ keepJar: true })).status).toBe(401); // expired on its own
    const res = await victim.me({ extraCookie: `${SESSION_COOKIE}=${other.session()}`, keepJar: true });
    expect(res.status).toBe(401);
    expect(res.headers.get("X-Trips-Device")).toBe("session");
    expect(JSON.stringify(await res.json())).not.toContain(bob.email);
    // The planted value alone is the other user's real session, so the duplicate is what refuses it.
    expect((await other.me()).status).toBe(200);
  });
});

describe("unknown users and merges (criterion 4, FDD 5.6)", () => {
  it("an Access-valid but unknown user cannot enroll: 401, no cookie, no row", async () => {
    const res = await send("/api/auth/device", {
      method: "POST",
      as: `nobody-${crypto.randomUUID().slice(0, 8)}@example.test`,
      client: true,
      origin: TEST_ORIGIN,
    });
    expect(res.status).toBe(401);
    expect(setCookieLines(res)).toEqual([]);
    expect(await testDb().select().from(deviceSessions)).toHaveLength(0);
  });

  it("merging accounts ends the merged-away user's devices: refused next request and the rows are gone", async () => {
    const keep = await seedUser(`keep-${crypto.randomUUID().slice(0, 8)}@example.test`, "viewer", { name: "Keep Test" });
    const away = await seedUser(`away-${crypto.randomUUID().slice(0, 8)}@example.test`, "viewer", { name: "Away Test" });
    const d = await enrolledDevice(away.email);
    const kept = await enrolledDevice(keep.email);
    expect((await d.me()).status).toBe(200);
    const res = await send("/api/admin/users/merge", { method: "POST", as: admin.email, body: { keepUserId: keep.id, mergeUserId: away.id } });
    expect(res.status).toBe(200);
    const next = await d.me({ keepJar: true });
    expect(next.status).toBe(401);
    expect(next.headers.get("X-Trips-Device")).toBe("session");
    expect(await deviceRowsOf(away.id)).toHaveLength(0);
    expect((await d.exchange({ keepJar: true })).status).toBe(401);
    // The user kept is untouched.
    expect((await kept.me()).status).toBe(200);
  });
});

// ---------------------------------------------------------------------------------------------
// Phase 3 review fixes (specs/DEVICE_SESSION_TDD.md 10.4b)
// ---------------------------------------------------------------------------------------------

describe("the device entrance never returns an invite token (H1)", () => {
  it("every row of GET /api/device/trips/{id}/invites has token === \"\"; the Access entrance gives the real token", async () => {
    const ed = await seedUser(`ed-${crypto.randomUUID().slice(0, 8)}@example.test`, "editor", { name: "Ed Test" });
    const { trip } = await seedTrip(alice.id);
    await addParticipant(trip.id, ed.id, "Editor");
    const tokens: string[] = [];
    for (const name of ["Test Guest One", "Test Guest Two"]) {
      const made = await send(`/api/trips/${trip.id}/invites`, { method: "POST", as: alice.email, body: { name } });
      expect(made.status).toBe(201);
      const body = (await made.json()) as { token: string };
      expect(body.token.length).toBeGreaterThan(10);
      tokens.push(body.token);
    }

    const d = await enrolledDevice(ed.email);
    const res = await d.get(`/api/device/trips/${trip.id}/invites`);
    expect(res.status).toBe(200);
    const rows = (await res.json()) as Array<{ id: string; token: string; name: string | null; status: string }>;
    expect(rows).toHaveLength(2);
    for (const r of rows) {
      expect(r.token).toBe("");
      expect(r.status).toBe("pending"); // the rest of the row is intact
    }
    expect(rows.map((r) => r.name).sort()).toEqual(["Test Guest One", "Test Guest Two"]);
    const raw = JSON.stringify(rows);
    for (const t of tokens) expect(raw).not.toContain(t);

    const access = await send(`/api/trips/${trip.id}/invites`, { as: ed.email });
    expect(access.status).toBe(200);
    const accessRows = (await access.json()) as Array<{ token: string }>;
    expect(accessRows.map((r) => r.token).sort()).toEqual([...tokens].sort());
  });

  it("create and delete stay unreachable for an invite write by a device: POST is the guard's 404, and no invite is made", async () => {
    const { trip } = await seedTrip(alice.id);
    const d = await enrolledDevice(alice.email);
    const res = await d.post(`/api/device/trips/${trip.id}/invites`, { name: "Test Guest" });
    expect(res.status).toBe(404);
    const list = await send(`/api/trips/${trip.id}/invites`, { as: alice.email });
    expect(await list.json()).toEqual([]);
  });
});

describe("a device ended from a list stays ended until a newer Access login (H2)", () => {
  const TEAM = "fake-team-h2.access.example.test";
  const AUD = "fake-access-audience-tag-device-h2-0000";
  const CERTS = `https://${TEAM}/cdn-cgi/access/certs`;
  const COMMON = "fake-device-h2-token-id.access";
  const keys = generateKeyPair("RS256");
  const accessEnv = { CF_ACCESS_TEAM_DOMAIN: TEAM, CF_ACCESS_AUDIENCE: AUD, DEV_MODE: "" };

  beforeEach(async () => {
    const { publicKey } = await keys;
    const jwk = { ...(await exportJWK(publicKey)), kid: "fake-device-h2-kid", alg: "RS256", use: "sig" };
    const real = globalThis.fetch;
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url === CERTS) return Response.json({ keys: [jwk] });
      return real(input, init);
    });
  });

  /** An Access JWT. `iat` is in epoch seconds, or null for a token without one. */
  async function jwt(claims: Record<string, unknown>, iat: number | null): Promise<string> {
    const { privateKey } = await keys;
    const now = Math.floor(Date.now() / 1000);
    const t = new SignJWT(claims)
      .setProtectedHeader({ alg: "RS256", kid: "fake-device-h2-kid" })
      .setIssuer(`https://${TEAM}`)
      .setAudience(AUD)
      .setExpirationTime(now + 3600);
    if (iat !== null) t.setIssuedAt(iat);
    return t.sign(privateKey);
  }
  const userJwt = (email: string, iat: number | null) => jwt({ sub: `sub-${email}`, email }, iat);

  const enrollWith = (token: string) =>
    send("/api/auth/device", { method: "POST", client: true, origin: TEST_ORIGIN, headers: { "Cf-Access-Jwt-Assertion": token }, env: accessEnv });

  /** A whole second well in the past, used as the revocation time so the JWT's second-granular `iat` can equal it. */
  const REVOKED_SEC = Math.floor(Date.now() / 1000) - 1000;
  const REVOKED_AT = new Date(REVOKED_SEC * 1000).toISOString();

  async function revokedDevice(owner: SeededUser, how: "user" | "admin") {
    const d = await enrolledDevice(owner.email);
    const res =
      how === "user"
        ? await send(`/api/auth/me/devices/${d.id}`, { method: "DELETE", as: owner.email })
        : await send(`/api/admin/devices/${d.id}`, { method: "DELETE", as: admin.email });
    expect(res.status).toBe(204);
    expect((await deviceRow(d.id)).revokedReason).toBe(how);
    await updateDeviceRow(d.id, { revokedAt: REVOKED_AT });
    return d;
  }

  async function expectRefused(res: Response, owner: SeededUser, rowsBefore: number, auditBefore: number) {
    expect(res.status).toBe(403);
    expect(res.headers.get("X-Trips-Device")).toBe("login-required");
    expect(await res.json()).toEqual({ error: "Sign in again" });
    expect(setCookieLines(res)).toEqual([]);
    expect(await deviceRowsOf(owner.id)).toHaveLength(rowsBefore);
    expect(await auditRows()).toHaveLength(auditBefore);
  }

  for (const how of ["user", "admin"] as const) {
    it(`after a revoke with reason ${how}: iat before revoked_at is refused, iat equal is refused, a newer iat enrolls`, async () => {
      await revokedDevice(alice, how);
      const rows = (await deviceRowsOf(alice.id)).length;
      const audit = (await auditRows()).length;

      await expectRefused(await enrollWith(await userJwt(alice.email, REVOKED_SEC - 60)), alice, rows, audit);
      await expectRefused(await enrollWith(await userJwt(alice.email, REVOKED_SEC)), alice, rows, audit);

      const ok = await enrollWith(await userJwt(alice.email, REVOKED_SEC + 1));
      expect(ok.status).toBe(201);
      expect(setCookies(ok).map((c) => c.name).sort()).toEqual([DEVICE_COOKIE, SESSION_COOKIE].sort());
      expect(await deviceRowsOf(alice.id)).toHaveLength(rows + 1);
    });
  }

  for (const reason of ["signed_out", "idle", "limit", "reuse_detected", "max_age"] as const) {
    it(`a row ended with reason ${reason} never refuses, even revoked after the iat`, async () => {
      const d = await enrolledDevice(alice.email);
      await updateDeviceRow(d.id, { revokedAt: new Date((REVOKED_SEC + 500) * 1000).toISOString(), revokedReason: reason });
      const res = await enrollWith(await userJwt(alice.email, REVOKED_SEC));
      expect(res.status).toBe(201);
    });
  }

  it("another user's revoked row never refuses", async () => {
    await revokedDevice(admin, "user");
    const bob = await seedUser(`bob-${crypto.randomUUID().slice(0, 8)}@example.test`, "viewer", { name: "Bob Test" });
    await revokedDevice(bob, "admin");
    const res = await enrollWith(await userJwt(alice.email, REVOKED_SEC - 60));
    expect(res.status).toBe(201);
  });

  it("a verified token with no iat is refused with the marker, and nothing is written", async () => {
    const rows = (await deviceRowsOf(alice.id)).length;
    const audit = (await auditRows()).length;
    await expectRefused(await enrollWith(await userJwt(alice.email, null)), alice, rows, audit);
  });

  it("a service token's 403 has no login-required marker", async () => {
    await testDb().insert(serviceIdentities).values({
      id: crypto.randomUUID(),
      cfAccessSubject: COMMON,
      commonName: COMMON,
      userId: alice.id,
      createdAt: new Date().toISOString(),
    });
    const res = await enrollWith(await jwt({ sub: "", common_name: COMMON, type: "app" }, Math.floor(Date.now() / 1000) - 10));
    expect(res.status).toBe(403);
    expect(res.headers.get("X-Trips-Device")).toBeNull();
    expect(await res.text()).not.toContain("Sign in again");
    expect(await deviceRowsOf(alice.id)).toHaveLength(0);
  });

  it("the dev header enrolls after a revoke (no token, the request time)", async () => {
    await revokedDevice(alice, "user"); // revoked_at is a whole second 1000 s ago; the dev header's time is now
    const res = await new DeviceClient(alice.email).enroll();
    expect(res.status).toBe(201);
  });
});

describe("sign-out reads at most 200 values per cookie name (H3)", () => {
  const manyCookies = (name: string, real: string, position: number) => {
    const values = Array.from({ length: 205 }, () => freshToken());
    values[position - 1] = real;
    return values.map((v) => `${name}=${v}`).join("; ");
  };

  it("the real device token at position 201: still 204 with both cookies cleared, and the row is not ended", async () => {
    const d = await enrolledDevice(alice.email);
    const res = await send("/api/device/session/logout", {
      method: "POST",
      client: true,
      origin: TEST_ORIGIN,
      cookie: manyCookies(DEVICE_COOKIE, d.deviceToken()!, 201),
    });
    expect(res.status).toBe(204);
    expectBothCleared(res);
    expect((await deviceRow(d.id)).revokedAt).toBeNull();
  });

  it("the real session token at position 201 is ignored too", async () => {
    const d = await enrolledDevice(alice.email);
    const res = await send("/api/device/session/logout", {
      method: "POST",
      client: true,
      origin: TEST_ORIGIN,
      cookie: manyCookies(SESSION_COOKIE, d.session()!, 201),
    });
    expect(res.status).toBe(204);
    expect((await deviceRow(d.id)).revokedAt).toBeNull();
  });

  it("the real token within the first 200 ends the row (position 200), cookies cleared", async () => {
    const d = await enrolledDevice(alice.email);
    const res = await send("/api/device/session/logout", {
      method: "POST",
      client: true,
      origin: TEST_ORIGIN,
      cookie: manyCookies(DEVICE_COOKIE, d.deviceToken()!, 200),
    });
    expect(res.status).toBe(204);
    expectBothCleared(res);
    expect((await deviceRow(d.id)).revokedReason).toBe("signed_out");
  });
});

describe("GET /api/auth/device does not enroll (security review L1)", () => {
  it("answers 404 or 405 and creates no row, with the dev header and with both cookies", async () => {
    const res = await send("/api/auth/device", { method: "GET", as: alice.email, client: true, origin: TEST_ORIGIN });
    expect([404, 405]).toContain(res.status);
    expect(setCookieLines(res)).toEqual([]);
    expect(await deviceRowsOf(alice.id)).toHaveLength(0);
  });
});
