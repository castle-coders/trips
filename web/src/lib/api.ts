import type {
  Trip,
  Participant,
  Itinerary,
  OAuthGrant,
  AdminOAuthGrant,
  Device,
  AdminDevice,
  OAuthClient,
  CreatedOAuthClient,
  CreateOAuthClientInput,
  AuditPage,
  AuditQuery,
  AuditEntityQuery,
  AdminAuditQuery,
} from "./types";
import { beginRequest, reportOutcome } from "./offline/connection";
import { INSTALLED } from "./offline/env";
import { clearDeviceEnrolled, getDeviceEnrolled, getDeviceExchangedAt, getDeviceUser } from "./offline/flags";
import {
  currentMount,
  deviceMarker,
  endDevice,
  exchange,
  exchangeGeneration,
  exchangeSettled,
  forgetRefusedDevice,
  isDeviceEnding,
  isTimeoutError,
  type Mount,
} from "./deviceSession";

const BASE = "/api";
/** The entrance the installed app uses once its device is enrolled (DEVICE_SESSION_TDD 10.2). */
const DEVICE_BASE = "/api/device";
/** The message of an Access redirect on a step-up call (TDD 10.2): shown with a "Sign in" button. */
const STEP_UP_MESSAGE = "Sign in again to do this";
/** A request is repeated at most twice in all (TDD 10.2, N4). */
const MAX_REPEATS = 2;

export const DEV_EMAIL_KEY = "dev_user_email";

/**
 * Why a request failed.
 * - `network`: `fetch` rejected, so nothing answered.
 * - `timeout`: a read stalled for READ_TIMEOUT_MS before its headers or before its body.
 * - `access_redirect`: Cloudflare Access answered with its login redirect, so there is no session.
 * - `http`: the API answered with a non-2xx status, carried in `status`.
 */
export type ApiFailure = "network" | "timeout" | "access_redirect" | "http";

export class ApiError extends Error {
  readonly kind: ApiFailure;
  readonly status: number | undefined;
  constructor(kind: ApiFailure, message: string, status?: number) {
    super(message);
    this.name = "ApiError";
    this.kind = kind;
    this.status = status;
  }
}

/** How long a read may stall, before the headers and again before the body, before it counts as no connection. Writes have no timeout. */
export const READ_TIMEOUT_MS = 5000;

/** Network failure, read timeout, or a 5xx answer. */
export function isUnreachable(e: unknown): boolean {
  if (!(e instanceof ApiError)) return false;
  if (e.kind === "network" || e.kind === "timeout") return true;
  return e.kind === "http" && e.status !== undefined && e.status >= 500 && e.status <= 599;
}

export function isAccessRedirect(e: unknown): boolean {
  return e instanceof ApiError && e.kind === "access_redirect";
}

/**
 * True for the Access redirect of a step-up call (TDD 10.2): the device session is fine and only
 * this action needs a fresh Access sign-in. `request()` reported nothing for it.
 */
export function isStepUpNeeded(e: unknown): boolean {
  return isAccessRedirect(e) && (e as ApiError).message === STEP_UP_MESSAGE;
}

/** Either of the above: request() has already moved the connection state. A step-up redirect moved nothing. */
export function isConnectionChange(e: unknown): boolean {
  return isUnreachable(e) || (isAccessRedirect(e) && !isStepUpNeeded(e));
}

/** A read is a request with no method, or GET. Everything else is a write. */
function isRead(init?: RequestInit): boolean {
  return (init?.method ?? "GET").toUpperCase() === "GET";
}

/**
 * Options of `request()`.
 * - `quiet`: a failure of this read (no answer, timeout, 5xx) does not report `unreachable`. Set by the
 *   wrappers of every read that is not a core read (TDD 11.7). It still times out, still reports
 *   `answer` and `signin`, and throws the same error. Writes ignore it: they never report `unreachable`.
 * - `mount`: the entrance. Default `currentMount()`: the device entrance only in the installed app with
 *   an enrolled device, the Access entrance otherwise. A tab never uses the device entrance.
 * - `noExchange`: a gate `401` on the device entrance is not exchanged (a repeat).
 * - `fallback`: a refusal on the device entrance reports no outcome (`resolveIdentity` only).
 * - `onFallback`: called when the entrance turned out to be off (or Access answered on it) and the request is
 *   about to be repeated on the Access entrance, whose answer is then final (`resolveIdentity` only, G8).
 * - `stepUp`: a route that needs the Access entrance (DEVICE_SESSION_TDD 7.2). An Access redirect reports
 *   nothing and throws `ApiError("access_redirect", "Sign in again to do this")`.
 */
interface RequestOptions {
  quiet?: boolean;
  mount?: Mount;
  noExchange?: boolean;
  fallback?: boolean;
  onFallback?: () => void;
  stepUp?: boolean;
}

/** Marks a non-core read: see `RequestOptions.quiet`. */
const QUIET: RequestOptions = { quiet: true };
/** A call that is not on the device entrance's allow-list (invite pages, TDD 7.1). */
const ACCESS: RequestOptions = { mount: "access" };
/** A route that needs a fresh Access sign-in (TDD 7.2, F1/F2). */
const STEP_UP: RequestOptions = { mount: "access", stepUp: true };

/**
 * Sends one API request, classifies the result and reports it to the connection store.
 *
 * Reported outcome per result:
 * - `fetch` rejects, or a read times out: `unreachable` for a read, nothing for a write.
 * - Access redirect: `signin`, for reads and writes alike (a step-up call reports nothing).
 * - 5xx: `unreachable` for a read, nothing for a write.
 * - A `quiet` read (non-core, TDD 11.7) reports no `unreachable` in either case above.
 * - Any other status, 401 included: `answer`.
 *
 * A failed write never reports `unreachable`: the form shows the error, and the next
 * read or probe decides the state.
 *
 * On the device entrance (DEVICE_SESSION_TDD 10.2) a `401` that carries `X-Trips-Device: session`
 * is exchanged once (`exchange()`), and the request is repeated once. A refused device is thrown as
 * `access_redirect` and reports `signin`, exactly as an expired Access session. A device entrance
 * that is switched off, or an Access redirect on it, removes the flag and repeats once on the
 * Access entrance. `repeats` counts the repeats already made; it is not part of the public options.
 */
async function request<T>(
  path: string,
  init?: RequestInit,
  opts?: RequestOptions,
  repeats = 0,
): Promise<T> {
  const quiet = opts?.quiet === true;
  const fallback = opts?.fallback === true;
  const stepUp = opts?.stepUp === true;
  const onFallback = opts?.onFallback;
  // A tab never uses the device entrance, whatever the option says.
  const mount: Mount = INSTALLED ? (opts?.mount ?? currentMount()) : "access";
  const onDevice = mount === "device";
  const read = isRead(init);
  const callerSignal = init?.signal ?? undefined;

  // An exchange running in this page comes first, so a read cannot time out while it waits.
  if (onDevice) await exchangeSettled();

  const ticket = beginRequest();
  const devEmail = import.meta.env.DEV && !onDevice ? localStorage.getItem(DEV_EMAIL_KEY) : null;
  // What this request was sent under, to tell later what changed while it was in flight.
  const sentCounter = onDevice ? getDeviceExchangedAt() : 0;
  const sentGeneration = onDevice ? exchangeGeneration() : 0;
  const sentEnrolled = onDevice ? getDeviceEnrolled() : null;

  // Reads only: one controller that aborts on the timeout or on the caller's own signal.
  const controller = read ? new AbortController() : undefined;
  let timedOut = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const onCallerAbort = () => controller?.abort(callerSignal?.reason);
  if (controller) {
    if (callerSignal?.aborted) onCallerAbort();
    else callerSignal?.addEventListener("abort", onCallerAbort, { once: true });
  }
  /** (Re)starts the stall timer: once for the headers, again for the body. Reads only. */
  const armTimer = () => {
    if (!controller) return;
    if (timer !== undefined) clearTimeout(timer);
    timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, READ_TIMEOUT_MS);
  };
  armTimer();
  const cleanup = () => {
    if (timer !== undefined) clearTimeout(timer);
    timer = undefined;
    callerSignal?.removeEventListener("abort", onCallerAbort);
  };

  /** Nothing answered, or the answer did not arrive whole. The caller's own abort is passed on as it is. */
  const noAnswer = (cause: unknown): unknown => {
    if (!timedOut && callerSignal?.aborted) return cause;
    if (read && !quiet) reportOutcome("unreachable", ticket);
    return new ApiError(timedOut ? "timeout" : "network", "No connection");
  };

  /** A new `request()` after this one is cleaned up: its own ticket, its own stall limit. */
  const repeat = (next: RequestOptions): Promise<T> => {
    cleanup();
    return request<T>(path, init, { quiet, fallback, stepUp, onFallback, ...next }, repeats + 1);
  };

  /** A refused device looks like an expired Access session: `signin`, unless `fallback`. */
  const refusedDevice = (reportTicket: number): ApiError => {
    if (!fallback) reportOutcome("signin", reportTicket);
    return new ApiError("access_redirect", "Unauthorized");
  };

  /** A gate `401` (TDD 10.2): what became of the device while the request was in flight. */
  const gateRefused = async (): Promise<T> => {
    // Another window or a sign-out ended the device, or another window enrolled afresh (N6), or a
    // sign-out is running (G6): no request goes to the device entrance.
    const unchanged = () => {
      const now = getDeviceEnrolled();
      return now !== null && now === sentEnrolled && !isDeviceEnding();
    };
    if (!unchanged()) throw refusedDevice(ticket);
    const canRepeat = repeats < MAX_REPEATS;
    // This page renewed after the request left: repeat without exchanging.
    if (exchangeGeneration() !== sentGeneration && canRepeat) {
      return repeat({ mount: "device", noExchange: true });
    }
    if (opts?.noExchange === true || !canRepeat) {
      forgetRefusedDevice();
      throw refusedDevice(ticket);
    }
    // The exchange's own outcome is reported with a ticket taken when it starts (N4).
    cleanup();
    const exchangeTicket = beginRequest();
    let result: Awaited<ReturnType<typeof exchange>>;
    try {
      result = await exchange(sentCounter);
    } catch (cause) {
      if (read && !quiet) reportOutcome("unreachable", exchangeTicket);
      throw new ApiError(isTimeoutError(cause) ? "timeout" : "network", "No connection");
    }
    if (result === "renewed") {
      // The flag may have changed while the exchange ran (G6): then nothing is sent.
      if (!unchanged()) throw refusedDevice(exchangeTicket);
      return repeat({ mount: "device", noExchange: true });
    }
    if (result === "off") {
      onFallback?.();
      return repeat({ mount: "access" });
    }
    if (result === "refused") throw refusedDevice(exchangeTicket);
    // Any other answer (403, 429, 5xx): the device was not refused, the flag stays.
    if (result.failed < 500 || result.failed > 599) reportOutcome("answer", exchangeTicket);
    else if (read && !quiet) reportOutcome("unreachable", exchangeTicket);
    // A 4xx but 429 carries no status, so no page reads it as "the trip is gone" (G7). 429 and 5xx keep theirs.
    const keepStatus = result.failed === 429 || (result.failed >= 500 && result.failed <= 599);
    throw new ApiError("http", `Request failed: ${result.failed}`, keepStatus ? result.failed : undefined);
  };

  try {
    let res: Response;
    try {
      res = await fetch(`${onDevice ? DEVICE_BASE : BASE}${path}`, {
        ...init,
        ...(controller ? { signal: controller.signal } : {}),
        credentials: "include",
        redirect: "manual",
        headers: {
          "Content-Type": "application/json",
          ...(onDevice ? { "X-Trips-Client": "pwa" } : {}),
          ...(devEmail ? { "X-Dev-User-Email": devEmail } : {}),
          ...init?.headers,
        },
      });
    } catch (cause) {
      throw noAnswer(cause);
    }
    // Headers arrived: the body gets its own full stall limit.
    armTimer();
    const opaque = res.type === "opaqueredirect" || res.status === 0;
    if (onDevice) {
      const marker = deviceMarker(res);
      // Switched off (the wrapper's marked 404) or no Bypass application (Access answered on the
      // device path): there is no device entrance. Forget the device and ask the Access entrance.
      if (opaque || (res.status === 404 && marker === "off")) {
        clearDeviceEnrolled();
        onFallback?.();
        return await repeat({ mount: "access" });
      }
      if (res.status === 401 && marker === "session") return await gateRefused();
    }
    // CF Access redirects to its login page when session expires;
    // with redirect: "manual" this shows as an opaque redirect instead of a CORS error
    if (opaque) {
      // A step-up call reports nothing: the session is fine, only this action needs a fresh sign-in.
      if (stepUp) throw new ApiError("access_redirect", STEP_UP_MESSAGE);
      reportOutcome("signin", ticket);
      throw new ApiError("access_redirect", "Unauthorized");
    }
    if (res.status === 204) {
      reportOutcome("answer", ticket);
      return undefined as T;
    }
    if (res.status === 401) {
      reportOutcome("answer", ticket);
      throw new ApiError("http", "Unauthorized", 401);
    }
    if (!res.ok) {
      const body = await res.json().catch(() => ({}));
      if (res.status < 500 || res.status > 599) reportOutcome("answer", ticket);
      else if (read && !quiet) reportOutcome("unreachable", ticket);
      throw new ApiError("http", body.error || `Request failed: ${res.status}`, res.status);
    }
    let data: T;
    try {
      // Awaited here so the stall limit also covers the body.
      data = await res.json();
    } catch (cause) {
      // The API answered, but not with JSON: still an answer, and the error is passed on as before.
      if (cause instanceof SyntaxError) {
        reportOutcome("answer", ticket);
        throw cause;
      }
      throw noAnswer(cause);
    }
    reportOutcome("answer", ticket);
    return data;
  } finally {
    cleanup();
  }
}

/**
 * Builds a query string from an object, dropping undefined, null and empty-string values.
 * Returns "" when nothing remains, otherwise "?a=1&b=2".
 */
function qs(params: object): string {
  const search = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) {
    if (value === undefined || value === null || value === "") continue;
    search.set(key, String(value));
  }
  const s = search.toString();
  return s ? `?${s}` : "";
}

// Trips
export const trips = {
  list: () => request<Trip[]>("/trips"),
  get: (id: string) => request<Trip>(`/trips/${encodeURIComponent(id)}`),
  create: (data: Partial<Trip>) =>
    request<Trip>("/trips", { method: "POST", body: JSON.stringify(data) }),
  update: (id: string, data: Partial<Trip>) =>
    request<Trip>(`/trips/${encodeURIComponent(id)}`, { method: "PUT", body: JSON.stringify(data) }),
  delete: (id: string) => request<void>(`/trips/${encodeURIComponent(id)}`, { method: "DELETE" }),
};

// Participants
/** True when a participant write carries a `userId` key, whatever its value (`null` included): TDD 7.2. */
function linksAccount(data: object): boolean {
  return "userId" in data;
}

export const participants = {
  list: (tripId: string) => request<Participant[]>(`/trips/${encodeURIComponent(tripId)}/participants`),
  // A `userId` key in the body links an account, which needs the Access entrance (TDD 7.2).
  create: (tripId: string, data: Partial<Participant>) =>
    request<Participant>(
      `/trips/${encodeURIComponent(tripId)}/participants`,
      { method: "POST", body: JSON.stringify(data) },
      linksAccount(data) ? STEP_UP : undefined,
    ),
  update: (tripId: string, participantId: string, data: Partial<Participant>) =>
    request<Participant>(
      `/trips/${encodeURIComponent(tripId)}/participants/${encodeURIComponent(participantId)}`,
      { method: "PUT", body: JSON.stringify(data) },
      linksAccount(data) ? STEP_UP : undefined,
    ),
  remove: (tripId: string, participantId: string) =>
    request<void>(`/trips/${encodeURIComponent(tripId)}/participants/${encodeURIComponent(participantId)}`, { method: "DELETE" }),
};

// Itineraries
export const itineraries = {
  list: (tripId: string) => request<Itinerary[]>(`/trips/${encodeURIComponent(tripId)}/itineraries`),
  get: (tripId: string, id: string) => request<Itinerary>(`/trips/${encodeURIComponent(tripId)}/itineraries/${encodeURIComponent(id)}`, undefined, QUIET),
  create: (tripId: string, data: Partial<Itinerary>) =>
    request<Itinerary>(`/trips/${encodeURIComponent(tripId)}/itineraries`, {
      method: "POST",
      body: JSON.stringify(data),
    }),
  update: (tripId: string, id: string, data: Partial<Itinerary>) =>
    request<Itinerary>(`/trips/${encodeURIComponent(tripId)}/itineraries/${encodeURIComponent(id)}`, {
      method: "PUT",
      body: JSON.stringify(data),
    }),
  delete: (tripId: string, id: string) =>
    request<void>(`/trips/${encodeURIComponent(tripId)}/itineraries/${encodeURIComponent(id)}`, { method: "DELETE" }),
};

// Audit history (Editor or Owner on the trip; the API enforces the role independently)
export const audit = {
  trip: (tripId: string, q: AuditQuery = {}) =>
    request<AuditPage>(`/trips/${encodeURIComponent(tripId)}/audit${qs(q)}`, undefined, QUIET),
  entity: (tripId: string, entityType: string, entityId: string, q: AuditEntityQuery = {}) =>
    request<AuditPage>(
      `/trips/${encodeURIComponent(tripId)}/audit/${encodeURIComponent(entityType)}/${encodeURIComponent(entityId)}${qs(q)}`,
      undefined,
      QUIET
    ),
};

// Account self-service
export interface EmailEntry {
  id: string;
  email: string;
  isPrimary: boolean;
}

export interface MeResponse {
  id: string;
  email: string;
  name: string;
  role: string;
  avatarUrl: string | null;
  emails: EmailEntry[];
}

export const LINK_TOKEN_KEY = "account_link_token";
export const LINK_TOKEN_EXPIRES_KEY = "account_link_token_expires";

export interface LinkPreview {
  destinationAccount: { name: string; email: string };
  isSelf: boolean;
}

/**
 * The identity `startSession` starts from (DEVICE_SESSION_TDD 10.3, as amended G2, G3, G8). It never enrolls.
 * 1. Device entrance, when `currentMount()` says so.
 *    - A `200` whose `id` is the `device_user` is the answer. Any other `200` (another id, or no
 *      `device_user`) ends the device (result ignored) and falls through (G2).
 *    - A refused device (`access_redirect`) falls through. An unmarked `404` or a `403` removes the flag
 *      first, then falls through (G3), so only an answer from the Access entrance can reach the
 *      `no_access` row of `startSession`.
 *    - A `429`, a `5xx`, no answer and a timeout are thrown as they are.
 *    - When the entrance was answered `off` or by an opaque redirect, `request()` already repeated the call
 *      on the Access entrance: that result, success or error, is final (G8).
 * 2. Access entrance. Errors are thrown as before.
 */
async function resolveIdentity(): Promise<MeResponse> {
  if (currentMount() === "device") {
    let repeatedOnAccess = false;
    try {
      const me = await request<MeResponse>("/auth/me", undefined, {
        mount: "device",
        fallback: true,
        onFallback: () => {
          repeatedOnAccess = true;
        },
      });
      if (repeatedOnAccess) return me;
      const user = getDeviceUser();
      if (user !== null && me.id === user) return me;
      // Another user's device, or one whose user is not known: end it and ask the Access entrance.
      endDevice().catch(() => undefined);
    } catch (e) {
      if (repeatedOnAccess || !(e instanceof ApiError)) throw e;
      if (e.kind === "access_redirect") {
        // a refused device: same as an expired Access session, so ask the Access entrance
      } else if (e.kind === "http" && e.status !== 429 && !(e.status !== undefined && e.status >= 500)) {
        // Any other answer of the device entrance (403, an unmarked 404 or 401, a failed exchange's
        // 4xx with no status, G7): it cannot answer for this app. Drop the device and ask the Access
        // entrance, so only an Access answer can ever reach `no_access` (M1, G3). 429 and 5xx are
        // transient and thrown as they are.
        clearDeviceEnrolled();
      } else {
        throw e;
      }
    }
  }
  return request<MeResponse>("/auth/me", undefined, ACCESS);
}

export const account = {
  getMe: () => request<MeResponse>("/auth/me"),
  /** `GET /auth/me` on the Access entrance only. */
  getAccessMe: () => request<MeResponse>("/auth/me", undefined, ACCESS),
  resolveIdentity,
  updateProfile: (data: { name: string }) =>
    request<MeResponse>("/auth/me", { method: "PUT", body: JSON.stringify(data) }),
  generateLinkToken: () =>
    request<{ token: string; expiresAt: string }>("/auth/me/link-token", { method: "POST" }, STEP_UP),
  previewLinkToken: (token: string) =>
    request<LinkPreview>("/auth/me/link-preview", { method: "POST", body: JSON.stringify({ token }) }, STEP_UP),
  consumeLinkToken: (token: string) =>
    request<MeResponse>("/auth/me/link", { method: "POST", body: JSON.stringify({ token }) }, STEP_UP),
  removeEmail: (emailId: string) =>
    request<EmailEntry[]>(`/auth/me/emails/${encodeURIComponent(emailId)}`, { method: "DELETE" }, STEP_UP),
  setPrimaryEmail: (emailId: string) =>
    request<EmailEntry[]>(`/auth/me/emails/${encodeURIComponent(emailId)}/primary`, { method: "PUT" }, STEP_UP),

  // Connected apps (OAuth grants). Empty list when OAuth is not configured.
  listGrants: () => request<OAuthGrant[]>("/auth/me/grants", undefined, QUIET),
  revokeGrant: (grantId: string) =>
    request<void>(`/auth/me/grants/${encodeURIComponent(grantId)}`, { method: "DELETE" }),

  // Signed-in devices (device sessions). Empty list when the feature is off.
  listDevices: () => request<Device[]>("/auth/me/devices", undefined, QUIET),
  revokeDevice: (deviceId: string) =>
    request<void>(`/auth/me/devices/${encodeURIComponent(deviceId)}`, { method: "DELETE" }),
};

// Users (authenticated, for pickers)
export interface UserSummary {
  id: string;
  email: string;
  name: string;
}

export const usersApi = {
  list: () => request<UserSummary[]>("/auth/users", undefined, QUIET),
};

// Invites
export interface Invite {
  id: string;
  tripId: string;
  participantId: string | null;
  name: string | null;
  role: string;
  token: string;
  status: string;
  invitedBy: string;
  expiresAt: string;
  createdAt: string;
}

export interface InviteInfo {
  tripName: string;
  inviterName: string;
  role: string;
  expiresAt: string;
}

export const invitesApi = {
  list: (tripId: string) => request<Invite[]>(`/trips/${encodeURIComponent(tripId)}/invites`, undefined, QUIET),
  /**
   * The same list with the tokens (H1). The device entrance answers `list` with `token: ""`; this goes to the
   * Access entrance and, for an installed app, needs a fresh sign-in: a refusal throws the step-up error.
   */
  listStepUp: (tripId: string) => request<Invite[]>(`/trips/${encodeURIComponent(tripId)}/invites`, undefined, { ...STEP_UP, quiet: true }),
  create: (tripId: string, data: { name?: string; participantId?: string }) =>
    request<Invite>(
      `/trips/${encodeURIComponent(tripId)}/invites`,
      { method: "POST", body: JSON.stringify(data) },
      STEP_UP,
    ),
  revoke: (tripId: string, inviteId: string) =>
    request<void>(`/trips/${encodeURIComponent(tripId)}/invites/${encodeURIComponent(inviteId)}`, { method: "DELETE" }),
  getInfo: (token: string) => request<InviteInfo>(`/auth/invite/${encodeURIComponent(token)}`, undefined, { ...QUIET, ...ACCESS }),
  accept: (token: string) =>
    request<{ user: { id: string; email: string; name: string; role: string } }>(
      `/auth/invite/${encodeURIComponent(token)}/accept`,
      { method: "POST" },
      ACCESS
    ),
};

// Admin
export interface AppUser {
  id: string;
  email: string;
  name: string;
  role: string;
  createdAt: string;
  updatedAt: string;
}

export interface ServiceIdentity {
  id: string;
  cfAccessSubject: string;
  commonName: string;
  userId: string;
  userName?: string;
  userEmail?: string;
  createdAt: string;
}

export const admin = {
  listUsers: () => request<AppUser[]>("/admin/users", undefined, QUIET),
  createUser: (data: { email: string; name: string; role?: string }) =>
    request<AppUser>("/admin/users", { method: "POST", body: JSON.stringify(data) }, STEP_UP),
  updateUser: (id: string, data: { name?: string; role?: string }) =>
    request<AppUser>(`/admin/users/${encodeURIComponent(id)}`, { method: "PUT", body: JSON.stringify(data) }, STEP_UP),
  deleteUser: (id: string) =>
    request<void>(`/admin/users/${encodeURIComponent(id)}`, { method: "DELETE" }, STEP_UP),
  mergeUsers: (keepUserId: string, mergeUserId: string) =>
    request<AppUser & { emails: EmailEntry[] }>(
      "/admin/users/merge",
      { method: "POST", body: JSON.stringify({ keepUserId, mergeUserId }) },
      STEP_UP,
    ),

  listServiceIdentities: () => request<ServiceIdentity[]>("/admin/service-identities", undefined, QUIET),
  createServiceIdentity: (data: { cfAccessSubject: string; commonName: string; userId: string }) =>
    request<ServiceIdentity>(
      "/admin/service-identities",
      { method: "POST", body: JSON.stringify(data) },
      STEP_UP,
    ),
  deleteServiceIdentity: (id: string) =>
    request<void>(`/admin/service-identities/${encodeURIComponent(id)}`, { method: "DELETE" }, STEP_UP),

  // OAuth grants and clients. Lists are empty when OAuth is not configured;
  // mutations then fail with OAUTH_NOT_CONFIGURED (see oauthErrorMessage).
  listGrants: () => request<AdminOAuthGrant[]>("/admin/grants", undefined, QUIET),
  revokeGrant: (userId: string, grantId: string) =>
    request<void>(
      `/admin/grants/${encodeURIComponent(userId)}/${encodeURIComponent(grantId)}`,
      { method: "DELETE" }
    ),
  listDevices: () => request<AdminDevice[]>("/admin/devices", undefined, QUIET),
  revokeDevice: (deviceId: string) =>
    request<void>(`/admin/devices/${encodeURIComponent(deviceId)}`, { method: "DELETE" }),
  listOAuthClients: () => request<OAuthClient[]>("/admin/oauth-clients", undefined, QUIET),
  createOAuthClient: (data: CreateOAuthClientInput) =>
    request<CreatedOAuthClient>(
      "/admin/oauth-clients",
      { method: "POST", body: JSON.stringify(data) },
      STEP_UP,
    ),
  deleteOAuthClient: (clientId: string) =>
    request<void>(`/admin/oauth-clients/${encodeURIComponent(clientId)}`, { method: "DELETE" }, STEP_UP),

  // Audit log across all trips and administration events; each event carries requestId.
  audit: (q: AdminAuditQuery = {}) => request<AuditPage>(`/admin/audit${qs(q)}`, undefined, QUIET),
};

// OAuth display helpers
/** Error string the API returns (503) when OAuth (Stage 2) is not configured. */
export const OAUTH_NOT_CONFIGURED = "OAuth is not configured";

/** Maps an OAuth API error to a user-facing message. */
export function oauthErrorMessage(err: unknown): string {
  const message = err instanceof Error ? err.message : String(err);
  if (message === OAUTH_NOT_CONFIGURED) return "OAuth is not configured on this server.";
  return message || "Something went wrong";
}

const OAUTH_SCOPE_LABELS: Record<string, string> = {
  "trips:read": "View",
  "trips:write": "Create & edit",
  offline_access: "Stay connected",
};

/** Plain-language label for an OAuth scope; unknown scopes are shown as-is. */
export function oauthScopeLabel(scope: string): string {
  return OAUTH_SCOPE_LABELS[scope] ?? scope;
}

/** Display name for an OAuth client, falling back to its client id. */
export function oauthAppName(item: { clientName: string | null; clientId: string }): string {
  return item.clientName?.trim() || item.clientId;
}

/** Short date for an ISO timestamp, e.g. "Oct 27, 2026". */
export function formatOAuthDate(iso: string | null): string {
  if (!iso) return "";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "";
  return d.toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric" });
}
