// Two reservations for the same physical flight are stored as two itinerary items. Nothing in the
// stored data links them, so the timeline matches their legs at display time and draws one card.

import type { Itinerary } from "./types";

type Leg = Record<string, unknown>;

function legsOf(item: Itinerary): Leg[] {
  const legs = (item.content as Record<string, unknown>).legs;
  return Array.isArray(legs) ? (legs as Leg[]) : [];
}

const text = (v: unknown): string => (typeof v === "string" ? v : "");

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
  const rawNumber = text(leg.flightNumber).toUpperCase().replace(/[^A-Z0-9]/g, "");
  const digits = rawNumber.replace(/\D/g, "").replace(/^0+/, "");
  const number = digits || rawNumber;
  const airport = text(leg.departureAirport).trim().toUpperCase();
  const date = /^\d{4}-\d{2}-\d{2}/.exec(text(leg.departureTime))?.[0];
  if (!number || !airport || !date) return null;
  const airline = text(leg.airline).toLowerCase().replace(/[^a-z0-9]/g, "");
  return [airline, number, airport, date].join("|");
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

/**
 * A starting point for a new reservation on the same flight as one leg of `source`: that leg's
 * flight details and nothing that belongs to the other booking (travelers, seats, confirmation
 * number, cost, notes). Never saved as is; it only seeds the add form.
 */
export function reservationPrefill(source: Itinerary, legIndex: number): Itinerary {
  const leg = { ...(legsOf(source)[legIndex] ?? {}) };
  delete leg.seatAssignments;
  return {
    id: "",
    tripId: source.tripId,
    type: "Flight",
    status: "Pending",
    schemaVersion: source.schemaVersion,
    content: { legs: [leg] },
    confirmationNumber: null,
    totalCost: null,
    currency: source.currency,
    notes: null,
    createdAt: "",
    updatedAt: "",
  };
}
