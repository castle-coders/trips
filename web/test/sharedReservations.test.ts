// Shared reservations: bookings for the same flight leg, train, hotel stay or tour draw as one timeline card.

import { describe, expect, it } from "vitest";
import { clusterByKey, flightLegKey, reservationPrefill, sharedEntryKey } from "../src/lib/sharedReservations";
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

function item(type: Itinerary["type"], content: Record<string, unknown>): Itinerary {
  return flight("x", [], { type, content });
}
const key = (i: Itinerary, displayType: string = i.type, timeLabels: string[] = []) =>
  sharedEntryKey(i, { displayType, timeLabels });

describe("sharedEntryKey", () => {
  it("uses the leg key for a flight entry", () => {
    const f = flight("a", [leg()]);
    expect(sharedEntryKey(f, { displayType: "Flight", legIndex: 0, timeLabels: [] })).toBe(flightLegKey(f, 0));
    expect(sharedEntryKey(f, { displayType: "Flight", timeLabels: [] })).toBeNull();
  });

  it("matches a train on operator, number, departure station and date", () => {
    const rail = (o = {}) => item("Rail", { trainOperator: "Trenitalia", trainNumber: "FR 9520", departureStation: "Roma Termini", departureTime: "2030-06-16T12:10", ...o });
    const a = key(rail());
    expect(a).not.toBeNull();
    expect(key(rail({ trainNumber: "9520", departureStation: "roma  termini", departureTime: "2030-06-16T12:15" }))).toBe(a);
    expect(key(rail({ trainNumber: "9522" }))).not.toBe(a);
    expect(key(rail({ departureStation: "Roma Tiburtina" }))).not.toBe(a);
    expect(key(rail({ departureTime: "2030-06-17T12:10" }))).not.toBe(a);
    expect(key(rail({ trainNumber: "" }))).toBeNull();
  });

  it("matches other transport only when the departure time agrees to the minute", () => {
    const bus = (o = {}) => item("Transport", { transportType: "Ferry", operator: "SNAV", departureLocation: "Naples", departureTime: "2030-06-18T09:00", ...o });
    const a = key(bus());
    expect(key(bus({ operator: "snav", departureTime: "2030-06-18T09:00:00" }))).toBe(a);
    expect(key(bus({ departureTime: "2030-06-18T09:30" }))).not.toBe(a);
    expect(key(bus({ departureLocation: "Sorrento" }))).not.toBe(a);
    expect(key(bus({ operator: "" }))).toBeNull();
  });

  it("matches an activity on name and start time", () => {
    const tour = (o = {}) => item("Activity", { name: "Colosseum underground tour", startTime: "2030-06-14T09:30", ...o });
    const a = key(tour());
    expect(key(tour({ name: "colosseum Underground Tour " }))).toBe(a);
    expect(key(tour({ startTime: "2030-06-14T11:30" }))).not.toBe(a);
    expect(key(tour({ name: "Forum tour" }))).not.toBe(a);
    expect(key(tour({ startTime: "" }))).toBeNull();
  });

  it("matches hotel check-in and check-out separately, on the name and the times the card shows", () => {
    const stay = (name = "Hotel Campo de' Fiori") => item("Lodging", { propertyName: name });
    const checkIn = key(stay(), "Lodging-arrival", ["Sat, Jun 12, 3:00 PM", ""]);
    expect(checkIn).not.toBeNull();
    expect(key(stay("hotel campo de fiori"), "Lodging-arrival", ["Sat, Jun 12, 3:00 PM", ""])).toBe(checkIn);
    // A different planned arrival keeps its own card.
    expect(key(stay(), "Lodging-arrival", ["Planned arrival: Sat, Jun 12, 9:30 PM", "Check-in: Sat, Jun 12, 3:00 PM"])).not.toBe(checkIn);
    // Check-out never merges with check-in, even at the same time.
    expect(key(stay(), "Lodging-departure", ["Sat, Jun 12, 3:00 PM", ""])).not.toBe(checkIn);
    expect(key(stay("Hotel Navona"), "Lodging-arrival", ["Sat, Jun 12, 3:00 PM", ""])).not.toBe(checkIn);
    // No dates at all: nothing to match on.
    expect(key(stay(), "Lodging", [""])).toBeNull();
    expect(key(stay(), "Lodging-arrival", ["", ""])).toBeNull();
  });

  it("never merges cars, parking or restaurants", () => {
    expect(key(item("Car", { rentalCompany: "Hertz", pickUpLocation: "FCO", pickUpTime: "2030-06-12T10:00" }))).toBeNull();
    expect(key(item("Parking", { facilityName: "P1", entryTime: "2030-06-12T10:00" }), "Parking-entry", ["x"])).toBeNull();
    expect(key(item("Restaurant", { restaurantName: "Roscioli", reservationTime: "2030-06-12T20:00" }))).toBeNull();
  });
});

describe("reservationPrefill for other types", () => {
  it("keeps the shared details of a stay and drops the other booking's room and guests", () => {
    const source = item("Lodging", {
      propertyName: "Hotel Campo de' Fiori", address: "Via del Biscione 6", checkInTime: "2030-06-12T15:00", checkOutTime: "2030-06-16T11:00",
      roomType: "King room", boardBasis: "Breakfast", numberOfGuests: 2, travelers: [{ participantId: "p1", name: "Olive Owner" }],
    });
    const prefill = reservationPrefill(source);
    expect(prefill.type).toBe("Lodging");
    expect(prefill.content).toEqual({ propertyName: "Hotel Campo de' Fiori", address: "Via del Biscione 6", checkInTime: "2030-06-12T15:00", checkOutTime: "2030-06-16T11:00" });
    expect(prefill).toMatchObject({ status: "Pending", confirmationNumber: null, totalCost: null, notes: null });
    expect(source.content.roomType).toBe("King room");
  });

  it("drops travelers and seats from a train", () => {
    const source = item("Rail", { trainOperator: "Trenitalia", trainNumber: "9520", travelers: [{ participantId: "p1", name: "O" }], seatAssignments: [{ participantId: "p1", seatNumber: "7A" }] });
    expect(reservationPrefill(source).content).toEqual({ trainOperator: "Trenitalia", trainNumber: "9520" });
  });
});
