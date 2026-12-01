/**
 * Device sessions service (specs/DEVICE_SESSION_TDD.md section 6). Everything that touches
 * `device_sessions` is here.
 *
 * Secrets: a device token and a session token are 32 random bytes each (base64url). Only their
 * SHA-256 hex is stored. Nothing in this file logs, throws or audits a token or a hash.
 * `IssuedCredentials` carries the raw tokens back to the caller exactly once, to be set as
 * cookies.
 *
 * Atomicity: D1 has no interactive transaction. Rotation is one conditional UPDATE with
 * RETURNING (a conflict is an empty result). Every revocation is
 * `db.batch([conditional UPDATE, auditInsertIfRevoked(...)])`, so two racing revocations of
 * one device write one audit record (TDD 6.4).
 *
 * Query errors: a DrizzleQueryError puts the bound parameters, which include hashes, in its
 * message, and `onError` logs the error. Every query runs under `guarded`, which rethrows
 * anything but a ServiceError as a plain Error naming the operation (TDD 11, F12).
 */
import { and, asc, desc, DrizzleQueryError, eq, gt, inArray, isNull, lt, or, sql, type SQL } from "drizzle-orm";
import type { BatchItem } from "drizzle-orm/batch";
import type { Actor, Env } from "../db";
import { deviceSessions, users } from "../db/schema";
import { isAdmin, type Db } from "./access";
import { auditInsert, auditInsertIfRevoked, type EventInput } from "./audit";
import { ServiceError } from "./errors";

// --- Config (TDD 2, 6) ---

export interface DeviceSessionConfig {
  sessionTtlMs: number;
  idleMs: number;
  maxAgeMs: number | null;
}

const HOUR_MS = 60 * 60_000;
const DAY_MS = 24 * HOUR_MS;

/**
 * A whole number read from a variable: `^\d+$` after trimming (blank counts as missing, so
 * `""` never becomes 0), inside [min, max]. Anything else is the default.
 */
function parseDuration(raw: string | undefined, fallback: number, min: number, max: number): number {
  if (typeof raw !== "string") return fallback;
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) return fallback;
  const n = Number(trimmed);
  return Number.isSafeInteger(n) && n >= min && n <= max ? n : fallback;
}

/** null unless `DEVICE_SESSIONS` is exactly "on". */
export function deviceSessionConfig(env: Env["Bindings"]): DeviceSessionConfig | null {
  if (env.DEVICE_SESSIONS !== "on") return null;
  const hours = parseDuration(env.DEVICE_SESSION_TTL_HOURS, 24, 1, 168);
  const idleDays = parseDuration(env.DEVICE_IDLE_DAYS, 30, 1, 365);
  const maxAgeDays = parseDuration(env.DEVICE_MAX_AGE_DAYS, 180, 0, 3650);
  return {
    sessionTtlMs: hours * HOUR_MS,
    idleMs: idleDays * DAY_MS,
    maxAgeMs: maxAgeDays === 0 ? null : maxAgeDays * DAY_MS,
  };
}

export const MAX_DEVICES_PER_USER = 20;
export const TOUCH_INTERVAL_MS = 60 * 60_000;
export const PURGE_AFTER_MS = 30 * 24 * 60 * 60_000;

export type RevokeReason = "signed_out" | "user" | "admin" | "idle" | "max_age" | "reuse_detected" | "limit";

export interface IssuedCredentials {
  deviceId: string;
  deviceToken: string;
  sessionToken: string;
  sessionExpiresAt: string;
}

export type ExchangeResult =
  | { ok: true; credentials: IssuedCredentials }
  | { ok: false; reason: "invalid" | "conflict" };

export interface DeviceView {
  id: string;
  label: string;
  createdAt: string;
  lastSeenAt: string;
  /** The earlier of lastSeenAt + idle and maxExpiresAt. */
  expiresAt: string;
  current: boolean;
}

// --- Primitives ---

/** 32 random bytes, base64url without padding. */
export function newToken(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(32));
  let bin = "";
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

export async function sha256Hex(value: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
  let out = "";
  for (const b of new Uint8Array(digest)) out += b.toString(16).padStart(2, "0");
  return out;
}

/**
 * "Platform, Browser" from the User-Agent (TDD 12, `deviceLabel`). First match wins in each
 * table; the raw header is not stored.
 */
export function deviceLabel(userAgent: string | null): string {
  const ua = userAgent ?? "";
  let platform = "Unknown device";
  if (ua.includes("iPad")) platform = "iPad";
  else if (ua.includes("iPhone")) platform = "iPhone";
  else if (ua.includes("Android")) platform = "Android";
  else if (ua.includes("Macintosh") || ua.includes("Mac OS X")) platform = "Mac";
  else if (ua.includes("Windows")) platform = "Windows";
  else if (ua.includes("Linux")) platform = "Linux";

  let browser = "Browser";
  if (ua.includes("Edg/")) browser = "Edge";
  else if (ua.includes("CriOS/") || ua.includes("Chrome/")) browser = "Chrome";
  else if (ua.includes("FxiOS/") || ua.includes("Firefox/")) browser = "Firefox";
  else if (ua.includes("Safari/")) browser = "Safari";

  return `${platform}, ${browser}`;
}

// --- Internals ---

type BatchList = [BatchItem<"sqlite">, ...BatchItem<"sqlite">[]];

/**
 * Run `fn`; a ServiceError passes through. Anything else is rethrown as a plain Error that
 * names the operation and carries only the original's name and its cause's message, never the
 * query or its parameters (a DrizzleQueryError's own message holds both). The original is not
 * attached as `cause` either.
 */
async function guarded<T>(operation: string, fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (err) {
    if (err instanceof ServiceError) throw err;
    throw sanitizeError(operation, err);
  }
}

function sanitizeError(operation: string, err: unknown): Error {
  let name = "Error";
  let detail = "unknown";
  if (err instanceof Error) {
    name = err.name;
    const cause = (err as { cause?: unknown }).cause;
    if (cause instanceof Error) detail = cause.message;
    else if (!(err instanceof DrizzleQueryError)) detail = err.message;
  }
  return new Error(`device session ${operation} failed: ${name}: ${detail}`);
}

type UserParts = { id: string; email: string; name: string; role: string };
type SessionRow = typeof deviceSessions.$inferSelect;
/** A device row with its owner, from one join. */
type RowWithUser = { device: SessionRow; user: UserParts };

const userColumns = { id: users.id, email: users.email, name: users.name, role: users.role };

/** The actor of a revocation nobody asked for: the device's user, on the device's own channel. */
function systemActor(user: UserParts, device: { id: string; label: string }, requestId: string | null): Actor {
  return {
    id: user.id,
    email: user.email,
    name: user.name,
    role: user.role,
    channel: "device_session",
    clientId: device.id,
    clientName: device.label,
    requestId,
  };
}

function revokeEvent(
  actor: Actor,
  device: { id: string; userId: string; label: string; lastSeenAt: string },
  reason: RevokeReason
): EventInput {
  return {
    actor,
    tripId: null,
    entityType: "device_session",
    entityId: device.id,
    action: "revoke",
    before: { id: device.id, userId: device.userId, label: device.label, lastSeenAt: device.lastSeenAt },
    metadata: { reason },
  };
}

/**
 * The two batch items of one revocation: the conditional UPDATE (returns the id when it was
 * the statement that revoked the row) and the audit insert that is written only in that case.
 */
function revocationItems(
  db: Db,
  actor: Actor,
  device: { id: string; userId: string; label: string; lastSeenAt: string },
  reason: RevokeReason,
  nowIso: string
): [ReturnType<typeof revokeUpdate>, BatchItem<"sqlite">] {
  return [
    revokeUpdate(db, device.id, reason, nowIso),
    auditInsertIfRevoked(db, revokeEvent(actor, device, reason), { now: nowIso, reason }),
  ];
}

function revokeUpdate(db: Db, deviceId: string, reason: RevokeReason, nowIso: string, extra?: SQL) {
  const where = and(eq(deviceSessions.id, deviceId), isNull(deviceSessions.revokedAt), extra);
  return db
    .update(deviceSessions)
    .set({ revokedAt: nowIso, revokedReason: reason })
    .where(where)
    .returning({ id: deviceSessions.id });
}

/** Revoke one device on behalf of the system (idle, max_age, reuse_detected). */
async function revokeAsSystem(
  db: Db,
  found: RowWithUser,
  reason: RevokeReason,
  now: Date,
  requestId: string | null
): Promise<void> {
  const actor = systemActor(found.user, found.device, requestId);
  await db.batch(revocationItems(db, actor, found.device, reason, now.toISOString()));
}

/** "idle" or "max_age" when the device is expired at `now`, else null. Unparseable counts as expired. */
function expiredReason(row: SessionRow, cfg: DeviceSessionConfig, now: Date): "idle" | "max_age" | null {
  const t = now.getTime();
  if (!(Date.parse(row.lastSeenAt) + cfg.idleMs > t)) return "idle";
  if (row.maxExpiresAt !== null && !(Date.parse(row.maxExpiresAt) > t)) return "max_age";
  return null;
}

/** SQL for "not revoked and not expired at now" (the same boundaries as `expiredReason`). */
function activeWhere(cfg: DeviceSessionConfig, now: Date): SQL {
  const nowIso = now.toISOString();
  const idleCutoff = new Date(now.getTime() - cfg.idleMs).toISOString();
  return and(
    isNull(deviceSessions.revokedAt),
    gt(deviceSessions.lastSeenAt, idleCutoff),
    or(isNull(deviceSessions.maxExpiresAt), gt(deviceSessions.maxExpiresAt, nowIso))
  ) as SQL;
}

function expiresAtOf(row: SessionRow | { lastSeenAt: string; maxExpiresAt: string | null }, cfg: DeviceSessionConfig): string {
  const idleEnd = Date.parse(row.lastSeenAt) + cfg.idleMs;
  const end = row.maxExpiresAt !== null ? Math.min(idleEnd, Date.parse(row.maxExpiresAt)) : idleEnd;
  return new Date(end).toISOString();
}

// --- 6.1 Enroll ---

/** Message of the refusal for a device ended from a list; the route maps it to `login-required`. */
export const SIGN_IN_AGAIN_MESSAGE = "A newer sign-in is needed to install this device again";

/**
 * Create a device for `actor` and return its credentials. Only web and dev actors may enroll
 * (a service token or a device session must not mint a device). `accessIssuedAt` is the ISO time
 * the actor's Access token was issued (TDD 10.4b, H2): when one of the user's devices was ended
 * by the user or an admin at or after that time, the enrollment is refused with
 * `ServiceError("forbidden", SIGN_IN_AGAIN_MESSAGE)` until a newer Access login. Purges the user's long-dead
 * rows, ends the least recently used device when the user is at the limit, and inserts the row
 * with its audit record in one batch.
 */
export async function enrollDevice(
  db: Db,
  actor: Actor,
  userAgent: string | null,
  cfg: DeviceSessionConfig,
  now: Date,
  accessIssuedAt: string
): Promise<IssuedCredentials> {
  if (actor.channel !== "web" && actor.channel !== "dev") throw new ServiceError("forbidden", "Forbidden");

  return guarded("enroll", async () => {
    const endedSince = await db
      .select({ id: deviceSessions.id })
      .from(deviceSessions)
      .where(
        and(
          eq(deviceSessions.userId, actor.id),
          inArray(deviceSessions.revokedReason, ["user", "admin"]),
          sql`${deviceSessions.revokedAt} >= ${accessIssuedAt}`
        )
      )
      .limit(1);
    if (endedSince.length > 0) throw new ServiceError("forbidden", SIGN_IN_AGAIN_MESSAGE);

    const nowMs = now.getTime();
    const nowIso = now.toISOString();
    const purgeCutoff = new Date(nowMs - PURGE_AFTER_MS).toISOString();
    const purgeLastSeenCutoff = new Date(nowMs - PURGE_AFTER_MS - cfg.idleMs).toISOString();

    const active = await db
      .select({
        id: deviceSessions.id,
        userId: deviceSessions.userId,
        label: deviceSessions.label,
        lastSeenAt: deviceSessions.lastSeenAt,
      })
      .from(deviceSessions)
      .where(and(eq(deviceSessions.userId, actor.id), activeWhere(cfg, now)))
      .orderBy(asc(deviceSessions.lastSeenAt), asc(deviceSessions.id));

    const deviceId = crypto.randomUUID();
    const deviceToken = newToken();
    const sessionToken = newToken();
    const [tokenHash, sessionHash] = await Promise.all([sha256Hex(deviceToken), sha256Hex(sessionToken)]);
    const sessionExpiresAt = new Date(nowMs + cfg.sessionTtlMs).toISOString();
    const row = {
      id: deviceId,
      userId: actor.id,
      label: deviceLabel(userAgent),
      tokenHash,
      prevTokenHash: null,
      prevTokenRetired: false,
      sessionHash,
      sessionExpiresAt,
      createdAt: nowIso,
      lastSeenAt: nowIso,
      maxExpiresAt: cfg.maxAgeMs === null ? null : new Date(nowMs + cfg.maxAgeMs).toISOString(),
      revokedAt: null,
      revokedReason: null,
    } satisfies SessionRow;

    const create = auditInsert(db, {
      actor,
      tripId: null,
      entityType: "device_session",
      entityId: deviceId,
      action: "create",
      after: row,
    });
    if (!create) throw new Error("auditInsert returned null for device_session.create");

    const items: BatchItem<"sqlite">[] = [
      // Rows revoked, or expired, more than PURGE_AFTER_MS ago (strictly).
      db
        .delete(deviceSessions)
        .where(
          and(
            eq(deviceSessions.userId, actor.id),
            or(
              lt(deviceSessions.revokedAt, purgeCutoff),
              lt(deviceSessions.lastSeenAt, purgeLastSeenCutoff),
              lt(deviceSessions.maxExpiresAt, purgeCutoff)
            )
          )
        ),
    ];
    if (active.length >= MAX_DEVICES_PER_USER) {
      const oldest = active[0];
      items.push(...revocationItems(db, systemActor(actor, oldest, actor.requestId), oldest, "limit", nowIso));
    }
    items.push(db.insert(deviceSessions).values(row), create);
    await db.batch(items as BatchList);

    return { deviceId, deviceToken, sessionToken, sessionExpiresAt };
  });
}

// --- 6.2 Exchange ---

/**
 * Trade a device token for a new device token and session (TDD 6.2). `invalid` for an unknown,
 * revoked, expired or reused token; `conflict` when another request rotated first. Nothing is
 * issued in either case.
 */
export async function exchangeDeviceToken(
  db: Db,
  presented: string,
  cfg: DeviceSessionConfig,
  now: Date,
  requestId: string | null
): Promise<ExchangeResult> {
  return guarded("exchange", async () => {
    const h = await sha256Hex(presented);
    const found = (
      await db
        .select({ device: deviceSessions, user: userColumns })
        .from(deviceSessions)
        .innerJoin(users, eq(users.id, deviceSessions.userId))
        .where(or(eq(deviceSessions.tokenHash, h), eq(deviceSessions.prevTokenHash, h)))
        .limit(1)
    )[0];

    if (!found || found.device.revokedAt !== null) return { ok: false, reason: "invalid" };
    const row = found.device;
    const isCurrent = row.tokenHash === h;

    if (!isCurrent && row.prevTokenRetired) {
      await revokeAsSystem(db, found, "reuse_detected", now, requestId);
      return { ok: false, reason: "invalid" };
    }
    const expired = expiredReason(row, cfg, now);
    if (expired !== null) {
      await revokeAsSystem(db, found, expired, now, requestId);
      return { ok: false, reason: "invalid" };
    }

    const deviceToken = newToken();
    const sessionToken = newToken();
    const [newTokenHash, newSessionHash] = await Promise.all([sha256Hex(deviceToken), sha256Hex(sessionToken)]);
    const sessionExpiresAt = new Date(now.getTime() + cfg.sessionTtlMs).toISOString();
    const common = {
      tokenHash: newTokenHash,
      sessionHash: newSessionHash,
      sessionExpiresAt,
      lastSeenAt: now.toISOString(),
    };

    const rows = isCurrent
      ? // (A) the current token: it becomes the previous one, not yet retired.
        await db
          .update(deviceSessions)
          .set({ ...common, prevTokenHash: sql`${deviceSessions.tokenHash}`, prevTokenRetired: false })
          .where(and(eq(deviceSessions.id, row.id), eq(deviceSessions.tokenHash, h), isNull(deviceSessions.revokedAt)))
          .returning({ id: deviceSessions.id })
      : // (B) the previous token, not retired: the reply to the last exchange never arrived.
        await db
          .update(deviceSessions)
          .set(common)
          .where(
            and(
              eq(deviceSessions.id, row.id),
              eq(deviceSessions.prevTokenHash, h),
              eq(deviceSessions.prevTokenRetired, false),
              isNull(deviceSessions.revokedAt)
            )
          )
          .returning({ id: deviceSessions.id });

    if (rows.length === 0) return { ok: false, reason: "conflict" };
    return { ok: true, credentials: { deviceId: row.id, deviceToken, sessionToken, sessionExpiresAt } };
  });
}

// --- 6.3 Authenticate ---

/**
 * The actor for a session token, or null. An expired device is revoked on the way (idle or
 * max_age). The user's role comes from the join on every call.
 */
export async function authenticateSession(
  db: Db,
  sessionToken: string,
  cfg: DeviceSessionConfig,
  now: Date,
  requestId: string | null
): Promise<Actor | null> {
  return guarded("authenticate", async () => {
    const hs = await sha256Hex(sessionToken);
    const found = (
      await db
        .select({ device: deviceSessions, user: userColumns })
        .from(deviceSessions)
        .innerJoin(users, eq(users.id, deviceSessions.userId))
        .where(eq(deviceSessions.sessionHash, hs))
        .limit(1)
    )[0];

    if (!found || found.device.revokedAt !== null) return null;
    const row = found.device;

    const expired = expiredReason(row, cfg, now);
    if (expired !== null) {
      await revokeAsSystem(db, found, expired, now, requestId);
      return null;
    }
    if (!(Date.parse(row.sessionExpiresAt) > now.getTime())) return null;

    const stale = now.getTime() - Date.parse(row.lastSeenAt) > TOUCH_INTERVAL_MS;
    const retirePrev = row.prevTokenHash !== null && !row.prevTokenRetired;
    if (stale || retirePrev) {
      // `session_hash` pins the touch to the session that was read: an exchange that rotated in
      // between must not have its new previous token retired (M6). Matching nothing is fine.
      await db
        .update(deviceSessions)
        .set({ lastSeenAt: now.toISOString(), prevTokenRetired: true })
        .where(
          and(eq(deviceSessions.id, row.id), eq(deviceSessions.sessionHash, hs), isNull(deviceSessions.revokedAt))
        );
    }

    return {
      id: found.user.id,
      email: found.user.email,
      name: found.user.name,
      role: found.user.role,
      channel: "device_session",
      clientId: row.id,
      clientName: row.label,
      requestId,
    };
  });
}

// --- 6.4 End, revoke, list ---

/** Most values of each kind sent in one query, so the bound parameters stay under D1's limit. */
const END_CHUNK = 30;
/** Values per cookie name that sign-out considers; the rest are ignored. */
const MAX_END_VALUES = 200;

function uniqueNonEmpty(values: string[]): string[] {
  return [...new Set(values.filter((v) => v.length > 0))];
}

/**
 * Sign-out: end every active device that any presented value matches, as `token_hash`,
 * `prev_token_hash` or `session_hash` (F3, L1). A value that matches nothing, or a device that
 * is already revoked, is not an error. Each device ended is audited as the device's user on
 * channel `device_session`, reason `signed_out`.
 */
export async function endByCredentials(
  db: Db,
  tokens: { deviceTokens: string[]; sessionTokens: string[] },
  now: Date,
  requestId: string | null
): Promise<void> {
  // At most MAX_END_VALUES per cookie name are considered (Phase 3 security review L3, H3).
  const deviceTokens = uniqueNonEmpty(tokens.deviceTokens.slice(0, MAX_END_VALUES));
  const sessionTokens = uniqueNonEmpty(tokens.sessionTokens.slice(0, MAX_END_VALUES));
  if (deviceTokens.length === 0 && sessionTokens.length === 0) return;

  return guarded("end", async () => {
    const deviceHashes = await Promise.all(deviceTokens.map(sha256Hex));
    const sessionHashes = await Promise.all(sessionTokens.map(sha256Hex));

    const found = new Map<string, RowWithUser>();
    const chunks = Math.max(Math.ceil(deviceHashes.length / END_CHUNK), Math.ceil(sessionHashes.length / END_CHUNK));
    for (let i = 0; i < chunks; i++) {
      const dev = deviceHashes.slice(i * END_CHUNK, (i + 1) * END_CHUNK);
      const ses = sessionHashes.slice(i * END_CHUNK, (i + 1) * END_CHUNK);
      const matches: SQL[] = [];
      if (dev.length) {
        matches.push(inArray(deviceSessions.tokenHash, dev), inArray(deviceSessions.prevTokenHash, dev));
      }
      if (ses.length) matches.push(inArray(deviceSessions.sessionHash, ses));
      const rows = await db
        .select({ device: deviceSessions, user: userColumns })
        .from(deviceSessions)
        .innerJoin(users, eq(users.id, deviceSessions.userId))
        .where(and(isNull(deviceSessions.revokedAt), or(...matches)));
      for (const r of rows) found.set(r.device.id, r);
    }
    if (found.size === 0) return;

    const nowIso = now.toISOString();
    const items: BatchItem<"sqlite">[] = [];
    for (const { device, user } of found.values()) {
      items.push(...revocationItems(db, systemActor(user, device, requestId), device, "signed_out", nowIso));
    }
    await db.batch(items as BatchList);
  });
}

/**
 * End one device from a list (TDD 6.4, M4). `self` matches only the caller's own devices (an
 * admin's too), reason `user`. `admin` needs an admin, matches any device, reason `admin`.
 * Unknown, foreign (for self) or already revoked is `not_found`. The audit actor is the caller.
 */
export async function revokeDevice(
  db: Db,
  actor: Actor,
  deviceId: string,
  scope: "self" | "admin",
  now: Date
): Promise<void> {
  if (scope === "admin" && !isAdmin(actor)) throw new ServiceError("forbidden", "Forbidden");
  const reason: RevokeReason = scope === "admin" ? "admin" : "user";

  await guarded("revoke", async () => {
    const device = (
      await db
        .select({
          id: deviceSessions.id,
          userId: deviceSessions.userId,
          label: deviceSessions.label,
          lastSeenAt: deviceSessions.lastSeenAt,
        })
        .from(deviceSessions)
        .where(
          and(
            eq(deviceSessions.id, deviceId),
            isNull(deviceSessions.revokedAt),
            scope === "self" ? eq(deviceSessions.userId, actor.id) : undefined
          )
        )
        .limit(1)
    )[0];
    if (!device) throw new ServiceError("not_found", "Device not found");

    const results = await db.batch(revocationItems(db, actor, device, reason, now.toISOString()));
    // The UPDATE matched nothing: another request revoked it between the read and the batch.
    if (results[0].length === 0) throw new ServiceError("not_found", "Device not found");
  });
}

/** The user's active devices, most recently used first. */
export async function listDevices(
  db: Db,
  userId: string,
  currentDeviceId: string | null,
  cfg: DeviceSessionConfig,
  now: Date
): Promise<DeviceView[]> {
  return guarded("list", async () => {
    const rows = await db
      .select()
      .from(deviceSessions)
      .where(and(eq(deviceSessions.userId, userId), activeWhere(cfg, now)))
      .orderBy(desc(deviceSessions.lastSeenAt), asc(deviceSessions.id));
    return rows.map((r) => viewOf(r, currentDeviceId, cfg));
  });
}

/** Every user's active devices, most recently used first. Admin only. */
export async function listAllDevices(
  db: Db,
  actor: Actor,
  cfg: DeviceSessionConfig,
  now: Date
): Promise<Array<DeviceView & { userId: string; userName: string; userEmail: string }>> {
  if (!isAdmin(actor)) throw new ServiceError("forbidden", "Forbidden");
  return guarded("list all", async () => {
    const rows = await db
      .select({ device: deviceSessions, user: userColumns })
      .from(deviceSessions)
      .innerJoin(users, eq(users.id, deviceSessions.userId))
      .where(activeWhere(cfg, now))
      .orderBy(desc(deviceSessions.lastSeenAt), asc(deviceSessions.id));
    return rows.map(({ device, user }) => ({
      ...viewOf(device, actor.channel === "device_session" ? actor.clientId : null, cfg),
      userId: user.id,
      userName: user.name,
      userEmail: user.email,
    }));
  });
}

function viewOf(row: SessionRow, currentDeviceId: string | null, cfg: DeviceSessionConfig): DeviceView {
  return {
    id: row.id,
    label: row.label,
    createdAt: row.createdAt,
    lastSeenAt: row.lastSeenAt,
    expiresAt: expiresAtOf(row, cfg),
    current: currentDeviceId !== null && row.id === currentDeviceId,
  };
}
