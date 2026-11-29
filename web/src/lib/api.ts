import type {
  Trip,
  Participant,
  Itinerary,
  OAuthGrant,
  AdminOAuthGrant,
  OAuthClient,
  CreatedOAuthClient,
  CreateOAuthClientInput,
  AuditPage,
  AuditQuery,
  AuditEntityQuery,
  AdminAuditQuery,
} from "./types";
import { beginRequest, reportOutcome } from "./offline/connection";

const BASE = "/api";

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

/** Either of the above: request() has already moved the connection state. */
export function isConnectionChange(e: unknown): boolean {
  return isUnreachable(e) || isAccessRedirect(e);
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
 */
interface RequestOptions {
  quiet?: boolean;
}

/** Marks a non-core read: see `RequestOptions.quiet`. */
const QUIET: RequestOptions = { quiet: true };

/**
 * Sends one API request, classifies the result and reports it to the connection store.
 *
 * Reported outcome per result:
 * - `fetch` rejects, or a read times out: `unreachable` for a read, nothing for a write.
 * - Access redirect: `signin`, for reads and writes alike.
 * - 5xx: `unreachable` for a read, nothing for a write.
 * - A `quiet` read (non-core, TDD 11.7) reports no `unreachable` in either case above.
 * - Any other status, 401 included: `answer`.
 *
 * A failed write never reports `unreachable`: the form shows the error, and the next
 * read or probe decides the state.
 */
async function request<T>(path: string, init?: RequestInit, opts?: RequestOptions): Promise<T> {
  const quiet = opts?.quiet === true;
  const devEmail = import.meta.env.DEV ? localStorage.getItem(DEV_EMAIL_KEY) : null;
  const read = isRead(init);
  const callerSignal = init?.signal ?? undefined;
  const ticket = beginRequest();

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

  /** Nothing answered, or the answer did not arrive whole. The caller's own abort is passed on as it is. */
  const noAnswer = (cause: unknown): unknown => {
    if (!timedOut && callerSignal?.aborted) return cause;
    if (read && !quiet) reportOutcome("unreachable", ticket);
    return new ApiError(timedOut ? "timeout" : "network", "No connection");
  };

  try {
    let res: Response;
    try {
      res = await fetch(`${BASE}${path}`, {
        ...init,
        ...(controller ? { signal: controller.signal } : {}),
        credentials: "include",
        redirect: "manual",
        headers: {
          "Content-Type": "application/json",
          ...(devEmail ? { "X-Dev-User-Email": devEmail } : {}),
          ...init?.headers,
        },
      });
    } catch (cause) {
      throw noAnswer(cause);
    }
    // Headers arrived: the body gets its own full stall limit.
    armTimer();
    // CF Access redirects to its login page when session expires;
    // with redirect: "manual" this shows as an opaque redirect instead of a CORS error
    if (res.type === "opaqueredirect" || res.status === 0) {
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
    if (timer !== undefined) clearTimeout(timer);
    callerSignal?.removeEventListener("abort", onCallerAbort);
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
export const participants = {
  list: (tripId: string) => request<Participant[]>(`/trips/${encodeURIComponent(tripId)}/participants`),
  create: (tripId: string, data: Partial<Participant>) =>
    request<Participant>(`/trips/${encodeURIComponent(tripId)}/participants`, {
      method: "POST",
      body: JSON.stringify(data),
    }),
  update: (tripId: string, participantId: string, data: Partial<Participant>) =>
    request<Participant>(`/trips/${encodeURIComponent(tripId)}/participants/${encodeURIComponent(participantId)}`, {
      method: "PUT",
      body: JSON.stringify(data),
    }),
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

export const account = {
  getMe: () => request<MeResponse>("/auth/me"),
  updateProfile: (data: { name: string }) =>
    request<MeResponse>("/auth/me", { method: "PUT", body: JSON.stringify(data) }),
  generateLinkToken: () =>
    request<{ token: string; expiresAt: string }>("/auth/me/link-token", { method: "POST" }),
  previewLinkToken: (token: string) =>
    request<LinkPreview>("/auth/me/link-preview", { method: "POST", body: JSON.stringify({ token }) }),
  consumeLinkToken: (token: string) =>
    request<MeResponse>("/auth/me/link", { method: "POST", body: JSON.stringify({ token }) }),
  removeEmail: (emailId: string) =>
    request<EmailEntry[]>(`/auth/me/emails/${encodeURIComponent(emailId)}`, { method: "DELETE" }),
  setPrimaryEmail: (emailId: string) =>
    request<EmailEntry[]>(`/auth/me/emails/${encodeURIComponent(emailId)}/primary`, { method: "PUT" }),

  // Connected apps (OAuth grants). Empty list when OAuth is not configured.
  listGrants: () => request<OAuthGrant[]>("/auth/me/grants", undefined, QUIET),
  revokeGrant: (grantId: string) =>
    request<void>(`/auth/me/grants/${encodeURIComponent(grantId)}`, { method: "DELETE" }),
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
  create: (tripId: string, data: { name?: string; participantId?: string }) =>
    request<Invite>(`/trips/${encodeURIComponent(tripId)}/invites`, {
      method: "POST",
      body: JSON.stringify(data),
    }),
  revoke: (tripId: string, inviteId: string) =>
    request<void>(`/trips/${encodeURIComponent(tripId)}/invites/${encodeURIComponent(inviteId)}`, { method: "DELETE" }),
  getInfo: (token: string) => request<InviteInfo>(`/auth/invite/${encodeURIComponent(token)}`, undefined, QUIET),
  accept: (token: string) =>
    request<{ user: { id: string; email: string; name: string; role: string } }>(
      `/auth/invite/${encodeURIComponent(token)}/accept`,
      { method: "POST" }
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
    request<AppUser>("/admin/users", { method: "POST", body: JSON.stringify(data) }),
  updateUser: (id: string, data: { name?: string; role?: string }) =>
    request<AppUser>(`/admin/users/${encodeURIComponent(id)}`, { method: "PUT", body: JSON.stringify(data) }),
  deleteUser: (id: string) => request<void>(`/admin/users/${encodeURIComponent(id)}`, { method: "DELETE" }),
  mergeUsers: (keepUserId: string, mergeUserId: string) =>
    request<AppUser & { emails: EmailEntry[] }>("/admin/users/merge", {
      method: "POST",
      body: JSON.stringify({ keepUserId, mergeUserId }),
    }),

  listServiceIdentities: () => request<ServiceIdentity[]>("/admin/service-identities", undefined, QUIET),
  createServiceIdentity: (data: { cfAccessSubject: string; commonName: string; userId: string }) =>
    request<ServiceIdentity>("/admin/service-identities", {
      method: "POST",
      body: JSON.stringify(data),
    }),
  deleteServiceIdentity: (id: string) =>
    request<void>(`/admin/service-identities/${encodeURIComponent(id)}`, { method: "DELETE" }),

  // OAuth grants and clients. Lists are empty when OAuth is not configured;
  // mutations then fail with OAUTH_NOT_CONFIGURED (see oauthErrorMessage).
  listGrants: () => request<AdminOAuthGrant[]>("/admin/grants", undefined, QUIET),
  revokeGrant: (userId: string, grantId: string) =>
    request<void>(
      `/admin/grants/${encodeURIComponent(userId)}/${encodeURIComponent(grantId)}`,
      { method: "DELETE" }
    ),
  listOAuthClients: () => request<OAuthClient[]>("/admin/oauth-clients", undefined, QUIET),
  createOAuthClient: (data: CreateOAuthClientInput) =>
    request<CreatedOAuthClient>("/admin/oauth-clients", {
      method: "POST",
      body: JSON.stringify(data),
    }),
  deleteOAuthClient: (clientId: string) =>
    request<void>(`/admin/oauth-clients/${encodeURIComponent(clientId)}`, { method: "DELETE" }),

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
