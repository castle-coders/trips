// services/deviceSessions.ts against real D1. Called directly (no HTTP).
// Spec: specs/DEVICE_SESSION_TDD.md sections 2, 6, 9, 12 (and the dated amendments);
// specs/DEVICE_SESSION_FDD.md section 10.
import { eq } from "drizzle-orm";
import { beforeEach, describe, expect, it } from "vitest";
import type { Actor as DbActor, Env } from "../src/db";
import { auditEvents, deviceSessions, users } from "../src/db/schema";
import { auditInsertIfRevoked } from "../src/services/audit";
import {
  MAX_DEVICES_PER_USER,
  PURGE_AFTER_MS,
  SIGN_IN_AGAIN_MESSAGE,
  TOUCH_INTERVAL_MS,
  authenticateSession,
  deviceLabel,
  deviceSessionConfig,
  endByCredentials,
  enrollDevice,
  exchangeDeviceToken,
  listAllDevices,
  listDevices,
  newToken,
  revokeDevice,
  sha256Hex,
  type DeviceSessionConfig,
} from "../src/services/deviceSessions";
import { expectServiceError, seedRoleWorld, testDb, type RoleWorld } from "./helpers";
import { auditRows, toActor } from "./helpers/audit";
import { dbAfterFirstSelect } from "./helpers/device";

const LOGIN_AFTER_ALL = "2099-01-01T00:00:00.000Z"; // an Access login newer than any revocation in these tests: the H2 rule never refuses
const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
const T0 = new Date("2031-06-01T12:00:00.000Z");
const at = (base: Date, ms: number) => new Date(base.getTime() + ms);

const CFG: DeviceSessionConfig = { sessionTtlMs: 24 * HOUR, idleMs: 30 * DAY, maxAgeMs: 180 * DAY };
const CFG_NO_MAX: DeviceSessionConfig = { ...CFG, maxAgeMs: null };

let w: RoleWorld;
const db = () => testDb();
const owner = (overrides: Partial<Pick<DbActor, "channel" | "clientId" | "clientName" | "requestId">> = {}) =>
  toActor(w.users.owner, overrides);
const admin = (overrides: Partial<Pick<DbActor, "channel" | "clientId" | "clientName" | "requestId">> = {}) =>
  toActor(w.users.admin, overrides);

beforeEach(async () => {
  w = await seedRoleWorld();
});

async function row(id: string) {
  const r = (await db().select().from(deviceSessions).where(eq(deviceSessions.id, id)))[0];
  if (!r) throw new Error("no such device row");
  return r;
}
async function rowOrNull(id: string) {
  return (await db().select().from(deviceSessions).where(eq(deviceSessions.id, id)))[0] ?? null;
}
const revokeRecords = async (deviceId?: string) =>
  (await auditRows()).filter(
    (e) => e.entityType === "device_session" && e.action === "revoke" && (!deviceId || e.entityId === deviceId)
  );

/** A fully formed device row inserted directly, for states the service cannot produce quickly. */
async function insertRow(userId: string, o: Partial<typeof deviceSessions.$inferInsert> = {}) {
  const id = o.id ?? crypto.randomUUID();
  await db()
    .insert(deviceSessions)
    .values({
      id,
      userId,
      label: "Test device, Browser",
      tokenHash: await sha256Hex(newToken()),
      sessionHash: await sha256Hex(newToken()),
      sessionExpiresAt: at(T0, DAY).toISOString(),
      createdAt: T0.toISOString(),
      lastSeenAt: T0.toISOString(),
      ...o,
    });
  return id;
}

describe("deviceSessionConfig", () => {
  const cfgOf = (vars: Record<string, string | undefined>) =>
    deviceSessionConfig({ DEVICE_SESSIONS: "on", ...vars } as unknown as Env["Bindings"]);

  it("is off unless DEVICE_SESSIONS is exactly 'on'", () => {
    for (const v of ["On", " on", "on ", "true", "1", "", "off", undefined]) {
      expect(deviceSessionConfig({ DEVICE_SESSIONS: v } as unknown as Env["Bindings"])).toBeNull();
    }
    expect(cfgOf({})).toEqual({ sessionTtlMs: 24 * HOUR, idleMs: 30 * DAY, maxAgeMs: 180 * DAY });
  });

  it("session TTL accepts 1 and 168 hours and falls back to 24 hours outside them", () => {
    expect(cfgOf({ DEVICE_SESSION_TTL_HOURS: "1" })?.sessionTtlMs).toBe(HOUR);
    expect(cfgOf({ DEVICE_SESSION_TTL_HOURS: "168" })?.sessionTtlMs).toBe(168 * HOUR);
    expect(cfgOf({ DEVICE_SESSION_TTL_HOURS: "0" })?.sessionTtlMs).toBe(24 * HOUR);
    expect(cfgOf({ DEVICE_SESSION_TTL_HOURS: "169" })?.sessionTtlMs).toBe(24 * HOUR);
  });

  it("idle limit accepts 1 and 365 days and falls back to 30 days outside them", () => {
    expect(cfgOf({ DEVICE_IDLE_DAYS: "1" })?.idleMs).toBe(DAY);
    expect(cfgOf({ DEVICE_IDLE_DAYS: "365" })?.idleMs).toBe(365 * DAY);
    expect(cfgOf({ DEVICE_IDLE_DAYS: "0" })?.idleMs).toBe(30 * DAY);
    expect(cfgOf({ DEVICE_IDLE_DAYS: "366" })?.idleMs).toBe(30 * DAY);
  });

  it("absolute limit accepts 0 (off) and 3650 days and falls back to 180 days past that", () => {
    expect(cfgOf({ DEVICE_MAX_AGE_DAYS: "0" })?.maxAgeMs).toBeNull();
    expect(cfgOf({ DEVICE_MAX_AGE_DAYS: "1" })?.maxAgeMs).toBe(DAY);
    expect(cfgOf({ DEVICE_MAX_AGE_DAYS: "3650" })?.maxAgeMs).toBe(3650 * DAY);
    expect(cfgOf({ DEVICE_MAX_AGE_DAYS: "3651" })?.maxAgeMs).toBe(180 * DAY);
  });

  it("blank, fractional, negative, huge and non-numeric values fall back to the defaults", () => {
    for (const v of ["", " ", "1.5", "-1", "9999", "abc"]) {
      expect(
        cfgOf({ DEVICE_SESSION_TTL_HOURS: v, DEVICE_IDLE_DAYS: v, DEVICE_MAX_AGE_DAYS: v === "9999" ? "99999" : v })
      ).toEqual({ sessionTtlMs: 24 * HOUR, idleMs: 30 * DAY, maxAgeMs: 180 * DAY });
    }
  });
});

describe("deviceLabel", () => {
  const cases: Array<[string, string]> = [
    ["Mozilla/5.0 (iPhone; CPU iPhone OS 17_4 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.4 Mobile/15E148 Safari/604.1", "iPhone, Safari"],
    ["Mozilla/5.0 (iPhone; CPU iPhone OS 17_4 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) CriOS/124.0.6367.88 Mobile/15E148 Safari/604.1", "iPhone, Chrome"],
    ["Mozilla/5.0 (iPad; CPU OS 17_4 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.4 Mobile/15E148 Safari/604.1", "iPad, Safari"],
    ["Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Mobile Safari/537.36", "Android, Chrome"],
    ["Mozilla/5.0 (Android 14; Mobile; rv:125.0) Gecko/125.0 Firefox/125.0", "Android, Firefox"],
    ["Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.4 Safari/605.1.15", "Mac, Safari"],
    ["Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36", "Mac, Chrome"],
    ["Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36 Edg/124.0.0.0", "Mac, Edge"],
    ["Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36 Edg/124.0.0.0", "Windows, Edge"],
    ["Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:125.0) Gecko/20100101 Firefox/125.0", "Windows, Firefox"],
    ["Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36", "Linux, Chrome"],
  ];
  for (const [ua, label] of cases) {
    it(`labels ${label}`, () => expect(deviceLabel(ua)).toBe(label));
  }
  it("labels a null or empty header as 'Unknown device, Browser'", () => {
    expect(deviceLabel(null)).toBe("Unknown device, Browser");
    expect(deviceLabel("")).toBe("Unknown device, Browser");
  });
});

describe("enrollDevice", () => {
  it("stores only SHA-256 hashes: neither token appears in any column of device_sessions or audit_events", async () => {
    const c = await enrollDevice(db(), owner(), "UA", CFG, T0, LOGIN_AFTER_ALL);
    const r = await row(c.deviceId);
    expect(r.tokenHash).toBe(await sha256Hex(c.deviceToken));
    expect(r.sessionHash).toBe(await sha256Hex(c.sessionToken));
    expect(c.deviceToken).not.toBe(c.sessionToken);
    const dump = JSON.stringify([await db().select().from(deviceSessions), await auditRows()]);
    expect(dump).not.toContain(c.deviceToken);
    expect(dump).not.toContain(c.sessionToken);
    const auditDump = JSON.stringify(await auditRows());
    expect(auditDump).not.toContain(r.tokenHash);
    expect(auditDump).not.toContain(r.sessionHash);
  });

  it("sets the label from the user agent, the times from now and the config, and no previous token", async () => {
    const ua = "Mozilla/5.0 (iPhone; CPU iPhone OS 17_4 like Mac OS X) AppleWebKit/605.1.15 Version/17.4 Mobile/15E148 Safari/604.1";
    const c = await enrollDevice(db(), owner(), ua, CFG, T0, LOGIN_AFTER_ALL);
    const r = await row(c.deviceId);
    expect(r.label).toBe("iPhone, Safari");
    expect(r.userId).toBe(w.users.owner.id);
    expect(r.createdAt).toBe(T0.toISOString());
    expect(r.lastSeenAt).toBe(T0.toISOString());
    expect(r.sessionExpiresAt).toBe(at(T0, CFG.sessionTtlMs).toISOString());
    expect(c.sessionExpiresAt).toBe(r.sessionExpiresAt);
    expect(r.maxExpiresAt).toBe(at(T0, 180 * DAY).toISOString());
    expect(r.prevTokenHash).toBeNull();
    expect(r.prevTokenRetired).toBe(false);
    expect(r.revokedAt).toBeNull();
  });

  it("leaves maxExpiresAt null when the absolute limit is off", async () => {
    const c = await enrollDevice(db(), owner(), null, CFG_NO_MAX, T0, LOGIN_AFTER_ALL);
    expect((await row(c.deviceId)).maxExpiresAt).toBeNull();
  });

  it("writes one create audit record by the enrolling user on channel web", async () => {
    const c = await enrollDevice(db(), owner({ requestId: "ray-1" }), "UA", CFG, T0, LOGIN_AFTER_ALL);
    const recs = (await auditRows()).filter((e) => e.entityType === "device_session");
    expect(recs).toHaveLength(1);
    expect(recs[0]).toMatchObject({
      action: "create",
      entityId: c.deviceId,
      channel: "web",
      actorUserId: w.users.owner.id,
      tripId: null,
    });
  });

  it("allows the dev channel and records it", async () => {
    await enrollDevice(db(), owner({ channel: "dev" }), "UA", CFG, T0, LOGIN_AFTER_ALL);
    const recs = (await auditRows()).filter((e) => e.entityType === "device_session");
    expect(recs[0].channel).toBe("dev");
  });

  it("refuses a service_token actor and a device_session actor with forbidden, writing nothing", async () => {
    await expectServiceError(enrollDevice(db(), owner({ channel: "service_token" }), "UA", CFG, T0, LOGIN_AFTER_ALL), "forbidden");
    await expectServiceError(
      enrollDevice(db(), owner({ channel: "device_session", clientId: crypto.randomUUID() }), "UA", CFG, T0, LOGIN_AFTER_ALL),
      "forbidden"
    );
    expect(await db().select().from(deviceSessions)).toHaveLength(0);
    expect((await auditRows()).filter((e) => e.entityType === "device_session")).toHaveLength(0);
  });

  it("at the limit of 20 the 21st enrollment revokes the oldest-lastSeenAt device with reason limit and one audit record", async () => {
    const ids: string[] = [];
    // Enrolled out of order of creation so that "oldest lastSeenAt" is not "first inserted".
    const offsets = [...Array(MAX_DEVICES_PER_USER).keys()].map((i) => (i + 7) % MAX_DEVICES_PER_USER);
    for (const i of offsets) ids.push((await enrollDevice(db(), owner(), "UA", CFG, at(T0, i * MIN), LOGIN_AFTER_ALL)).deviceId);
    const oldest = ids[offsets.indexOf(0)];
    const c = await enrollDevice(db(), owner({ requestId: "ray-limit" }), "UA", CFG, at(T0, HOUR), LOGIN_AFTER_ALL);
    const r = await row(oldest);
    expect(r.revokedReason).toBe("limit");
    expect(r.revokedAt).toBe(at(T0, HOUR).toISOString());
    for (const id of ids.filter((i) => i !== oldest)) expect((await row(id)).revokedAt).toBeNull();
    expect((await row(c.deviceId)).revokedAt).toBeNull();
    const recs = await revokeRecords();
    expect(recs).toHaveLength(1);
    expect(recs[0]).toMatchObject({
      entityId: oldest,
      channel: "device_session",
      clientId: oldest,
      actorUserId: w.users.owner.id,
      metadata: { reason: "limit" },
    });
  });

  it("does not count another user's devices or revoked or expired ones toward the limit", async () => {
    for (let i = 0; i < MAX_DEVICES_PER_USER; i++) await enrollDevice(db(), admin(), "UA", CFG, at(T0, i * MIN), LOGIN_AFTER_ALL);
    for (let i = 0; i < MAX_DEVICES_PER_USER - 1; i++) await enrollDevice(db(), owner(), "UA", CFG, at(T0, i * MIN), LOGIN_AFTER_ALL);
    await enrollDevice(db(), owner(), "UA", CFG, at(T0, HOUR), LOGIN_AFTER_ALL);
    expect(await revokeRecords()).toHaveLength(0);
  });

  it("purges a revoked row at exactly PURGE_AFTER_MS old (kept) and one ms more (deleted)", async () => {
    const now = at(T0, 200 * DAY);
    const kept = await insertRow(w.users.owner.id, {
      lastSeenAt: now.toISOString(),
      revokedAt: at(now, -PURGE_AFTER_MS).toISOString(),
      revokedReason: "user",
    });
    const gone = await insertRow(w.users.owner.id, {
      lastSeenAt: now.toISOString(),
      revokedAt: at(now, -PURGE_AFTER_MS - 1).toISOString(),
      revokedReason: "user",
    });
    const other = await insertRow(w.users.admin.id, {
      lastSeenAt: now.toISOString(),
      revokedAt: at(now, -PURGE_AFTER_MS - 1).toISOString(),
      revokedReason: "user",
    });
    await enrollDevice(db(), owner(), "UA", CFG, now, LOGIN_AFTER_ALL);
    expect(await rowOrNull(kept)).not.toBeNull();
    expect(await rowOrNull(gone)).toBeNull();
    expect(await rowOrNull(other)).not.toBeNull(); // only the enrolling user's rows are purged
  });

  it("purges an idle-expired row at exactly PURGE_AFTER_MS past its expiry (kept) and one ms more (deleted)", async () => {
    const now = at(T0, 400 * DAY);
    const kept = await insertRow(w.users.owner.id, { lastSeenAt: at(now, -PURGE_AFTER_MS - CFG.idleMs).toISOString() });
    const gone = await insertRow(w.users.owner.id, { lastSeenAt: at(now, -PURGE_AFTER_MS - CFG.idleMs - 1).toISOString() });
    await enrollDevice(db(), owner(), "UA", CFG, now, LOGIN_AFTER_ALL);
    expect(await rowOrNull(kept)).not.toBeNull();
    expect(await rowOrNull(gone)).toBeNull();
  });

  it("purges an absolute-limit-expired row at exactly PURGE_AFTER_MS past its expiry (kept) and one ms more (deleted)", async () => {
    const now = at(T0, 400 * DAY);
    const kept = await insertRow(w.users.owner.id, {
      lastSeenAt: now.toISOString(),
      maxExpiresAt: at(now, -PURGE_AFTER_MS).toISOString(),
    });
    const gone = await insertRow(w.users.owner.id, {
      lastSeenAt: now.toISOString(),
      maxExpiresAt: at(now, -PURGE_AFTER_MS - 1).toISOString(),
    });
    await enrollDevice(db(), owner(), "UA", CFG, now, LOGIN_AFTER_ALL);
    expect(await rowOrNull(kept)).not.toBeNull();
    expect(await rowOrNull(gone)).toBeNull();
  });
});

describe("exchangeDeviceToken", () => {
  it("rotation A: the current token yields a new pair; the old token becomes the unretired previous token; the old session dies", async () => {
    const c0 = await enrollDevice(db(), owner(), "UA", CFG, T0, LOGIN_AFTER_ALL);
    const t1 = at(T0, HOUR);
    const res = await exchangeDeviceToken(db(), c0.deviceToken, CFG, t1, "ray-x");
    if (!res.ok) throw new Error("expected ok");
    const c1 = res.credentials;
    expect(c1.deviceId).toBe(c0.deviceId);
    expect(c1.deviceToken).not.toBe(c0.deviceToken);
    expect(c1.sessionToken).not.toBe(c0.sessionToken);
    expect(c1.sessionExpiresAt).toBe(at(t1, CFG.sessionTtlMs).toISOString());
    const r = await row(c0.deviceId);
    expect(r.tokenHash).toBe(await sha256Hex(c1.deviceToken));
    expect(r.prevTokenHash).toBe(await sha256Hex(c0.deviceToken));
    expect(r.prevTokenRetired).toBe(false);
    expect(r.sessionHash).toBe(await sha256Hex(c1.sessionToken));
    expect(r.lastSeenAt).toBe(t1.toISOString());
    expect(await authenticateSession(db(), c0.sessionToken, CFG, t1, null)).toBeNull();
    expect(await authenticateSession(db(), c1.sessionToken, CFG, t1, null)).not.toBeNull();
    expect(await revokeRecords()).toHaveLength(0); // exchanges are not events
  });

  it("rotation B: the previous token before retirement gives a fresh pair and leaves the previous hash as it was", async () => {
    const c0 = await enrollDevice(db(), owner(), "UA", CFG, T0, LOGIN_AFTER_ALL);
    const a = await exchangeDeviceToken(db(), c0.deviceToken, CFG, at(T0, HOUR), null);
    if (!a.ok) throw new Error("expected ok");
    const prevBefore = (await row(c0.deviceId)).prevTokenHash;
    const b = await exchangeDeviceToken(db(), c0.deviceToken, CFG, at(T0, 2 * HOUR), null);
    if (!b.ok) throw new Error("expected ok");
    expect(b.credentials.deviceToken).not.toBe(a.credentials.deviceToken);
    const r = await row(c0.deviceId);
    expect(r.tokenHash).toBe(await sha256Hex(b.credentials.deviceToken));
    expect(r.prevTokenHash).toBe(prevBefore);
    expect(r.prevTokenRetired).toBe(false);
    expect(await authenticateSession(db(), a.credentials.sessionToken, CFG, at(T0, 2 * HOUR), null)).toBeNull();
    expect(await authenticateSession(db(), b.credentials.sessionToken, CFG, at(T0, 2 * HOUR), null)).not.toBeNull();
  });

  it("the previous token after its retirement is reuse: the device is revoked with reuse_detected and the answer is invalid", async () => {
    const c0 = await enrollDevice(db(), owner(), "UA", CFG, T0, LOGIN_AFTER_ALL);
    const a = await exchangeDeviceToken(db(), c0.deviceToken, CFG, at(T0, HOUR), null);
    if (!a.ok) throw new Error("expected ok");
    // First use of the new session retires the previous token.
    await authenticateSession(db(), a.credentials.sessionToken, CFG, at(T0, HOUR + MIN), null);
    expect((await row(c0.deviceId)).prevTokenRetired).toBe(true);
    const now = at(T0, 2 * HOUR);
    expect(await exchangeDeviceToken(db(), c0.deviceToken, CFG, now, "ray-reuse")).toEqual({ ok: false, reason: "invalid" });
    const r = await row(c0.deviceId);
    expect(r.revokedReason).toBe("reuse_detected");
    expect(r.revokedAt).toBe(now.toISOString());
    // The thief's rotation and the owner's current token both stop working.
    expect(await exchangeDeviceToken(db(), a.credentials.deviceToken, CFG, now, null)).toEqual({ ok: false, reason: "invalid" });
    const recs = await revokeRecords(c0.deviceId);
    expect(recs).toHaveLength(1);
    expect(recs[0]).toMatchObject({
      channel: "device_session",
      clientId: c0.deviceId,
      actorUserId: w.users.owner.id,
      requestId: "ray-reuse",
      metadata: { reason: "reuse_detected" },
    });
  });

  it("idle at 29 days is ok and moves the idle expiry to 30 days from now", async () => {
    const c = await enrollDevice(db(), owner(), "UA", CFG, T0, LOGIN_AFTER_ALL);
    const now = at(T0, 29 * DAY);
    const res = await exchangeDeviceToken(db(), c.deviceToken, CFG, now, null);
    expect(res.ok).toBe(true);
    const [v] = await listDevices(db(), w.users.owner.id, null, CFG, now);
    expect(v.expiresAt).toBe(at(now, 30 * DAY).toISOString());
  });

  it("idle exactly at the limit is invalid and revokes with reason idle", async () => {
    const c = await enrollDevice(db(), owner(), "UA", CFG, T0, LOGIN_AFTER_ALL);
    const now = at(T0, 30 * DAY);
    expect(await exchangeDeviceToken(db(), c.deviceToken, CFG, now, null)).toEqual({ ok: false, reason: "invalid" });
    expect((await row(c.deviceId)).revokedReason).toBe("idle");
    expect((await revokeRecords(c.deviceId))[0].metadata).toEqual({ reason: "idle" });
  });

  it("idle one ms before the limit is still ok", async () => {
    const c = await enrollDevice(db(), owner(), "UA", CFG, T0, LOGIN_AFTER_ALL);
    expect((await exchangeDeviceToken(db(), c.deviceToken, CFG, at(T0, 30 * DAY - 1), null)).ok).toBe(true);
  });

  it("idle at 31 days is invalid and revokes with reason idle", async () => {
    const c = await enrollDevice(db(), owner(), "UA", CFG, T0, LOGIN_AFTER_ALL);
    expect(await exchangeDeviceToken(db(), c.deviceToken, CFG, at(T0, 31 * DAY), null)).toEqual({ ok: false, reason: "invalid" });
    expect((await row(c.deviceId)).revokedReason).toBe("idle");
  });

  it("absolute limit on: past it is max_age even for a device used the minute before; exactly at it is also expired", async () => {
    const c = await enrollDevice(db(), owner(), "UA", CFG, T0, LOGIN_AFTER_ALL);
    // Keep the device active by exchanging every 29 days until just before the limit.
    let token = c.deviceToken;
    for (let d = 29; d < 180; d += 29) {
      const res = await exchangeDeviceToken(db(), token, CFG, at(T0, d * DAY), null);
      if (!res.ok) throw new Error("expected ok at day " + d);
      token = res.credentials.deviceToken;
    }
    const now = at(T0, 180 * DAY);
    expect((await row(c.deviceId)).lastSeenAt).toBe(at(T0, 174 * DAY).toISOString());
    expect(await exchangeDeviceToken(db(), token, CFG, now, null)).toEqual({ ok: false, reason: "invalid" });
    expect((await row(c.deviceId)).revokedReason).toBe("max_age");
  });

  it("absolute limit on: one ms before maxExpiresAt is ok", async () => {
    const c = await enrollDevice(db(), owner(), "UA", CFG, T0, LOGIN_AFTER_ALL);
    await db().update(deviceSessions).set({ lastSeenAt: at(T0, 179 * DAY).toISOString() }).where(eq(deviceSessions.id, c.deviceId));
    expect((await exchangeDeviceToken(db(), c.deviceToken, CFG, at(T0, 180 * DAY - 1), null)).ok).toBe(true);
  });

  it("absolute limit off (maxAgeMs null): a device older than 180 days that is not idle is ok", async () => {
    const c = await enrollDevice(db(), owner(), "UA", CFG_NO_MAX, T0, LOGIN_AFTER_ALL);
    await db().update(deviceSessions).set({ lastSeenAt: at(T0, 399 * DAY).toISOString() }).where(eq(deviceSessions.id, c.deviceId));
    expect((await exchangeDeviceToken(db(), c.deviceToken, CFG_NO_MAX, at(T0, 400 * DAY), null)).ok).toBe(true);
  });

  it("when both limits are passed the reason is idle", async () => {
    const c = await enrollDevice(db(), owner(), "UA", CFG, T0, LOGIN_AFTER_ALL);
    expect(await exchangeDeviceToken(db(), c.deviceToken, CFG, at(T0, 400 * DAY), null)).toEqual({ ok: false, reason: "invalid" });
    expect((await row(c.deviceId)).revokedReason).toBe("idle");
  });

  it("a retired previous token is reuse even when the device is also expired (reuse is checked before expiry)", async () => {
    const c0 = await enrollDevice(db(), owner(), "UA", CFG, T0, LOGIN_AFTER_ALL);
    const a = await exchangeDeviceToken(db(), c0.deviceToken, CFG, at(T0, HOUR), null);
    if (!a.ok) throw new Error("expected ok");
    await authenticateSession(db(), a.credentials.sessionToken, CFG, at(T0, HOUR + MIN), null);
    await exchangeDeviceToken(db(), c0.deviceToken, CFG, at(T0, 100 * DAY), null);
    expect((await row(c0.deviceId)).revokedReason).toBe("reuse_detected");
  });

  it("a revoked row is invalid and writes no further audit record", async () => {
    const c = await enrollDevice(db(), owner(), "UA", CFG, T0, LOGIN_AFTER_ALL);
    await revokeDevice(db(), owner(), c.deviceId, "self", at(T0, MIN));
    expect(await exchangeDeviceToken(db(), c.deviceToken, CFG, at(T0, 2 * MIN), null)).toEqual({ ok: false, reason: "invalid" });
    expect(await revokeRecords(c.deviceId)).toHaveLength(1);
  });

  it("an unknown token is invalid and changes nothing", async () => {
    await enrollDevice(db(), owner(), "UA", CFG, T0, LOGIN_AFTER_ALL);
    const before = JSON.stringify(await db().select().from(deviceSessions));
    expect(await exchangeDeviceToken(db(), newToken(), CFG, at(T0, MIN), null)).toEqual({ ok: false, reason: "invalid" });
    expect(JSON.stringify(await db().select().from(deviceSessions))).toBe(before);
  });

  it("two exchanges with the same token racing: both are never issued the same pair, and at most one rotation A happens", async () => {
    // The loser either sees the row after the winner (and takes rotation B with the winner's
    // token as its previous one, giving a second valid pair) or loses the conditional UPDATE and
    // gets conflict. TDD 6.2: conflict when the row changed in between. Exactly one conflict is
    // the contract when both read before either writes, so run enough rounds to see it, and in
    // every round assert that no result is anything but ok/conflict and that at least one is ok.
    let conflicts = 0;
    for (let i = 0; i < 8; i++) {
      const c = await enrollDevice(db(), owner(), "UA", CFG, T0, LOGIN_AFTER_ALL);
      const [x, y] = await Promise.all([
        exchangeDeviceToken(db(), c.deviceToken, CFG, at(T0, HOUR), null),
        exchangeDeviceToken(db(), c.deviceToken, CFG, at(T0, HOUR), null),
      ]);
      const oks = [x, y].filter((r) => r.ok);
      const bad = [x, y].filter((r) => !r.ok);
      expect(oks.length).toBeGreaterThanOrEqual(1);
      for (const b of bad) expect(b).toEqual({ ok: false, reason: "conflict" });
      conflicts += bad.length;
      // Rotation A ran at most once: the stored previous token is always the one presented, never
      // the first winner's new token (that would be a second rotation A).
      expect((await row(c.deviceId)).prevTokenHash).toBe(await sha256Hex(c.deviceToken));
      if (oks.length === 2) {
        const [p, q] = oks.map((r) => (r.ok ? r.credentials : null));
        expect(p!.deviceToken).not.toBe(q!.deviceToken);
      }
    }
    expect(conflicts).toBeGreaterThan(0);
  });

  it("a conflict issues nothing: the stored hashes belong to the winner only", async () => {
    const c = await enrollDevice(db(), owner(), "UA", CFG, T0, LOGIN_AFTER_ALL);
    const results = await Promise.all([
      exchangeDeviceToken(db(), c.deviceToken, CFG, at(T0, HOUR), null),
      exchangeDeviceToken(db(), c.deviceToken, CFG, at(T0, HOUR), null),
    ]);
    const r = await row(c.deviceId);
    const oks = results.filter((x) => x.ok);
    expect(oks.length).toBeGreaterThanOrEqual(1);
    // Exactly one ok result's device token is the stored current one, and so is its session token.
    const matches = await Promise.all(
      oks.map(async (x) =>
        x.ok ? (await sha256Hex(x.credentials.deviceToken)) === r.tokenHash && (await sha256Hex(x.credentials.sessionToken)) === r.sessionHash : false
      )
    );
    expect(matches.filter(Boolean)).toHaveLength(1);
  });

  it("a rotation B whose previous token was retired in between is a conflict and stores no new pair (6.2, M6)", async () => {
    const c = await enrollDevice(db(), owner(), "UA", CFG, T0, LOGIN_AFTER_ALL);
    const a = await exchangeDeviceToken(db(), c.deviceToken, CFG, at(T0, MIN), null); // rotation A
    if (!a.ok) throw new Error("rotation A failed");
    const before = await row(c.deviceId);
    expect(before.prevTokenRetired).toBe(false);
    // B reads the row with the previous token not yet retired; then the new session is used, which retires it.
    const hooked = dbAfterFirstSelect(db(), async () => {
      expect(await authenticateSession(db(), a.credentials.sessionToken, CFG, at(T0, 2 * MIN), null)).not.toBeNull();
    });
    const res = await exchangeDeviceToken(hooked, c.deviceToken, CFG, at(T0, 3 * MIN), null);
    expect(res).toEqual({ ok: false, reason: "conflict" });
    const after = await row(c.deviceId);
    expect(after.prevTokenRetired).toBe(true);
    expect(after.tokenHash).toBe(before.tokenHash);
    expect(after.sessionHash).toBe(before.sessionHash);
    expect(await sha256Hex(a.credentials.deviceToken)).toBe(after.tokenHash);
  });
});

describe("races between a read and a write", () => {
  it("a touch never retires the previous token of an exchange that rotated in between (6.3, M6)", async () => {
    const c = await enrollDevice(db(), owner(), "UA", CFG, T0, LOGIN_AFTER_ALL);
    // Stale, so the touch will run.
    await db().update(deviceSessions).set({ lastSeenAt: T0.toISOString() }).where(eq(deviceSessions.id, c.deviceId));
    const now = at(T0, 2 * HOUR);
    const hooked = dbAfterFirstSelect(db(), async () => {
      const x = await exchangeDeviceToken(db(), c.deviceToken, CFG, now, null); // rotation A
      expect(x.ok).toBe(true);
    });
    expect(await authenticateSession(hooked, c.sessionToken, CFG, now, null)).not.toBeNull();
    const r = await row(c.deviceId);
    expect(r.prevTokenHash).toBe(await sha256Hex(c.deviceToken));
    expect(r.prevTokenRetired).toBe(false);
  });

  it("revokeDevice that loses the race to a revocation with another time and reason is not_found with no record (6.4, F8)", async () => {
    const c = await enrollDevice(db(), owner(), "UA", CFG, T0, LOGIN_AFTER_ALL);
    const hooked = dbAfterFirstSelect(db(), async () => {
      await db()
        .update(deviceSessions)
        .set({ revokedAt: at(T0, HOUR).toISOString(), revokedReason: "idle" })
        .where(eq(deviceSessions.id, c.deviceId));
    });
    await expectServiceError(revokeDevice(hooked, owner(), c.deviceId, "self", at(T0, 2 * HOUR)), "not_found");
    expect(await revokeRecords(c.deviceId)).toHaveLength(0);
    expect((await row(c.deviceId)).revokedReason).toBe("idle");
  });

  it("auditInsertIfRevoked writes nothing for a row revoked with another time or reason (F8)", async () => {
    const mk = async () => {
      const c = await enrollDevice(db(), owner(), "UA", CFG, T0, LOGIN_AFTER_ALL);
      const revokedAt = at(T0, HOUR).toISOString();
      await db().update(deviceSessions).set({ revokedAt, revokedReason: "idle" }).where(eq(deviceSessions.id, c.deviceId));
      return { c, revokedAt };
    };
    const event = (id: string) => ({
      actor: owner(),
      tripId: null,
      entityType: "device_session" as const,
      entityId: id,
      action: "revoke" as const,
      before: { id },
      metadata: { reason: "user" },
    });
    const attempt = async (id: string, now: string, reason: string) => {
      const nothing = db().update(deviceSessions).set({ label: "x" }).where(eq(deviceSessions.id, crypto.randomUUID())).returning({ id: deviceSessions.id });
      await db().batch([nothing, auditInsertIfRevoked(db(), event(id), { now, reason })]);
    };
    const a = await mk(); // same time, different reason
    await attempt(a.c.deviceId, a.revokedAt, "user");
    const b = await mk(); // same reason, different time
    await attempt(b.c.deviceId, at(T0, 2 * HOUR).toISOString(), "idle");
    expect(await revokeRecords(a.c.deviceId)).toHaveLength(0);
    expect(await revokeRecords(b.c.deviceId)).toHaveLength(0);
    // Control: the matching time and reason does write, once, and a repeat writes nothing more.
    await attempt(a.c.deviceId, a.revokedAt, "idle");
    await attempt(a.c.deviceId, a.revokedAt, "idle");
    expect(await revokeRecords(a.c.deviceId)).toHaveLength(1);
  });
});

describe("newToken", () => {
  it("is 32 random bytes as 43 base64url characters", () => {
    const t = newToken();
    expect(t).toHaveLength(43);
    expect(t).toMatch(/^[A-Za-z0-9_-]{43}$/);
    const bin = atob(t.replace(/-/g, "+").replace(/_/g, "/") + "=");
    expect(bin.length).toBe(32);
    expect(newToken()).not.toBe(t);
  });
});

describe("authenticateSession", () => {
  it("returns an actor on channel device_session with the device id, label and request id", async () => {
    const c = await enrollDevice(db(), owner(), "Mozilla/5.0 (Windows NT 10.0) Firefox/125.0", CFG, T0, LOGIN_AFTER_ALL);
    const a = await authenticateSession(db(), c.sessionToken, CFG, at(T0, MIN), "ray-a");
    expect(a).toEqual({
      id: w.users.owner.id,
      email: w.users.owner.email,
      name: w.users.owner.name,
      role: "editor",
      channel: "device_session",
      clientId: c.deviceId,
      clientName: "Windows, Firefox",
      requestId: "ray-a",
    });
  });

  it("takes the role from the users table on every call", async () => {
    const c = await enrollDevice(db(), owner(), "UA", CFG, T0, LOGIN_AFTER_ALL);
    expect((await authenticateSession(db(), c.sessionToken, CFG, at(T0, MIN), null))?.role).toBe("editor");
    await db().update(users).set({ role: "viewer" }).where(eq(users.id, w.users.owner.id));
    expect((await authenticateSession(db(), c.sessionToken, CFG, at(T0, 2 * MIN), null))?.role).toBe("viewer");
  });

  it("an unknown session token is null", async () => {
    expect(await authenticateSession(db(), newToken(), CFG, T0, null)).toBeNull();
  });

  it("a session expiring exactly now is null and does not revoke; one ms before it is valid", async () => {
    const c = await enrollDevice(db(), owner(), "UA", CFG, T0, LOGIN_AFTER_ALL);
    const exp = at(T0, CFG.sessionTtlMs);
    expect(await authenticateSession(db(), c.sessionToken, CFG, at(exp, -1), null)).not.toBeNull();
    expect(await authenticateSession(db(), c.sessionToken, CFG, exp, null)).toBeNull();
    expect((await row(c.deviceId)).revokedAt).toBeNull();
    expect(await revokeRecords()).toHaveLength(0);
  });

  it("an idle-expired device is revoked with reason idle and null, recorded as the device's user", async () => {
    const c = await enrollDevice(db(), owner(), "UA", CFG, T0, LOGIN_AFTER_ALL);
    // Session still unexpired, so the device-expiry check must be the one that fires.
    await db().update(deviceSessions).set({ sessionExpiresAt: at(T0, 365 * DAY).toISOString() }).where(eq(deviceSessions.id, c.deviceId));
    const now = at(T0, 30 * DAY);
    expect(await authenticateSession(db(), c.sessionToken, CFG, now, "ray-idle")).toBeNull();
    expect((await row(c.deviceId)).revokedReason).toBe("idle");
    const recs = await revokeRecords(c.deviceId);
    expect(recs).toHaveLength(1);
    expect(recs[0]).toMatchObject({ channel: "device_session", clientId: c.deviceId, actorUserId: w.users.owner.id, requestId: "ray-idle" });
    // Again: revoked row, null, no second record.
    expect(await authenticateSession(db(), c.sessionToken, CFG, at(now, MIN), null)).toBeNull();
    expect(await revokeRecords(c.deviceId)).toHaveLength(1);
  });

  it("an absolute-limit-expired device is revoked with reason max_age; exactly at maxExpiresAt is expired", async () => {
    const c = await enrollDevice(db(), owner(), "UA", CFG, T0, LOGIN_AFTER_ALL);
    await db()
      .update(deviceSessions)
      .set({ lastSeenAt: at(T0, 179 * DAY).toISOString(), sessionExpiresAt: at(T0, 365 * DAY).toISOString() })
      .where(eq(deviceSessions.id, c.deviceId));
    expect(await authenticateSession(db(), c.sessionToken, CFG, at(T0, 180 * DAY - 1), null)).not.toBeNull();
    expect(await authenticateSession(db(), c.sessionToken, CFG, at(T0, 180 * DAY), null)).toBeNull();
    expect((await row(c.deviceId)).revokedReason).toBe("max_age");
  });

  it("a device expired on both limits is revoked as idle; an expired device with an expired session is revoked, not just refused", async () => {
    const c = await enrollDevice(db(), owner(), "UA", CFG, T0, LOGIN_AFTER_ALL);
    expect(await authenticateSession(db(), c.sessionToken, CFG, at(T0, 400 * DAY), null)).toBeNull();
    expect((await row(c.deviceId)).revokedReason).toBe("idle");
  });

  it("a revoked device is null", async () => {
    const c = await enrollDevice(db(), owner(), "UA", CFG, T0, LOGIN_AFTER_ALL);
    await revokeDevice(db(), owner(), c.deviceId, "self", at(T0, MIN));
    expect(await authenticateSession(db(), c.sessionToken, CFG, at(T0, 2 * MIN), null)).toBeNull();
  });

  it("writes the touch only when lastSeenAt is strictly more than TOUCH_INTERVAL_MS old", async () => {
    const c = await enrollDevice(db(), owner(), "UA", CFG, T0, LOGIN_AFTER_ALL);
    await authenticateSession(db(), c.sessionToken, CFG, at(T0, TOUCH_INTERVAL_MS - 1), null);
    expect((await row(c.deviceId)).lastSeenAt).toBe(T0.toISOString());
    await authenticateSession(db(), c.sessionToken, CFG, at(T0, TOUCH_INTERVAL_MS), null);
    expect((await row(c.deviceId)).lastSeenAt).toBe(T0.toISOString());
    const t = at(T0, TOUCH_INTERVAL_MS + 1);
    await authenticateSession(db(), c.sessionToken, CFG, t, null);
    expect((await row(c.deviceId)).lastSeenAt).toBe(t.toISOString());
    // And once per interval: a call a minute later does not move it again.
    await authenticateSession(db(), c.sessionToken, CFG, at(t, MIN), null);
    expect((await row(c.deviceId)).lastSeenAt).toBe(t.toISOString());
  });

  it("the first use of a session after an exchange retires the previous token without moving lastSeenAt", async () => {
    const c0 = await enrollDevice(db(), owner(), "UA", CFG, T0, LOGIN_AFTER_ALL);
    const t1 = at(T0, 2 * HOUR);
    const a = await exchangeDeviceToken(db(), c0.deviceToken, CFG, t1, null);
    if (!a.ok) throw new Error("expected ok");
    expect((await row(c0.deviceId)).prevTokenRetired).toBe(false);
    await authenticateSession(db(), a.credentials.sessionToken, CFG, at(t1, MIN), null);
    expect((await row(c0.deviceId)).prevTokenRetired).toBe(true);
  });

  it("the old session after an exchange is null (M6, deterministic form): it cannot retire the new previous token", async () => {
    const c0 = await enrollDevice(db(), owner(), "UA", CFG, T0, LOGIN_AFTER_ALL);
    const t1 = at(T0, 2 * HOUR);
    const a = await exchangeDeviceToken(db(), c0.deviceToken, CFG, t1, null);
    if (!a.ok) throw new Error("expected ok");
    // The touch is pinned to the session hash that was read. The old session no longer matches
    // anything, so it is refused and must leave the new previous token unretired.
    expect(await authenticateSession(db(), c0.sessionToken, CFG, at(t1, MIN), null)).toBeNull();
    expect((await row(c0.deviceId)).prevTokenRetired).toBe(false);
  });

  it("M6 interleaving: an authenticate racing an exchange never leaves the new previous token retired", async () => {
    // authenticate reads the row (session S0, stale touch due), exchange rotates (A) between its
    // read and its touch, and the touch must match nothing because session_hash changed. Whatever
    // the interleaving, the final row is the post-exchange row with prev_token_retired = 0:
    // either the touch ran first (and the rotation then reset the flag), or it ran after and its
    // session_hash condition failed. Run several rounds to hit both orders.
    for (let i = 0; i < 8; i++) {
      const c = await enrollDevice(db(), owner(), "UA", CFG, T0, LOGIN_AFTER_ALL);
      const now = at(T0, 2 * HOUR); // stale: a touch is due
      const [, ex] = await Promise.all([
        authenticateSession(db(), c.sessionToken, CFG, now, null),
        exchangeDeviceToken(db(), c.deviceToken, CFG, now, null),
      ]);
      expect(ex.ok).toBe(true);
      const r = await row(c.deviceId);
      expect(r.prevTokenRetired).toBe(false);
      expect(r.prevTokenHash).toBe(await sha256Hex(c.deviceToken));
    }
  });

  it("a revoked or expired row is never revived by the touch", async () => {
    const c = await enrollDevice(db(), owner(), "UA", CFG, T0, LOGIN_AFTER_ALL);
    await revokeDevice(db(), owner(), c.deviceId, "self", at(T0, MIN));
    await authenticateSession(db(), c.sessionToken, CFG, at(T0, 3 * HOUR), null);
    const r = await row(c.deviceId);
    expect(r.revokedAt).toBe(at(T0, MIN).toISOString());
    expect(r.lastSeenAt).toBe(T0.toISOString());
  });
});

describe("endByCredentials", () => {
  it("ends the device by its current device token, as the device's user on channel device_session, reason signed_out", async () => {
    const c = await enrollDevice(db(), owner(), "UA", CFG, T0, LOGIN_AFTER_ALL);
    const now = at(T0, MIN);
    await endByCredentials(db(), { deviceTokens: [c.deviceToken], sessionTokens: [] }, now, "ray-end");
    const r = await row(c.deviceId);
    expect(r.revokedReason).toBe("signed_out");
    expect(r.revokedAt).toBe(now.toISOString());
    const recs = await revokeRecords(c.deviceId);
    expect(recs).toHaveLength(1);
    expect(recs[0]).toMatchObject({
      channel: "device_session",
      clientId: c.deviceId,
      actorUserId: w.users.owner.id,
      requestId: "ray-end",
      metadata: { reason: "signed_out" },
    });
  });

  it("ends the device by the previous token after a rotation, retired or not (F3)", async () => {
    for (const retire of [false, true]) {
      const c0 = await enrollDevice(db(), owner(), "UA", CFG, T0, LOGIN_AFTER_ALL);
      const a = await exchangeDeviceToken(db(), c0.deviceToken, CFG, at(T0, HOUR), null);
      if (!a.ok) throw new Error("expected ok");
      if (retire) await authenticateSession(db(), a.credentials.sessionToken, CFG, at(T0, HOUR + MIN), null);
      await endByCredentials(db(), { deviceTokens: [c0.deviceToken], sessionTokens: [] }, at(T0, 2 * HOUR), null);
      expect((await row(c0.deviceId)).revokedReason).toBe("signed_out");
    }
  });

  it("ends the device by the session token alone", async () => {
    const c = await enrollDevice(db(), owner(), "UA", CFG, T0, LOGIN_AFTER_ALL);
    await endByCredentials(db(), { deviceTokens: [], sessionTokens: [c.sessionToken] }, at(T0, MIN), null);
    expect((await row(c.deviceId)).revokedReason).toBe("signed_out");
  });

  it("a real value among 70 garbage device values and 70 garbage session values still ends the real row", async () => {
    const c = await enrollDevice(db(), owner(), "UA", CFG, T0, LOGIN_AFTER_ALL);
    const other = await enrollDevice(db(), admin(), "UA", CFG, T0, LOGIN_AFTER_ALL);
    const junk = () => Array.from({ length: 70 }, () => newToken());
    const dev = junk();
    dev.splice(45, 0, c.deviceToken, "", c.deviceToken);
    const ses = junk();
    await endByCredentials(db(), { deviceTokens: dev, sessionTokens: ses }, at(T0, MIN), null);
    expect((await row(c.deviceId)).revokedReason).toBe("signed_out");
    expect((await row(other.deviceId)).revokedAt).toBeNull();
    expect(await revokeRecords(c.deviceId)).toHaveLength(1);
  });

  it("a real value at the far end of many session values ends the row", async () => {
    const c = await enrollDevice(db(), owner(), "UA", CFG, T0, LOGIN_AFTER_ALL);
    const ses = [...Array.from({ length: 95 }, () => newToken()), c.sessionToken];
    await endByCredentials(db(), { deviceTokens: [], sessionTokens: ses }, at(T0, MIN), null);
    expect((await row(c.deviceId)).revokedReason).toBe("signed_out");
  });

  it("ends every device any value matches, one record each", async () => {
    const a = await enrollDevice(db(), owner(), "UA", CFG, T0, LOGIN_AFTER_ALL);
    const b = await enrollDevice(db(), admin(), "UA", CFG, T0, LOGIN_AFTER_ALL);
    await endByCredentials(db(), { deviceTokens: [a.deviceToken], sessionTokens: [b.sessionToken] }, at(T0, MIN), null);
    expect((await row(a.deviceId)).revokedAt).not.toBeNull();
    expect((await row(b.deviceId)).revokedAt).not.toBeNull();
    expect(await revokeRecords()).toHaveLength(2);
  });

  it("with no values (or only empty strings) it does not touch the database", async () => {
    const trap = new Proxy({}, { get() { throw new Error("database was touched"); } }) as unknown as ReturnType<typeof testDb>;
    await expect(endByCredentials(trap, { deviceTokens: [], sessionTokens: [] }, T0, null)).resolves.toBeUndefined();
    await expect(endByCredentials(trap, { deviceTokens: [""], sessionTokens: [""] }, T0, null)).resolves.toBeUndefined();
  });

  it("an unknown value is not an error and changes nothing", async () => {
    const c = await enrollDevice(db(), owner(), "UA", CFG, T0, LOGIN_AFTER_ALL);
    await expect(endByCredentials(db(), { deviceTokens: [newToken()], sessionTokens: [newToken()] }, T0, null)).resolves.toBeUndefined();
    expect((await row(c.deviceId)).revokedAt).toBeNull();
  });

  it("an already revoked device is not an error and gets no second audit record, also when two sign-outs race", async () => {
    const c = await enrollDevice(db(), owner(), "UA", CFG, T0, LOGIN_AFTER_ALL);
    const now = at(T0, MIN);
    await Promise.all([
      endByCredentials(db(), { deviceTokens: [c.deviceToken], sessionTokens: [] }, now, null),
      endByCredentials(db(), { deviceTokens: [c.deviceToken], sessionTokens: [c.sessionToken] }, now, null),
    ]);
    await endByCredentials(db(), { deviceTokens: [c.deviceToken], sessionTokens: [] }, at(T0, 2 * MIN), null);
    expect(await revokeRecords(c.deviceId)).toHaveLength(1);
    expect((await row(c.deviceId)).revokedAt).toBe(now.toISOString());
  });
});

describe("revokeDevice", () => {
  it("self, own device: reason user, audit actor is the caller on the caller's channel", async () => {
    const c = await enrollDevice(db(), owner(), "UA", CFG, T0, LOGIN_AFTER_ALL);
    const now = at(T0, MIN);
    await revokeDevice(db(), owner({ requestId: "ray-r" }), c.deviceId, "self", now);
    expect((await row(c.deviceId)).revokedReason).toBe("user");
    const [rec] = await revokeRecords(c.deviceId);
    expect(rec).toMatchObject({ channel: "web", actorUserId: w.users.owner.id, requestId: "ray-r", metadata: { reason: "user" } });
  });

  it("self, another user's device: not_found, and the device stays active", async () => {
    const c = await enrollDevice(db(), admin(), "UA", CFG, T0, LOGIN_AFTER_ALL);
    await expectServiceError(revokeDevice(db(), owner(), c.deviceId, "self", at(T0, MIN)), "not_found");
    await expectServiceError(revokeDevice(db(), admin(), crypto.randomUUID(), "self", at(T0, MIN)), "not_found");
    expect((await row(c.deviceId)).revokedAt).toBeNull();
  });

  it("an admin revoking own device through self scope records reason user", async () => {
    const c = await enrollDevice(db(), admin(), "UA", CFG, T0, LOGIN_AFTER_ALL);
    await revokeDevice(db(), admin(), c.deviceId, "self", at(T0, MIN));
    expect((await row(c.deviceId)).revokedReason).toBe("user");
  });

  it("an admin through admin scope can revoke any user's device: reason admin, actor the admin", async () => {
    const c = await enrollDevice(db(), owner(), "UA", CFG, T0, LOGIN_AFTER_ALL);
    await revokeDevice(db(), admin(), c.deviceId, "admin", at(T0, MIN));
    expect((await row(c.deviceId)).revokedReason).toBe("admin");
    const [rec] = await revokeRecords(c.deviceId);
    expect(rec).toMatchObject({ actorUserId: w.users.admin.id, channel: "web", metadata: { reason: "admin" } });
  });

  it("a non-admin with admin scope is forbidden", async () => {
    const c = await enrollDevice(db(), owner(), "UA", CFG, T0, LOGIN_AFTER_ALL);
    await expectServiceError(revokeDevice(db(), owner(), c.deviceId, "admin", at(T0, MIN)), "forbidden");
    expect((await row(c.deviceId)).revokedAt).toBeNull();
  });

  it("an already revoked or unknown id is not_found in both scopes", async () => {
    const c = await enrollDevice(db(), owner(), "UA", CFG, T0, LOGIN_AFTER_ALL);
    await revokeDevice(db(), owner(), c.deviceId, "self", at(T0, MIN));
    await expectServiceError(revokeDevice(db(), owner(), c.deviceId, "self", at(T0, 2 * MIN)), "not_found");
    await expectServiceError(revokeDevice(db(), admin(), c.deviceId, "admin", at(T0, 2 * MIN)), "not_found");
    await expectServiceError(revokeDevice(db(), admin(), crypto.randomUUID(), "admin", at(T0, 2 * MIN)), "not_found");
  });

  it("two concurrent revocations with the same now: one succeeds, one is not_found, exactly one audit record (FDD 10 criterion 18)", async () => {
    for (let i = 0; i < 5; i++) {
      const c = await enrollDevice(db(), owner(), "UA", CFG, T0, LOGIN_AFTER_ALL);
      const now = at(T0, MIN);
      const results = await Promise.allSettled([
        revokeDevice(db(), owner(), c.deviceId, "self", now),
        revokeDevice(db(), owner(), c.deviceId, "self", now),
      ]);
      expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
      const failed = results.filter((r): r is PromiseRejectedResult => r.status === "rejected");
      expect(failed).toHaveLength(1);
      expect(failed[0].reason).toMatchObject({ code: "not_found" });
      expect(await revokeRecords(c.deviceId)).toHaveLength(1);
    }
  });

  it("a user revoke racing an admin revoke leaves one record", async () => {
    const c = await enrollDevice(db(), owner(), "UA", CFG, T0, LOGIN_AFTER_ALL);
    const now = at(T0, MIN);
    await Promise.allSettled([
      revokeDevice(db(), owner(), c.deviceId, "self", now),
      revokeDevice(db(), admin(), c.deviceId, "admin", now),
    ]);
    expect(await revokeRecords(c.deviceId)).toHaveLength(1);
  });
});

describe("listDevices and listAllDevices", () => {
  it("lists only the user's active devices, newest lastSeenAt first, with the current flag", async () => {
    const a = await enrollDevice(db(), owner(), "UA", CFG, T0, LOGIN_AFTER_ALL);
    const b = await enrollDevice(db(), owner(), "UA", CFG, at(T0, 2 * HOUR), LOGIN_AFTER_ALL);
    const c = await enrollDevice(db(), owner(), "UA", CFG, at(T0, HOUR), LOGIN_AFTER_ALL);
    const revoked = await enrollDevice(db(), owner(), "UA", CFG, at(T0, 3 * HOUR), LOGIN_AFTER_ALL);
    await revokeDevice(db(), owner(), revoked.deviceId, "self", at(T0, 4 * HOUR));
    await enrollDevice(db(), admin(), "UA", CFG, at(T0, 3 * HOUR), LOGIN_AFTER_ALL);
    const list = await listDevices(db(), w.users.owner.id, c.deviceId, CFG, at(T0, 5 * HOUR));
    expect(list.map((d) => d.id)).toEqual([b.deviceId, c.deviceId, a.deviceId]);
    expect(list.map((d) => d.current)).toEqual([false, true, false]);
    expect(list[0]).toEqual({
      id: b.deviceId,
      label: "Unknown device, Browser",
      createdAt: at(T0, 2 * HOUR).toISOString(),
      lastSeenAt: at(T0, 2 * HOUR).toISOString(),
      expiresAt: at(T0, 2 * HOUR + 30 * DAY).toISOString(),
      current: false,
    });
    expect((await listDevices(db(), w.users.owner.id, null, CFG, at(T0, 5 * HOUR))).some((d) => d.current)).toBe(false);
  });

  it("leaves expired rows out, exactly at each limit, and keeps the row one ms before", async () => {
    const a = await enrollDevice(db(), owner(), "UA", CFG, T0, LOGIN_AFTER_ALL);
    expect(await listDevices(db(), w.users.owner.id, null, CFG, at(T0, 30 * DAY - 1))).toHaveLength(1);
    expect(await listDevices(db(), w.users.owner.id, null, CFG, at(T0, 30 * DAY))).toHaveLength(0);
    await db().update(deviceSessions).set({ lastSeenAt: at(T0, 179 * DAY).toISOString() }).where(eq(deviceSessions.id, a.deviceId));
    expect(await listDevices(db(), w.users.owner.id, null, CFG, at(T0, 180 * DAY - 1))).toHaveLength(1);
    expect(await listDevices(db(), w.users.owner.id, null, CFG, at(T0, 180 * DAY))).toHaveLength(0);
  });

  it("expiresAt is the earlier of lastSeenAt + idle and maxExpiresAt, and the idle one when the limit is off", async () => {
    const a = await enrollDevice(db(), owner(), "UA", CFG, T0, LOGIN_AFTER_ALL);
    await db().update(deviceSessions).set({ lastSeenAt: at(T0, 170 * DAY).toISOString() }).where(eq(deviceSessions.id, a.deviceId));
    const [v] = await listDevices(db(), w.users.owner.id, null, CFG, at(T0, 171 * DAY));
    expect(v.expiresAt).toBe(at(T0, 180 * DAY).toISOString());
    const b = await enrollDevice(db(), admin(), "UA", CFG_NO_MAX, T0, LOGIN_AFTER_ALL);
    const [u] = await listDevices(db(), w.users.admin.id, b.deviceId, CFG_NO_MAX, T0);
    expect(u.expiresAt).toBe(at(T0, 30 * DAY).toISOString());
  });

  it("listAllDevices refuses a non-admin", async () => {
    await expectServiceError(listAllDevices(db(), owner(), CFG, T0), "forbidden");
  });

  it("listAllDevices includes every user's active devices with userId, userName and userEmail, current by the actor's clientId", async () => {
    const a = await enrollDevice(db(), owner(), "UA", CFG, T0, LOGIN_AFTER_ALL);
    const b = await enrollDevice(db(), admin(), "UA", CFG, at(T0, HOUR), LOGIN_AFTER_ALL);
    const gone = await enrollDevice(db(), owner(), "UA", CFG, at(T0, 2 * HOUR), LOGIN_AFTER_ALL);
    await revokeDevice(db(), owner(), gone.deviceId, "self", at(T0, 3 * HOUR));
    const asDevice = admin({ channel: "device_session", clientId: b.deviceId, clientName: "x" });
    const list = await listAllDevices(db(), asDevice, CFG, at(T0, 4 * HOUR));
    expect(list.map((d) => d.id)).toEqual([b.deviceId, a.deviceId]);
    expect(list[0]).toMatchObject({ userId: w.users.admin.id, userName: w.users.admin.name, userEmail: w.users.admin.email, current: true });
    expect(list[1]).toMatchObject({ userId: w.users.owner.id, userName: w.users.owner.name, userEmail: w.users.owner.email, current: false });
    // A web actor has no current device.
    expect((await listAllDevices(db(), admin(), CFG, at(T0, 4 * HOUR))).some((d) => d.current)).toBe(false);
  });
});

describe("cascade", () => {
  it("deleting a user deletes their device rows and no one else's", async () => {
    const a = await enrollDevice(db(), owner(), "UA", CFG, T0, LOGIN_AFTER_ALL);
    const b = await enrollDevice(db(), admin(), "UA", CFG, T0, LOGIN_AFTER_ALL);
    await db().delete(users).where(eq(users.id, w.users.owner.id));
    expect(await rowOrNull(a.deviceId)).toBeNull();
    expect(await rowOrNull(b.deviceId)).not.toBeNull();
  });
});

describe("secrets never reach the database or the audit log", () => {
  it("after enroll, exchange, reuse detection and revocation no token is in any column and no hash is in audit_events", async () => {
    const tokens: string[] = [];
    const c0 = await enrollDevice(db(), owner(), "UA", CFG, T0, LOGIN_AFTER_ALL);
    tokens.push(c0.deviceToken, c0.sessionToken);
    const a = await exchangeDeviceToken(db(), c0.deviceToken, CFG, at(T0, HOUR), "ray-s");
    if (!a.ok) throw new Error("expected ok");
    tokens.push(a.credentials.deviceToken, a.credentials.sessionToken);
    await authenticateSession(db(), a.credentials.sessionToken, CFG, at(T0, HOUR + MIN), null);
    await exchangeDeviceToken(db(), c0.deviceToken, CFG, at(T0, 2 * HOUR), "ray-s"); // reuse_detected
    const c1 = await enrollDevice(db(), owner(), "UA", CFG, at(T0, 3 * HOUR), LOGIN_AFTER_ALL);
    tokens.push(c1.deviceToken, c1.sessionToken);
    await revokeDevice(db(), owner(), c1.deviceId, "self", at(T0, 4 * HOUR));
    const c2 = await enrollDevice(db(), owner(), "UA", CFG, at(T0, 5 * HOUR), LOGIN_AFTER_ALL);
    tokens.push(c2.deviceToken, c2.sessionToken);
    await endByCredentials(db(), { deviceTokens: [c2.deviceToken], sessionTokens: [] }, at(T0, 6 * HOUR), null);

    expect(await revokeRecords()).toHaveLength(3);
    const deviceRows = await db().select().from(deviceSessions);
    const audit = await auditRows();
    const dump = JSON.stringify([deviceRows, audit]);
    for (const t of tokens) expect(dump).not.toContain(t);
    const auditDump = JSON.stringify(audit);
    for (const r of deviceRows) {
      for (const h of [r.tokenHash, r.sessionHash, r.prevTokenHash]) if (h) expect(auditDump).not.toContain(h);
    }
    for (const t of tokens) expect(auditDump).not.toContain(await sha256Hex(t));
    // Sanity: the scan would see a leak if there were one.
    expect(JSON.stringify(await db().select().from(auditEvents))).toBe(auditDump);
  });
});

// ---------------------------------------------------------------------------------------------
// Phase 3 review fixes (TDD 10.4b)
// ---------------------------------------------------------------------------------------------

describe("enrollDevice after a device was ended from a list (H2)", () => {
  const ISSUED = T0.toISOString();
  const endedRow = (userId: string, revokedAt: string, revokedReason: string) =>
    insertRow(userId, { revokedAt, revokedReason: revokedReason as never });
  const count = async (userId: string) => (await db().select().from(deviceSessions).where(eq(deviceSessions.userId, userId))).length;

  for (const reason of ["user", "admin"]) {
    it(`reason ${reason}: revoked_at 1 ms before the iat does not refuse`, async () => {
      await endedRow(w.users.owner.id, at(T0, -1).toISOString(), reason);
      await enrollDevice(db(), owner(), "UA", CFG, at(T0, MIN), ISSUED);
    });

    it(`reason ${reason}: revoked_at equal to the iat is refused (>=), a later one is refused, nothing is written`, async () => {
      for (const delta of [0, 1, HOUR]) {
        const u = w.users.owner;
        const id = await endedRow(u.id, at(T0, delta).toISOString(), reason);
        const rowsBefore = await count(u.id);
        const auditBefore = (await auditRows()).length;
        const err = await expectServiceError(
          enrollDevice(db(), toActor(u), "UA", CFG, at(T0, 2 * HOUR), ISSUED),
          "forbidden",
          SIGN_IN_AGAIN_MESSAGE
        );
        expect(err.message).toBe(SIGN_IN_AGAIN_MESSAGE);
        expect(await count(u.id)).toBe(rowsBefore);
        expect((await auditRows()).length).toBe(auditBefore);
        await db().delete(deviceSessions).where(eq(deviceSessions.id, id));
      }
    });
  }

  it("with an iat after revoked_at (by 1 ms) the enrollment goes through", async () => {
    await endedRow(w.users.owner.id, T0.toISOString(), "user");
    const c = await enrollDevice(db(), owner(), "UA", CFG, at(T0, MIN), at(T0, 1).toISOString());
    expect((await row(c.deviceId)).revokedAt).toBeNull();
  });

  it("the other reasons never refuse, even revoked after the iat", async () => {
    for (const reason of ["signed_out", "idle", "limit", "reuse_detected", "max_age"]) {
      await endedRow(w.users.owner.id, at(T0, HOUR).toISOString(), reason);
    }
    const c = await enrollDevice(db(), owner(), "UA", CFG, at(T0, 2 * HOUR), ISSUED);
    expect(c.deviceId).toBeTruthy();
  });

  it("another user's revoked row never refuses", async () => {
    await endedRow(w.users.admin.id, at(T0, HOUR).toISOString(), "user");
    await endedRow(w.users.admin.id, at(T0, HOUR).toISOString(), "admin");
    const c = await enrollDevice(db(), owner(), "UA", CFG, at(T0, 2 * HOUR), ISSUED);
    expect(c.deviceId).toBeTruthy();
  });

  it("a service token and a device session are refused with the wrong-channel message, not the sign-in-again one", async () => {
    for (const channel of ["service_token", "device_session"] as const) {
      const err = await expectServiceError(
        enrollDevice(db(), owner({ channel, clientId: crypto.randomUUID() }), "UA", CFG, T0, LOGIN_AFTER_ALL),
        "forbidden"
      );
      expect(err.message).not.toBe(SIGN_IN_AGAIN_MESSAGE);
    }
  });
});

describe("rotation conditions under a race (security review L1)", () => {
  it("rotation A: a revoke landing between the read and the update does not rotate", async () => {
    const c = await enrollDevice(db(), owner(), "UA", CFG, T0, LOGIN_AFTER_ALL);
    const before = await row(c.deviceId);
    const hooked = dbAfterFirstSelect(db(), async () => {
      await db()
        .update(deviceSessions)
        .set({ revokedAt: at(T0, MIN).toISOString(), revokedReason: "user" })
        .where(eq(deviceSessions.id, c.deviceId));
    });
    const res = await exchangeDeviceToken(hooked, c.deviceToken, CFG, at(T0, 2 * MIN), null);
    expect(res).toEqual({ ok: false, reason: "conflict" });
    const after = await row(c.deviceId);
    expect(after.tokenHash).toBe(before.tokenHash);
    expect(after.sessionHash).toBe(before.sessionHash);
    expect(after.revokedReason).toBe("user");
  });

  it("rotation B: a token two generations old does not win against an (A) rotation that landed in between", async () => {
    const t0 = await enrollDevice(db(), owner(), "UA", CFG, T0, LOGIN_AFTER_ALL);
    const a1 = await exchangeDeviceToken(db(), t0.deviceToken, CFG, at(T0, MIN), null); // current T1, previous T0 (not retired)
    if (!a1.ok) throw new Error("expected ok");
    // B presents T0. Before its update, an (A) rotation by T1 lands: current T2, previous T1, still not retired.
    let a2Token = "";
    const hooked = dbAfterFirstSelect(db(), async () => {
      const a2 = await exchangeDeviceToken(db(), a1.credentials.deviceToken, CFG, at(T0, 2 * MIN), null);
      if (!a2.ok) throw new Error("expected ok");
      a2Token = a2.credentials.deviceToken;
    });
    const res = await exchangeDeviceToken(hooked, t0.deviceToken, CFG, at(T0, 3 * MIN), null);
    expect(res).toEqual({ ok: false, reason: "conflict" });
    const after = await row(t0.deviceId);
    expect(after.tokenHash).toBe(await sha256Hex(a2Token));
    expect(after.prevTokenHash).toBe(await sha256Hex(a1.credentials.deviceToken));
  });
});

describe("endByCredentials reads at most 200 values per cookie name (H3)", () => {
  const MAX_END_VALUES = 200; // the service keeps its constant private; the TDD fixes the number

  it("a real device token at position 201 does not end the row; at position 200 it does", async () => {
    const late = await enrollDevice(db(), owner(), "UA", CFG, T0, LOGIN_AFTER_ALL);
    const early = await enrollDevice(db(), admin(), "UA", CFG, T0, LOGIN_AFTER_ALL);
    const junk = (n: number) => Array.from({ length: n }, () => newToken());
    await endByCredentials(db(), { deviceTokens: [...junk(MAX_END_VALUES), late.deviceToken], sessionTokens: [] }, at(T0, MIN), null);
    expect((await row(late.deviceId)).revokedAt).toBeNull();
    await endByCredentials(db(), { deviceTokens: [...junk(MAX_END_VALUES - 1), early.deviceToken, ...junk(50)], sessionTokens: [] }, at(T0, MIN), null);
    expect((await row(early.deviceId)).revokedReason).toBe("signed_out");
  });

  it("the cap is per cookie name: a real session token at 201 is ignored, one at 200 ends the row", async () => {
    const late = await enrollDevice(db(), owner(), "UA", CFG, T0, LOGIN_AFTER_ALL);
    const early = await enrollDevice(db(), admin(), "UA", CFG, T0, LOGIN_AFTER_ALL);
    const junk = (n: number) => Array.from({ length: n }, () => newToken());
    await endByCredentials(db(), { deviceTokens: junk(MAX_END_VALUES), sessionTokens: [...junk(MAX_END_VALUES), late.sessionToken] }, at(T0, MIN), null);
    expect((await row(late.deviceId)).revokedAt).toBeNull();
    await endByCredentials(db(), { deviceTokens: [], sessionTokens: [...junk(MAX_END_VALUES - 1), early.sessionToken] }, at(T0, MIN), null);
    expect((await row(early.deviceId)).revokedReason).toBe("signed_out");
  });
});

describe("revoke records carry the exact before snapshot (correctness review 4)", () => {
  for (const [scope, reason] of [["self", "user"], ["admin", "admin"]] as const) {
    it(`reason ${reason}: before is { id, userId, label, lastSeenAt } and nothing else`, async () => {
      const c = await enrollDevice(db(), owner(), "Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) Safari/604.1", CFG, T0, LOGIN_AFTER_ALL);
      const r0 = await row(c.deviceId);
      await revokeDevice(db(), scope === "admin" ? admin() : owner(), c.deviceId, scope, at(T0, MIN));
      const [rec] = await revokeRecords(c.deviceId);
      expect(rec.before).toEqual({ id: c.deviceId, userId: w.users.owner.id, label: r0.label, lastSeenAt: r0.lastSeenAt });
    });
  }
});
