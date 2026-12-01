import { sqliteTable, text, real, integer, index } from "drizzle-orm/sqlite-core";

export const users = sqliteTable("users", {
  id: text("id").primaryKey(),
  email: text("email").notNull().unique(),
  name: text("name").notNull(),
  passwordHash: text("password_hash"),
  googleId: text("google_id").unique(),
  avatarUrl: text("avatar_url"),
  role: text("role").notNull().default("viewer"), // admin, editor, viewer
  createdAt: text("created_at").notNull(),
  updatedAt: text("updated_at").notNull(),
});

export const userEmails = sqliteTable("user_emails", {
  id: text("id").primaryKey(),
  userId: text("user_id")
    .notNull()
    .references(() => users.id, { onDelete: "cascade" }),
  email: text("email").notNull().unique(),
  isPrimary: integer("is_primary", { mode: "boolean" }).notNull().default(false),
  createdAt: text("created_at").notNull(),
});

export const accountLinkTokens = sqliteTable("account_link_tokens", {
  id: text("id").primaryKey(),
  userId: text("user_id")
    .notNull()
    .references(() => users.id, { onDelete: "cascade" }),
  token: text("token").notNull().unique(),
  expiresAt: text("expires_at").notNull(),
  createdAt: text("created_at").notNull(),
});

export const serviceIdentities = sqliteTable("service_identities", {
  id: text("id").primaryKey(),
  cfAccessSubject: text("cf_access_subject").notNull().unique(),
  commonName: text("common_name").notNull(),
  userId: text("user_id")
    .notNull()
    .references(() => users.id, { onDelete: "cascade" }),
  createdAt: text("created_at").notNull(),
});

export const trips = sqliteTable("trips", {
  id: text("id").primaryKey(),
  name: text("name").notNull(),
  destination: text("destination"),
  startDate: text("start_date"),
  endDate: text("end_date"),
  description: text("description"),
  splitwiseGroupId: text("splitwise_group_id"),
  createdAt: text("created_at").notNull(),
  updatedAt: text("updated_at").notNull(),
});

export const participants = sqliteTable("participants", {
  id: text("id").primaryKey(),
  tripId: text("trip_id")
    .notNull()
    .references(() => trips.id, { onDelete: "cascade" }),
  userId: text("user_id"),
  email: text("email"),
  name: text("name").notNull(),
  role: text("role").notNull(), // Owner, Editor, Viewer
  traveling: integer("traveling", { mode: "boolean" }).notNull().default(false),
  createdAt: text("created_at").notNull(),
  updatedAt: text("updated_at").notNull(),
});

export const expenses = sqliteTable("expenses", {
  id: text("id").primaryKey(),
  tripId: text("trip_id")
    .notNull()
    .references(() => trips.id, { onDelete: "cascade" }),
  description: text("description").notNull(),
  amount: real("amount").notNull(),
  currency: text("currency").notNull(),
  category: text("category").notNull(),
  payerId: text("payer_id").references(() => participants.id),
  splitType: text("split_type").notNull(), // EQUAL, EXACT, PERCENTAGE
  createdAt: text("created_at").notNull(),
  updatedAt: text("updated_at").notNull(),
});

export const documents = sqliteTable("documents", {
  id: text("id").primaryKey(),
  tripId: text("trip_id")
    .notNull()
    .references(() => trips.id, { onDelete: "cascade" }),
  reservationId: text("reservation_id"),
  fileUrl: text("file_url").notNull(),
  documentType: text("document_type").notNull(),
  name: text("name").notNull(),
  createdAt: text("created_at").notNull(),
  updatedAt: text("updated_at").notNull(),
});

export const invites = sqliteTable("invites", {
  id: text("id").primaryKey(),
  tripId: text("trip_id")
    .notNull()
    .references(() => trips.id, { onDelete: "cascade" }),
  email: text("email"),
  name: text("name"),
  role: text("role").notNull().default("Viewer"), // Owner, Editor, Viewer
  token: text("token").notNull().unique(),
  status: text("status").notNull().default("pending"), // pending, accepted, expired
  participantId: text("participant_id").references(() => participants.id, { onDelete: "set null" }),
  invitedBy: text("invited_by")
    .notNull()
    .references(() => users.id),
  expiresAt: text("expires_at").notNull(),
  createdAt: text("created_at").notNull(),
});

export const itineraries = sqliteTable("itineraries", {
  id: text("id").primaryKey(),
  tripId: text("trip_id")
    .notNull()
    .references(() => trips.id, { onDelete: "cascade" }),
  type: text("type").notNull(), // Flight, Lodging, Rail, Car, Restaurant, Transport, Activity, Parking
  status: text("status").notNull(), // Confirmed, Pending, Cancelled
  schemaVersion: integer("schema_version").notNull().default(1),
  content: text("content", { mode: "json" }).notNull(), // Type-specific JSON document
  // Common reservation fields stored as columns for queryability
  confirmationNumber: text("confirmation_number"),
  totalCost: real("total_cost"),
  currency: text("currency"),
  notes: text("notes"),
  createdAt: text("created_at").notNull(),
  updatedAt: text("updated_at").notNull(),
});

/**
 * Append-only audit log (AUDIT_TDD 4.1). No foreign keys: rows must survive user and trip
 * deletion. `seq` is the primary key because SQLite only auto-increments an INTEGER PRIMARY
 * KEY; it is never exposed raw (the pagination cursor encodes it). `id` is the public id.
 */
export const auditEvents = sqliteTable(
  "audit_events",
  {
    seq: integer("seq").primaryKey({ autoIncrement: true }),
    id: text("id").notNull().unique(),
    createdAt: text("created_at").notNull(),
    actorUserId: text("actor_user_id"), // no FK: survives user deletion; null for backfill
    actorName: text("actor_name").notNull(),
    actorEmail: text("actor_email").notNull(),
    actorRole: text("actor_role").notNull(),
    channel: text("channel").notNull(), // web | service_token | mcp_stage1 | mcp_oauth | dev | backfill
    clientId: text("client_id"),
    clientName: text("client_name"), // OAuth client display name (mcp_oauth) or common name (service_token, mcp_stage1); null otherwise
    requestId: text("request_id"),
    tripId: text("trip_id"), // no FK: survives trip deletion; null for admin events
    entityType: text("entity_type").notNull(),
    entityId: text("entity_id").notNull(),
    entityLabel: text("entity_label").notNull(),
    action: text("action").notNull(),
    before: text("before", { mode: "json" }),
    after: text("after", { mode: "json" }),
    changes: text("changes", { mode: "json" }),
    metadata: text("metadata", { mode: "json" }),
  },
  (t) => [
    index("audit_events_trip_seq").on(t.tripId, t.seq),
    index("audit_events_entity_seq").on(t.entityType, t.entityId, t.seq),
    index("audit_events_actor_seq").on(t.actorUserId, t.seq),
  ]
);

export const deviceSessions = sqliteTable(
  "device_sessions",
  {
    id: text("id").primaryKey(),
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    label: text("label").notNull(),
    tokenHash: text("token_hash").notNull().unique(),
    prevTokenHash: text("prev_token_hash"),
    prevTokenRetired: integer("prev_token_retired", { mode: "boolean" }).notNull().default(false),
    sessionHash: text("session_hash").notNull().unique(),
    sessionExpiresAt: text("session_expires_at").notNull(),
    createdAt: text("created_at").notNull(),
    lastSeenAt: text("last_seen_at").notNull(),
    maxExpiresAt: text("max_expires_at"), // null when the absolute limit is off
    revokedAt: text("revoked_at"),
    revokedReason: text("revoked_reason"),
  },
  (t) => [
    index("device_sessions_user").on(t.userId),
    index("device_sessions_prev").on(t.prevTokenHash),
  ]
);
