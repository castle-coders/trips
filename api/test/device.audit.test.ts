// Audit records of device sessions (specs/DEVICE_SESSION_TDD.md 6.4, 9; FDD 10 criterion 18).
// The pool runs DEV_MODE, so an enrollment's channel is `dev`. Switch on through the device helpers.
import { eq } from "drizzle-orm";
import { beforeEach, describe, expect, it } from "vitest";
import { deviceSessions } from "../src/db/schema";
import { seedUser, testDb, type SeededUser } from "./helpers";
import { auditRows } from "./helpers/audit";
import {
  DeviceClient,
  deviceRow,
  deviceRowsOf,
  enrolledDevice,
  isoFromNow,
  send,
  updateDeviceRow,
} from "./helpers/device";

const DAY = 24 * 60 * 60_000;
let alice: SeededUser;
let bob: SeededUser;
let admin: SeededUser;
let editor: SeededUser;

const rand = () => crypto.randomUUID().slice(0, 8);
beforeEach(async () => {
  alice = await seedUser(`alice-${rand()}@example.test`, "viewer", { name: "Alice Test" });
  bob = await seedUser(`bob-${rand()}@example.test`, "viewer", { name: "Bob Test" });
  admin = await seedUser(`admin-${rand()}@example.test`, "admin", { name: "Admin Test" });
  editor = await seedUser(`ed-${rand()}@example.test`, "editor", { name: "Ed Test" });
});

const deviceRecords = async (id?: string) =>
  (await auditRows()).filter((r) => r.entityType === "device_session" && (!id || r.entityId === id));
const revokes = async (id: string) => (await deviceRecords(id)).filter((r) => r.action === "revoke");

async function expectSystemRevoke(d: DeviceClient, userId: string, reason: string) {
  const recs = await revokes(d.id);
  expect(recs).toHaveLength(1);
  const r = recs[0];
  expect(r.metadata).toEqual({ reason });
  expect(r.actorUserId).toBe(userId);
  expect(r.channel).toBe("device_session");
  expect(r.clientId).toBe(d.id);
  expect(r.tripId).toBeNull();
  expect((await deviceRow(d.id)).revokedReason).toBe(reason);
}

describe("device_session.create", () => {
  it("one record per enrollment, actor the user, channel dev, exact snapshot keys, no secrets", async () => {
    const d = await enrolledDevice(alice.email);
    const recs = await deviceRecords(d.id);
    expect(recs).toHaveLength(1);
    const r = recs[0];
    expect(r.action).toBe("create");
    expect(r.actorUserId).toBe(alice.id);
    expect(r.channel).toBe("dev");
    expect(r.tripId).toBeNull();
    const row = await deviceRow(d.id);
    expect(r.entityLabel).toBe(row.label);
    expect(Object.keys(r.after as object).sort()).toEqual(["id", "label", "lastSeenAt", "userId"]);
    const dump = JSON.stringify(r);
    for (const secret of [d.session()!, d.deviceToken()!, row.tokenHash, row.sessionHash]) {
      expect(dump).not.toContain(secret);
    }
    await enrolledDevice(alice.email);
    expect((await auditRows()).filter((x) => x.entityType === "device_session" && x.action === "create")).toHaveLength(2);
  });
});

describe("device_session.revoke reasons", () => {
  it("signed_out: logout records the device's user on channel device_session with the device id", async () => {
    const d = await enrolledDevice(alice.email);
    expect((await d.logout()).status).toBe(204);
    await expectSystemRevoke(d, alice.id, "signed_out");
  });

  it("user: DELETE /auth/me/devices records the caller on the caller's channel", async () => {
    const d = await enrolledDevice(alice.email);
    expect((await send(`/api/auth/me/devices/${d.id}`, { method: "DELETE", as: alice.email })).status).toBe(204);
    const recs = await revokes(d.id);
    expect(recs).toHaveLength(1);
    expect(recs[0].metadata).toEqual({ reason: "user" });
    expect(recs[0].actorUserId).toBe(alice.id);
    expect(recs[0].channel).toBe("dev");
    expect((await deviceRow(d.id)).revokedReason).toBe("user");
  });

  it("admin: DELETE /admin/devices records the admin", async () => {
    const d = await enrolledDevice(alice.email);
    expect((await send(`/api/admin/devices/${d.id}`, { method: "DELETE", as: admin.email })).status).toBe(204);
    const recs = await revokes(d.id);
    expect(recs).toHaveLength(1);
    expect(recs[0].metadata).toEqual({ reason: "admin" });
    expect(recs[0].actorUserId).toBe(admin.id);
    expect(recs[0].channel).toBe("dev");
    expect((await deviceRow(d.id)).revokedReason).toBe("admin");
  });

  it("reuse_detected: a retired previous token ends the device, recorded as the device's user", async () => {
    const d = await enrolledDevice(alice.email);
    const old = d.bothCookies();
    expect((await d.exchange()).status).toBe(200);
    expect((await d.me()).status).toBe(200); // first use retires the previous token
    const res = await d.exchange({ cookie: old });
    expect(res.status).toBe(401);
    await expectSystemRevoke(d, alice.id, "reuse_detected");
  });

  it("idle: an exchange after the idle limit", async () => {
    const d = await enrolledDevice(alice.email);
    await updateDeviceRow(d.id, { lastSeenAt: isoFromNow(-31 * DAY) });
    expect((await d.exchange()).status).toBe(401);
    await expectSystemRevoke(d, alice.id, "idle");
  });

  it("max_age: an exchange after the absolute limit", async () => {
    const d = await enrolledDevice(alice.email);
    expect((await deviceRow(d.id)).maxExpiresAt).not.toBeNull();
    await updateDeviceRow(d.id, { maxExpiresAt: isoFromNow(-1000) });
    expect((await d.exchange()).status).toBe(401);
    await expectSystemRevoke(d, alice.id, "max_age");
  });

  it("limit: the 21st enrollment ends the oldest device", async () => {
    const first = await enrolledDevice(alice.email);
    for (let i = 0; i < 19; i++) await enrolledDevice(alice.email);
    expect((await deviceRowsOf(alice.id)).filter((r) => !r.revokedAt)).toHaveLength(20);
    await enrolledDevice(alice.email);
    await expectSystemRevoke(first, alice.id, "limit");
    expect((await auditRows()).filter((r) => r.action === "revoke" && r.entityType === "device_session")).toHaveLength(1);
  });
});

describe("exactly one record per ending", () => {
  it("logout racing DELETE /auth/me/devices: one record whose reason equals the stored one", async () => {
    for (let round = 0; round < 5; round++) {
      const d = await enrolledDevice(alice.email);
      const [a, b] = await Promise.all([
        d.logout(),
        send(`/api/auth/me/devices/${d.id}`, { method: "DELETE", as: alice.email }),
      ]);
      expect(a.status).toBe(204);
      expect([204, 404]).toContain(b.status);
      const recs = await revokes(d.id);
      expect(recs).toHaveLength(1);
      expect((recs[0].metadata as { reason: string }).reason).toBe((await deviceRow(d.id)).revokedReason);
    }
  });

  it("two racing DELETEs (user and admin): one record matching the stored reason", async () => {
    for (let round = 0; round < 5; round++) {
      const d = await enrolledDevice(alice.email);
      const [a, b] = await Promise.all([
        send(`/api/auth/me/devices/${d.id}`, { method: "DELETE", as: alice.email }),
        send(`/api/admin/devices/${d.id}`, { method: "DELETE", as: admin.email }),
      ]);
      expect([a.status, b.status].filter((s) => s === 204).length).toBeGreaterThanOrEqual(1);
      const recs = await revokes(d.id);
      expect(recs).toHaveLength(1);
      expect((recs[0].metadata as { reason: string }).reason).toBe((await deviceRow(d.id)).revokedReason);
    }
  });

  it("two racing user DELETEs: one record", async () => {
    for (let round = 0; round < 3; round++) {
      const d = await enrolledDevice(alice.email);
      await Promise.all([
        send(`/api/auth/me/devices/${d.id}`, { method: "DELETE", as: alice.email }),
        send(`/api/auth/me/devices/${d.id}`, { method: "DELETE", as: alice.email }),
      ]);
      expect(await revokes(d.id)).toHaveLength(1);
    }
  });
});

describe("a row revoked without a record (the operator statement, F8)", () => {
  it("a later logout writes no record", async () => {
    const d = await enrolledDevice(alice.email);
    await updateDeviceRow(d.id, { revokedAt: new Date().toISOString(), revokedReason: "admin" });
    await d.logout();
    expect(await revokes(d.id)).toHaveLength(0);
    expect((await deviceRow(d.id)).revokedReason).toBe("admin");
  });

  it("a later DELETE answers 404 and writes no record", async () => {
    const d = await enrolledDevice(alice.email);
    await updateDeviceRow(d.id, { revokedAt: new Date().toISOString(), revokedReason: "admin" });
    const res = await send(`/api/auth/me/devices/${d.id}`, { method: "DELETE", as: alice.email });
    expect(res.status).toBe(404);
    const res2 = await send(`/api/admin/devices/${d.id}`, { method: "DELETE", as: admin.email });
    expect(res2.status).toBe(404);
    expect(await revokes(d.id)).toHaveLength(0);
  });
});

describe("trip writes through a device", () => {
  it("create and update carry channel device_session, clientId the device id, actor the user", async () => {
    const d = await enrolledDevice(editor.email);
    const created = await d.post("/api/device/trips", { name: "Device Trip" });
    expect(created.status).toBe(201);
    const trip = (await created.json()) as { id: string };
    expect((await d.put(`/api/device/trips/${trip.id}`, { name: "Renamed By Device" })).status).toBe(200);
    const recs = (await auditRows()).filter((r) => r.entityType === "trip" && r.entityId === trip.id);
    expect(recs.map((r) => r.action)).toEqual(["create", "update"]);
    for (const r of recs) {
      expect(r.channel).toBe("device_session");
      expect(r.clientId).toBe(d.id);
      expect(r.actorUserId).toBe(editor.id);
    }
  });
});

describe("exchanges are not events", () => {
  it("an exchange writes no audit row", async () => {
    const d = await enrolledDevice(alice.email);
    const before = (await auditRows()).length;
    expect((await d.exchange()).status).toBe(200);
    expect((await d.exchange()).status).toBe(200);
    expect((await auditRows()).length).toBe(before);
  });
});

describe("user deletion", () => {
  it("cascades the device rows and writes no device_session.revoke; user.delete stands for it", async () => {
    const d = await enrolledDevice(bob.email);
    const res = await send(`/api/admin/users/${bob.id}`, { method: "DELETE", as: admin.email });
    expect(res.status).toBe(204);
    expect(await testDb().select().from(deviceSessions).where(eq(deviceSessions.userId, bob.id))).toHaveLength(0);
    expect(await revokes(d.id)).toHaveLength(0);
    expect((await auditRows()).some((r) => r.entityType === "user" && r.action === "delete" && r.entityId === bob.id)).toBe(true);
  });
});

describe("admin audit read", () => {
  it("?channel=device_session returns the device-channel events only", async () => {
    const d = await enrolledDevice(alice.email);
    await d.logout();
    const e = await enrolledDevice(editor.email);
    expect((await e.post("/api/device/trips", { name: "Seen Trip" })).status).toBe(201);
    const res = await send("/api/admin/audit?channel=device_session&limit=200", { as: admin.email });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { events: { channel: string; entityType: string; entityId: string; action: string }[] };
    expect(body.events.length).toBeGreaterThanOrEqual(2);
    expect(body.events.every((x) => x.channel === "device_session")).toBe(true);
    expect(body.events.some((x) => x.entityType === "device_session" && x.action === "revoke" && x.entityId === d.id)).toBe(true);
    expect(body.events.some((x) => x.entityType === "trip" && x.action === "create")).toBe(true);
    expect(body.events.some((x) => x.action === "create" && x.entityType === "device_session")).toBe(false);
  });
});

describe("revoke records carry the exact before snapshot (correctness review finding 4)", () => {
  for (const [label, path, who, reason] of [
    ["user", (id: string) => `/api/auth/me/devices/${id}`, () => alice.email, "user"],
    ["admin", (id: string) => `/api/admin/devices/${id}`, () => admin.email, "admin"],
  ] as const) {
    it(`reason ${label}: before is exactly { id, userId, label, lastSeenAt }`, async () => {
      const d = await enrolledDevice(alice.email);
      const row = await deviceRow(d.id);
      expect((await send(path(d.id), { method: "DELETE", as: who() })).status).toBe(204);
      const [rec] = await revokes(d.id);
      expect(rec.metadata).toEqual({ reason });
      expect(rec.before).toEqual({ id: d.id, userId: alice.id, label: row.label, lastSeenAt: row.lastSeenAt });
    });
  }
});
