// Shared flights: two reservations on the same flight leg draw as one timeline card.

import { describe, expect, it } from "vitest";
import { clusterByKey, flightLegKey, reservationPrefill } from "../src/lib/flightGroups";
import type { Itinerary } from "../src/lib/types";

const leg = (overrides: Record<string, unknown> = {}) => ({
  airline: "Delta",
  flightNumber: "DL264",
  departureAirport: "JFK",
  departureTime: "2030-06-11T19:25",
  arrivalAirport: "FCO",
  arrivalTime: "2030-06-12T09:40",
  ...overrides,
});

function flight(id: string, legs: Array<Record<string, unknown>>, overrides: Partial<Itinerary> = {}): Itinerary {
  return {
    id,
    tripId: "t1",
    type: "Flight",
    status: "Confirmed",
    schemaVersion: 1,
    content: { legs, travelers: [{ participantId: "p1", name: "Olive Owner" }] },
    confirmationNumber: "K7QM2X",
    totalCost: 1840,
    currency: "USD",
    notes: "window seats",
    createdAt: "2030-01-01T00:00:00Z",
    updatedAt: "2030-01-01T00:00:00Z",
    ...overrides,
  };
}

describe("flightLegKey", () => {
  it("matches the same flight however the number and airline are typed", () => {
    const a = flightLegKey(flight("a", [leg()]), 0);
    expect(a).not.toBeNull();
    expect(flightLegKey(flight("b", [leg({ flightNumber: "dl 264", airline: "DELTA", departureAirport: " jfk " })]), 0)).toBe(a);
    expect(flightLegKey(flight("c", [leg({ flightNumber: "264", departureTime: "2030-06-11T19:40:00" })]), 0)).toBe(a);
    expect(flightLegKey(flight("d", [leg({ flightNumber: "0264" })]), 0)).toBe(a);
  });

  it("keeps different flights apart", () => {
    const a = flightLegKey(flight("a", [leg()]), 0);
    expect(flightLegKey(flight("b", [leg({ flightNumber: "DL265" })]), 0)).not.toBe(a);
    expect(flightLegKey(flight("b", [leg({ airline: "United" })]), 0)).not.toBe(a);
    expect(flightLegKey(flight("b", [leg({ departureAirport: "BOS" })]), 0)).not.toBe(a);
    expect(flightLegKey(flight("b", [leg({ departureTime: "2030-06-12T19:25" })]), 0)).not.toBe(a);
  });

  it("gives no key to a leg that cannot be identified, or to another item type", () => {
    expect(flightLegKey(flight("a", [leg({ flightNumber: "" })]), 0)).toBeNull();
    expect(flightLegKey(flight("a", [leg({ departureAirport: "" })]), 0)).toBeNull();
    expect(flightLegKey(flight("a", [leg({ departureTime: "" })]), 0)).toBeNull();
    expect(flightLegKey(flight("a", [leg()]), 1)).toBeNull();
    expect(flightLegKey(flight("a", [leg()], { type: "Rail" }), 0)).toBeNull();
  });

  it("matches per leg, so only the shared leg of a connection merges", () => {
    const connecting = flight("a", [leg({ flightNumber: "DL100", departureAirport: "SFO", arrivalAirport: "JFK", departureTime: "2030-06-11T08:00" }), leg()]);
    const direct = flight("b", [leg()]);
    expect(flightLegKey(connecting, 1)).toBe(flightLegKey(direct, 0));
    expect(flightLegKey(connecting, 0)).not.toBe(flightLegKey(direct, 0));
  });
});

describe("clusterByKey", () => {
  it("merges equal keys at the first member's place and leaves null keys alone", () => {
    const entries = [
      { id: 1, key: "x" },
      { id: 2, key: null },
      { id: 3, key: "y" },
      { id: 4, key: "x" },
      { id: 5, key: null },
    ];
    const clusters = clusterByKey(entries, (e) => e.key);
    expect(clusters.map((c) => c.map((e) => e.id))).toEqual([[1, 4], [2], [3], [5]]);
  });
});

describe("reservationPrefill", () => {
  it("carries the leg's flight details and nothing of the other booking", () => {
    const source = flight("a", [leg({ flightNumber: "DL100" }), leg({ seatAssignments: [{ participantId: "p1", seatNumber: "23A" }] })]);
    const prefill = reservationPrefill(source, 1);
    expect(prefill.content).toEqual({ legs: [leg()] });
    expect(prefill).toMatchObject({ id: "", type: "Flight", status: "Pending", confirmationNumber: null, totalCost: null, notes: null, currency: "USD" });
    // The source item is not touched.
    expect((source.content.legs as Array<Record<string, unknown>>)[1].seatAssignments).toHaveLength(1);
  });
});
