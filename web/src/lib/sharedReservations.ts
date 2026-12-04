// Two reservations for the same flight, train, hotel stay or tour are stored as two itinerary items.
// Nothing in the stored data links them, so the timeline matches them at display time and draws
// one card with a row per reservation.

import type { Itinerary } from "./types";

type Leg = Record<string, unknown>;

function legsOf(item: Itinerary): Leg[] {
  const legs = (item.content as Record<string, unknown>).legs;
  return Array.isArray(legs) ? (legs as Leg[]) : [];
}

const text = (v: unknown): string => (typeof v === "string" ? v : "");

/** A name as typed, case, spacing and punctuation aside. */
const norm = (v: unknown): string => text(v).toLowerCase().replace(/[^\p{L}\p{N}]/gu, "");

/** A flight or train number by its digits, so "DL264", "DL 264" and "264" are one service. */
function serviceNumber(v: unknown): string {
  const raw = text(v).toUpperCase().replace(/[^A-Z0-9]/g, "");
  return raw.replace(/\D/g, "").replace(/^0+/, "") || raw;
}

const dateOf = (v: unknown): string | undefined => /^\d{4}-\d{2}-\d{2}/.exec(text(v))?.[0];
const minuteOf = (v: unknown): string | undefined => /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/.exec(text(v))?.[0];

/**
 * Identity of the physical flight a leg is on: airline, flight number, departure airport and
 * departure date. Null when the leg lacks any of the last three, so a half-filled leg never merges.
 *
 * The flight number is compared by its digits, so "DL264", "DL 264" and "264" under the same
 * airline are one flight. The airline is compared as typed (case and punctuation aside): "Delta"
 * and "DL" do not match.
 */
export function flightLegKey(item: Itinerary, legIndex: number): string | null {
  if (item.type !== "Flight") return null;
  const leg = legsOf(item)[legIndex];
  if (!leg) return null;
  const number = serviceNumber(leg.flightNumber);
  const airport = text(leg.departureAirport).trim().toUpperCase();
  const date = dateOf(leg.departureTime);
  if (!number || !airport || !date) return null;
  return ["flight", norm(leg.airline), number, airport, date].join("|");
}

/** What a timeline entry shows of its item, as far as matching needs it. */
export interface EntryPart {
  /** The entry's display type: the item type, or "Lodging-arrival" / "Lodging-departure". */
  displayType: string;
  /** Flight entries: the leg this entry draws. */
  legIndex?: number;
  /** The time lines the entry's card shows. */
  timeLabels: string[];
}

/**
 * Identity of what a timeline entry is a reservation FOR, or null when the entry never merges.
 * Entries of non-cancelled items with equal keys draw as one card.
 *
 * - Flight: per leg, see flightLegKey.
 * - Rail: operator, train number, departure station and departure date.
 * - Transport: operator, departure location and departure time to the minute (no service number
 *   to go by, so the time must agree exactly).
 * - Activity: name and start time to the minute.
 * - Lodging: check-in and check-out match separately, on the property name and the time lines the
 *   card shows. Two bookings that arrive at different times stay two cards, each at its own place
 *   in the day.
 * - Car, Parking, Restaurant: never. Two bookings there are two cars, two spaces, two tables.
 */
export function sharedEntryKey(item: Itinerary, part: EntryPart): string | null {
  const c = item.content as Record<string, unknown>;
  switch (part.displayType) {
    case "Flight":
      return part.legIndex == null ? null : flightLegKey(item, part.legIndex);
    case "Rail": {
      const number = serviceNumber(c.trainNumber);
      const station = norm(c.departureStation);
      const date = dateOf(c.departureTime);
      if (!number || !station || !date) return null;
      return ["rail", norm(c.trainOperator), number, station, date].join("|");
    }
    case "Transport": {
      const operator = norm(c.operator);
      const from = norm(c.departureLocation);
      const time = minuteOf(c.departureTime);
      if (!operator || !from || !time) return null;
      return ["transport", operator, from, time].join("|");
    }
    case "Activity": {
      const name = norm(c.name);
      const time = minuteOf(c.startTime);
      if (!name || !time) return null;
      return ["activity", name, time].join("|");
    }
    case "Lodging-arrival":
    case "Lodging-departure": {
      const name = norm(c.propertyName);
      const times = part.timeLabels.filter(Boolean);
      if (!name || !times.length) return null;
      return [part.displayType, name, ...times].join("|");
    }
    default:
      return null;
  }
}

/**
 * Collects entries with the same key into one cluster, placed where its first member was. Entries
 * with a null key stay alone. Order is otherwise kept.
 */
export function clusterByKey<T>(entries: T[], keyOf: (entry: T) => string | null): T[][] {
  const clusters: T[][] = [];
  const byKey = new Map<string, T[]>();
  for (const entry of entries) {
    const key = keyOf(entry);
    const existing = key === null ? undefined : byKey.get(key);
    if (existing) {
      existing.push(entry);
      continue;
    }
    const cluster = [entry];
    clusters.push(cluster);
    if (key !== null) byKey.set(key, cluster);
  }
  return clusters;
}

/** Content that belongs to one booking rather than to the flight, train, stay or tour itself. */
const BOOKING_KEYS = ["travelers", "seatAssignments", "roomType", "roomTypeShort", "boardBasis", "numberOfGuests"];

/**
 * A starting point for a new reservation for the same thing as `source` (for a flight, as its leg
 * `legIndex`): the shared details and nothing that belongs to the other booking (travelers, seats,
 * room, confirmation number, cost, notes). Never saved as is; it only seeds the add form.
 */
export function reservationPrefill(source: Itinerary, legIndex = 0): Itinerary {
  let content: Record<string, unknown>;
  if (source.type === "Flight") {
    const leg = { ...(legsOf(source)[legIndex] ?? {}) };
    delete leg.seatAssignments;
    content = { legs: [leg] };
  } else {
    content = { ...(source.content as Record<string, unknown>) };
    for (const key of BOOKING_KEYS) delete content[key];
  }
  return {
    id: "",
    tripId: source.tripId,
    type: source.type,
    status: "Pending",
    schemaVersion: source.schemaVersion,
    content,
    confirmationNumber: null,
    totalCost: null,
    currency: source.currency,
    notes: null,
    createdAt: "",
    updatedAt: "",
  };
}
