// Device session routes through the real Worker (specs/DEVICE_SESSION_TDD.md 8, 12; FDD 10).
// Every request is sent with the switch on unless a test passes `DEVICE_SESSIONS: ""`.
import { beforeEach, describe, expect, it } from "vitest";
import { seedUser, seedTrip, type SeededUser } from "./helpers";
import { auditRows } from "./helpers/audit";
import { TEST_ORIGIN } from "./helpers/http";
import {
  DEVICE_COOKIE,
  DEVICE_PATH,
  DeviceClient,
  SESSION_COOKIE,
  SESSION_PATH,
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
} from "./helpers/device";

const DAY = 24 * 60 * 60_000;
const OFF = { DEVICE_SESSIONS: "" };

let alice: SeededUser;
let bob: SeededUser;
let admin: SeededUser;

beforeEach(async () => {
  alice = await seedUser(`alice-${crypto.randomUUID().slice(0, 8)}@example.test`, "viewer", { name: "Alice Test" });
  bob = await seedUser(`bob-${crypto.randomUUID().slice(0, 8)}@example.test`, "viewer", { name: "Bob Test" });
  admin = await seedUser(`admin-${crypto.randomUUID().slice(0, 8)}@example.test`, "admin", { name: "Admin Test" });
});

const deviceAudit = async () => (await auditRows()).filter((r) => r.entityType === "device_session");

function expectBothCleared(res: Response) {
  const cookies = setCookies(res);
  expect(cookies).toHaveLength(2);
  const byName = Object.fromEntries(cookies.map((c) => [c.name, c]));
  expect(Object.keys(byName).sort()).toEqual([DEVICE_COOKIE, SESSION_COOKIE].sort());
  for (const c of cookies) expect(isCleared(c)).toBe(true);
  expect(byName[SESSION_COOKIE].path).toBe(SESSION_PATH);
  expect(byName[DEVICE_COOKIE].path).toBe(DEVICE_PATH);
}

describe("enrollment POST /api/auth/device", () => {
  it("answers 201 with exactly two cookies carrying every attribute, and a body without tokens", async () => {
    const d = new DeviceClient(alice.email);
    const res = await d.enroll();
    expect(res.status).toBe(201);
    expect(res.headers.get("Cache-Control")).toBe("no-store");

    const lines = setCookieLines(res);
    expect(lines).toHaveLength(2);
    const cookies = setCookies(res);
    const session = cookies.find((c) => c.name === "__Secure-trips_session")!;
    const device = cookies.find((c) => c.name === "__Secure-trips_device")!;
    expect(session).toBeDefined();
    expect(device).toBeDefined();
    for (const c of [session, device]) {
      expect(c.httpOnly).toBe(true);
      expect(c.secure).toBe(true);
      expect(c.sameSite).toBe("Strict");
      expect(c.domain).toBeNull();
      expect(c.attributes).not.toContain("domain");
      expect(c.value.length).toBeGreaterThan(20);
    }
    expect(session.path).toBe("/api/device");
    expect(device.path).toBe("/api/device/session");
    expect(session.maxAge).toBe(30 * 24 * 60 * 60 + 24 * 60 * 60); // idle + session length, like the device cookie (8.1, L2)
    expect(device.maxAge).toBe(30 * 24 * 60 * 60 + 24 * 60 * 60);

    const body = (await res.json()) as Record<string, unknown>;
    expect(Object.keys(body).sort()).toEqual(["id", "label", "sessionExpiresAt"]);
    expect(body.label).toBe("iPhone, Safari");
    expect(Date.parse(body.sessionExpiresAt as string)).toBeGreaterThan(Date.now() + 23 * 60 * 60_000);
    const text = JSON.stringify(body);
    expect(text).not.toContain(session.value);
    expect(text).not.toContain(device.value);
  });

  it("switched off: the limiter is never called", async () => {
    const limiter = countingLimiter();
    const failed = countingLimiter();
    const res = await new DeviceClient(alice.email).enroll({ env: { ...OFF, SESSION_RATE_LIMITER: limiter, DEVICE_AUTH_RATE_LIMITER: failed } });
    expect(res.status).toBe(404);
    expect(limiter.calls).toBe(0);
    expect(failed.calls).toBe(0);
  });

  it("switched off: 404 and no cookie", async () => {
    const res = await new DeviceClient(alice.email).enroll({ env: OFF });
    expect(res.status).toBe(404);
    expect(setCookieLines(res)).toEqual([]);
    expect(await deviceRowsOf(alice.id)).toHaveLength(0);
  });

  it("without the client header: 403 and nothing created", async () => {
    const res = await send("/api/auth/device", { method: "POST", as: alice.email, origin: TEST_ORIGIN });
    expect(res.status).toBe(403);
    expect(setCookieLines(res)).toEqual([]);
    expect(await deviceRowsOf(alice.id)).toHaveLength(0);
  });

  it("with a foreign Origin: 403 and nothing created", async () => {
    const res = await send("/api/auth/device", {
      method: "POST",
      as: alice.email,
      client: true,
      origin: "https://evil.example.test",
    });
    expect(res.status).toBe(403);
    expect(await deviceRowsOf(alice.id)).toHaveLength(0);
  });

  it("through the device entrance: 404", async () => {
    const d = await enrolledDevice(alice.email);
    const res = await d.post("/api/device/auth/device");
    expect(res.status).toBe(404);
    expect(await deviceRowsOf(alice.id)).toHaveLength(1);
  });

  it("is refused with 429 by the session limiter", async () => {
    const res = await new DeviceClient(alice.email).enroll({ env: { SESSION_RATE_LIMITER: refusingLimiter() } });
    expect(res.status).toBe(429);
    expect(setCookieLines(res)).toEqual([]);
    expect(await deviceRowsOf(alice.id)).toHaveLength(0);
  });
});

describe("a request with the session cookie", () => {
  it("reaches the user's data on the device entrance", async () => {
    const d = await enrolledDevice(alice.email);
    const me = await d.me();
    expect(me.status).toBe(200);
    expect(((await me.json()) as { email: string }).email).toBe(alice.email);

    await seedTrip(alice.id);
    const trips = await d.get("/api/device/trips");
    expect(trips.status).toBe(200);
    expect(((await trips.json()) as unknown[]).length).toBe(1);
  });

  it("does not carry the device cookie to the entrance paths (jar path rules)", async () => {
    const d = await enrolledDevice(alice.email);
    expect(d.jar.headerFor("/api/device/trips")).toBe(`${SESSION_COOKIE}=${d.session()}`);
    expect(d.jar.headerFor("/api/device/session/exchange")).toContain(`${DEVICE_COOKIE}=`);
  });
});

describe("POST /api/device/session/exchange", () => {
  it("200 with two new cookies, and the old session is refused with the marker afterwards", async () => {
    const d = await enrolledDevice(alice.email);
    const oldSession = d.session()!;
    const oldDevice = d.deviceToken()!;

    const res = await d.exchange();
    expect(res.status).toBe(200);
    expect(res.headers.get("Cache-Control")).toBe("no-store");
    const cookies = setCookies(res);
    expect(cookies.map((c) => c.name).sort()).toEqual([DEVICE_COOKIE, SESSION_COOKIE].sort());
    expect(d.session()).not.toBe(oldSession);
    expect(d.deviceToken()).not.toBe(oldDevice);
    const body = (await res.json()) as { sessionExpiresAt: string };
    expect(Object.keys(body)).toEqual(["sessionExpiresAt"]);

    const stale = await d.get("/api/device/auth/me", { cookie: `${SESSION_COOKIE}=${oldSession}` });
    expect(stale.status).toBe(401);
    expect(stale.headers.get("X-Trips-Device")).toBe("session");
    expect((await d.me()).status).toBe(200);
  });

  // Amended 2026-11-30 (TDD 10.4a G1): the exchange's own 401 is marked `no-token` only when the
  // request had no device cookie at all (lost cookies). Never the gate's `session` marker.
  it("the exchange's 401 with no Cookie header at all carries X-Trips-Device: no-token", async () => {
    const d = await enrolledDevice(alice.email);
    const res = await d.exchange({ cookie: null, keepJar: true });
    expect(res.status).toBe(401);
    expect(res.headers.get("X-Trips-Device")).toBe("no-token");
  });

  it("the exchange's 401 with the session cookie but no device cookie carries X-Trips-Device: no-token", async () => {
    const d = await enrolledDevice(alice.email);
    const res = await d.exchange({ cookie: `${SESSION_COOKIE}=${d.session()}`, keepJar: true });
    expect(res.status).toBe(401);
    expect(res.headers.get("X-Trips-Device")).toBe("no-token");
  });

  it("the exchange's 401 for an unknown device cookie carries no X-Trips-Device header", async () => {
    const d = await enrolledDevice(alice.email);
    const res = await d.exchange({ cookie: `${DEVICE_COOKIE}=${freshToken()}`, keepJar: true });
    expect(res.status).toBe(401);
    expect(res.headers.has("X-Trips-Device")).toBe(false);
  });

  it("the exchange's 401 for a duplicated device cookie name carries no X-Trips-Device header", async () => {
    const d = await enrolledDevice(alice.email);
    const res = await d.exchange({ extraCookie: `${DEVICE_COOKIE}=${freshToken()}`, keepJar: true });
    expect(res.status).toBe(401);
    expect(res.headers.has("X-Trips-Device")).toBe(false);
  });

  it("an unknown token: 401 with both cookies cleared", async () => {
    const d = await enrolledDevice(alice.email);
    const res = await d.exchange({ cookie: `${DEVICE_COOKIE}=${freshToken()}` });
    expect(res.status).toBe(401);
    expectBothCleared(res);
  });

  it("no device cookie: 401 with both cookies cleared", async () => {
    const d = await enrolledDevice(alice.email);
    const res = await d.exchange({ cookie: null });
    expect(res.status).toBe(401);
    expectBothCleared(res);
  });

  it("a duplicated device cookie name: 401 with both cookies cleared, the row untouched", async () => {
    const d = await enrolledDevice(alice.email);
    const before = await deviceRow(d.id);
    const res = await d.exchange({ extraCookie: `${DEVICE_COOKIE}=${freshToken()}` });
    expect(res.status).toBe(401);
    expectBothCleared(res);
    const after = await deviceRow(d.id);
    expect(after.tokenHash).toBe(before.tokenHash);
    expect(after.revokedAt).toBeNull();
  });

  it("a conflict answers 409 and leaves the cookies untouched", async () => {
    // Two exchanges with one token, racing. The loser loses the conditional write (409) or, when it
    // read after the winner, rotates from the previous token. Rounds make the 409 appear.
    let conflicts = 0;
    for (let i = 0; i < 12 && conflicts === 0; i++) {
      const d = await enrolledDevice(alice.email);
      const [x, y] = await Promise.all([d.exchange({ keepJar: true }), d.exchange({ keepJar: true })]);
      for (const r of [x, y]) {
        expect([200, 409]).toContain(r.status);
        if (r.status === 409) {
          conflicts++;
          expect(setCookieLines(r)).toEqual([]);
          expect(r.headers.get("Cache-Control")).toBe("no-store");
        }
      }
      expect([x, y].some((r) => r.status === 200)).toBe(true);
    }
    expect(conflicts).toBeGreaterThan(0);
  });

  it("an expired session: the device request is marked 401, the exchange 200, the next request 200", async () => {
    const d = await enrolledDevice(alice.email);
    await updateDeviceRow(d.id, { sessionExpiresAt: isoFromNow(-1000) });
    const refused = await d.me();
    expect(refused.status).toBe(401);
    expect(refused.headers.get("X-Trips-Device")).toBe("session");
    expect((await d.exchange()).status).toBe(200);
    expect((await d.me()).status).toBe(200);
  });

  it("a device unseen for 31 days: 401 with both cookies cleared, and the row ended", async () => {
    const d = await enrolledDevice(alice.email);
    await updateDeviceRow(d.id, { lastSeenAt: isoFromNow(-31 * DAY) });
    const res = await d.exchange();
    expect(res.status).toBe(401);
    expectBothCleared(res);
    expect((await deviceRow(d.id)).revokedAt).not.toBeNull();
  });

  it("is refused with 429 by the session limiter, and the row is not rotated", async () => {
    const d = await enrolledDevice(alice.email);
    const before = await deviceRow(d.id);
    const res = await d.exchange({ env: { SESSION_RATE_LIMITER: refusingLimiter() } });
    expect(res.status).toBe(429);
    expect(setCookieLines(res)).toEqual([]);
    expect((await deviceRow(d.id)).tokenHash).toBe(before.tokenHash);
  });

  it("switched off: 404", async () => {
    const d = await enrolledDevice(alice.email);
    expect((await d.exchange({ env: OFF })).status).toBe(404);
  });
});

describe("POST /api/device/session/logout", () => {
  it("204, both cookies cleared, the row revoked as signed_out", async () => {
    const d = await enrolledDevice(alice.email);
    const res = await d.logout();
    expect(res.status).toBe(204);
    expectBothCleared(res);
    expect(d.session()).toBeUndefined();
    const row = await deviceRow(d.id);
    expect(row.revokedAt).not.toBeNull();
    expect(row.revokedReason).toBe("signed_out");
  });

  it("204 with nothing to end, and both cookies cleared", async () => {
    const d = new DeviceClient(alice.email);
    const res = await d.logout();
    expect(res.status).toBe(204);
    expectBothCleared(res);
    expect(await deviceAudit()).toHaveLength(0);
  });

  it("ends the row when it is given the previous token after a rotation", async () => {
    const d = await enrolledDevice(alice.email);
    const previous = d.deviceToken()!;
    expect((await d.exchange()).status).toBe(200);
    const res = await d.logout({ cookie: `${DEVICE_COOKIE}=${previous}` });
    expect(res.status).toBe(204);
    expect((await deviceRow(d.id)).revokedReason).toBe("signed_out");
  });

  it("ends the row when it is given the session cookie alone", async () => {
    const d = await enrolledDevice(alice.email);
    expect((await d.logout({ cookie: `${SESSION_COOKIE}=${d.session()}` })).status).toBe(204);
    expect((await deviceRow(d.id)).revokedReason).toBe("signed_out");
  });

  it("ends the real row when the header also carries planted duplicates of both names", async () => {
    const d = await enrolledDevice(alice.email);
    const other = await enrolledDevice(bob.email);
    const planted = `${SESSION_COOKIE}=${freshToken()}; ${DEVICE_COOKIE}=${freshToken()}`;
    const res = await d.logout({ cookie: `${planted}; ${d.bothCookies()}; ${planted}` });
    expect(res.status).toBe(204);
    expectBothCleared(res);
    expect((await deviceRow(d.id)).revokedReason).toBe("signed_out");
    expect((await deviceRow(other.id)).revokedAt).toBeNull();
  });

  it("is never rate-limited and never calls a limiter", async () => {
    const d = await enrolledDevice(alice.email);
    const session = refusingLimiter();
    const failed = refusingLimiter();
    const res = await d.logout({ env: { SESSION_RATE_LIMITER: session, DEVICE_AUTH_RATE_LIMITER: failed } });
    expect(res.status).toBe(204);
    expect(session.calls).toBe(0);
    expect(failed.calls).toBe(0);
    expect((await deviceRow(d.id)).revokedReason).toBe("signed_out");
  });

  it("with the switch off: 404, marked off, both cookies cleared", async () => {
    const d = await enrolledDevice(alice.email);
    const res = await d.logout({ env: OFF });
    expect(res.status).toBe(404);
    expect(res.headers.get("X-Trips-Device")).toBe("off");
    expectBothCleared(res);
    // The row is not ended by a switched-off sign-out.
    expect((await deviceRow(d.id)).revokedAt).toBeNull();
  });

  it("a request after sign-out is refused", async () => {
    const d = await enrolledDevice(alice.email);
    const session = d.session()!;
    await d.logout();
    const res = await d.get("/api/device/auth/me", { cookie: `${SESSION_COOKIE}=${session}` });
    expect(res.status).toBe(401);
  });
});

describe("device lists and revokes", () => {
  it("GET /auth/me/devices from the device marks the current one", async () => {
    const a = await enrolledDevice(alice.email);
    const b = await enrolledDevice(alice.email);
    const res = await a.get("/api/device/auth/me/devices");
    expect(res.status).toBe(200);
    const list = (await res.json()) as Array<{ id: string; current: boolean }>;
    expect(list.map((x) => x.id).sort()).toEqual([a.id, b.id].sort());
    expect(list.find((x) => x.id === a.id)!.current).toBe(true);
    expect(list.find((x) => x.id === b.id)!.current).toBe(false);
    expect(JSON.stringify(list)).not.toContain(a.session()!);
  });

  it("GET /auth/me/devices from a tab has no current device", async () => {
    const a = await enrolledDevice(alice.email);
    await enrolledDevice(bob.email);
    const res = await send("/api/auth/me/devices", { as: alice.email });
    expect(res.status).toBe(200);
    const list = (await res.json()) as Array<{ id: string; current: boolean }>;
    expect(list.map((x) => x.id)).toEqual([a.id]);
    expect(list[0].current).toBe(false);
  });

  it("DELETE own device from a tab: 204 and the device's next request is refused", async () => {
    const a = await enrolledDevice(alice.email);
    expect((await a.me()).status).toBe(200);
    const res = await send(`/api/auth/me/devices/${a.id}`, { method: "DELETE", as: alice.email });
    expect(res.status).toBe(204);
    const next = await a.me();
    expect(next.status).toBe(401);
    expect(next.headers.get("X-Trips-Device")).toBe("session");
    expect((await deviceRow(a.id)).revokedReason).toBe("user");
  });

  it("DELETE own device from the device itself: 204", async () => {
    const a = await enrolledDevice(alice.email);
    const res = await a.delete(`/api/device/auth/me/devices/${a.id}`);
    expect(res.status).toBe(204);
    expect((await a.me()).status).toBe(401);
  });

  it("DELETE another user's device: 404 and the device stays", async () => {
    const b = await enrolledDevice(bob.email);
    const res = await send(`/api/auth/me/devices/${b.id}`, { method: "DELETE", as: alice.email });
    expect(res.status).toBe(404);
    expect((await deviceRow(b.id)).revokedAt).toBeNull();
    expect((await b.me()).status).toBe(200);
  });

  it("an admin through the Account route cannot end another user's device: 404", async () => {
    const b = await enrolledDevice(bob.email);
    const res = await send(`/api/auth/me/devices/${b.id}`, { method: "DELETE", as: admin.email });
    expect(res.status).toBe(404);
    expect((await deviceRow(b.id)).revokedAt).toBeNull();
  });

  it("DELETE an unknown id: 404", async () => {
    const res = await send(`/api/auth/me/devices/${crypto.randomUUID()}`, { method: "DELETE", as: alice.email });
    expect(res.status).toBe(404);
  });

  it("GET /admin/devices as admin lists every user's devices with the owner", async () => {
    const a = await enrolledDevice(alice.email);
    const b = await enrolledDevice(bob.email);
    const res = await send("/api/admin/devices", { as: admin.email });
    expect(res.status).toBe(200);
    const list = (await res.json()) as Array<{ id: string; userId: string; userName: string; userEmail: string; current: boolean }>;
    expect(list.map((x) => x.id).sort()).toEqual([a.id, b.id].sort());
    const forA = list.find((x) => x.id === a.id)!;
    expect(forA).toMatchObject({ userId: alice.id, userName: "Alice Test", userEmail: alice.email, current: false });
    expect(list.find((x) => x.id === b.id)).toMatchObject({ userId: bob.id, userEmail: bob.email });
  });

  it("GET /admin/devices as a non-admin: 403", async () => {
    await enrolledDevice(alice.email);
    expect((await send("/api/admin/devices", { as: alice.email })).status).toBe(403);
  });

  it("DELETE /admin/devices/{id} as admin: 204, reason admin, and the device is refused", async () => {
    const b = await enrolledDevice(bob.email);
    const res = await send(`/api/admin/devices/${b.id}`, { method: "DELETE", as: admin.email });
    expect(res.status).toBe(204);
    expect((await deviceRow(b.id)).revokedReason).toBe("admin");
    expect((await b.me()).status).toBe(401);
  });

  it("DELETE /admin/devices/{id} as a non-admin: 403, and an unknown id as admin: 404", async () => {
    const b = await enrolledDevice(bob.email);
    expect((await send(`/api/admin/devices/${b.id}`, { method: "DELETE", as: alice.email })).status).toBe(403);
    expect((await deviceRow(b.id)).revokedAt).toBeNull();
    expect((await send(`/api/admin/devices/${crypto.randomUUID()}`, { method: "DELETE", as: admin.email })).status).toBe(404);
  });

  it("switched off: both lists answer [] and both deletes 404", async () => {
    const a = await enrolledDevice(alice.email);
    const mine = await send("/api/auth/me/devices", { as: alice.email, env: OFF });
    expect(mine.status).toBe(200);
    expect(await mine.json()).toEqual([]);
    const all = await send("/api/admin/devices", { as: admin.email, env: OFF });
    expect(all.status).toBe(200);
    expect(await all.json()).toEqual([]);
    expect((await send(`/api/auth/me/devices/${a.id}`, { method: "DELETE", as: alice.email, env: OFF })).status).toBe(404);
    expect((await send(`/api/admin/devices/${a.id}`, { method: "DELETE", as: admin.email, env: OFF })).status).toBe(404);
    expect((await deviceRow(a.id)).revokedAt).toBeNull();
  });
});

describe("audit records", () => {
  it("enrollment writes one device_session.create by the enrolling user on the dev channel", async () => {
    const d = await enrolledDevice(alice.email);
    const rows = await deviceAudit();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      action: "create",
      entityId: d.id,
      actorUserId: alice.id,
      channel: "dev",
      tripId: null,
    });
  });

  it("a revoke from a list is recorded as the caller with reason user, or admin", async () => {
    const a = await enrolledDevice(alice.email);
    const b = await enrolledDevice(bob.email);
    expect((await send(`/api/auth/me/devices/${a.id}`, { method: "DELETE", as: alice.email })).status).toBe(204);
    expect((await send(`/api/admin/devices/${b.id}`, { method: "DELETE", as: admin.email })).status).toBe(204);
    const revokes = (await deviceAudit()).filter((r) => r.action === "revoke");
    expect(revokes).toHaveLength(2);
    const ofA = revokes.find((r) => r.entityId === a.id)!;
    const ofB = revokes.find((r) => r.entityId === b.id)!;
    expect(ofA).toMatchObject({ actorUserId: alice.id, channel: "dev", metadata: { reason: "user" } });
    expect(ofB).toMatchObject({ actorUserId: admin.id, channel: "dev", metadata: { reason: "admin" } });
  });

  it("a sign-out is recorded as the device's user on channel device_session with the device id, once", async () => {
    const d = await enrolledDevice(alice.email);
    const both = d.bothCookies(); // captured before the first sign-out clears the jar
    expect((await d.logout()).status).toBe(204);
    expect((await d.logout({ cookie: both })).status).toBe(204); // the same real tokens again: nothing left to end
    const revokes = (await deviceAudit()).filter((r) => r.action === "revoke");
    expect(revokes).toHaveLength(1);
    expect(revokes[0]).toMatchObject({
      entityId: d.id,
      actorUserId: alice.id,
      channel: "device_session",
      clientId: d.id,
      metadata: { reason: "signed_out" },
    });
  });
});

describe("rate limiter use on refusals", () => {
  it("a valid session never calls the failed-auth limiter", async () => {
    const d = await enrolledDevice(alice.email);
    const failed = countingLimiter();
    expect((await d.me({ env: { DEVICE_AUTH_RATE_LIMITER: failed } })).status).toBe(200);
    expect(failed.calls).toBe(0);
  });
});
