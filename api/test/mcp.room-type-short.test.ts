// A long hotel room name ("Malia Ocean Suite, 1 Bedroom Suite, 1 King, Sofa bed, Oceanfront") does
// not fit a timeline row. Agents keep the full name in roomType and add roomTypeShort for lists.
import { describe, expect, it } from "vitest";
import { seedTrip, seedUser } from "./helpers";
import { authFor, mcpDirect } from "./helpers/mcp";

const FULL = "Malia Ocean Suite, 1 Bedroom Suite, 1 King, Sofa bed, Oceanfront";
const stay = (extra: Record<string, unknown>) => ({
  propertyName: "Fake Resort",
  checkInTime: "2090-07-01T15:00",
  checkOutTime: "2090-07-05T11:00",
  roomType: FULL,
  ...extra,
});

describe("MCP Lodging roomTypeShort", () => {
  it("create_itinerary and update_itinerary tell the agent when to set it", async () => {
    const u = await seedUser("roomer@example.test", "editor");
    const tools: any[] = await mcpDirect(authFor(u.id)).listTools();
    const byName = Object.fromEntries(tools.map((t) => [t.name, t]));
    for (const name of ["create_itinerary", "update_itinerary"]) {
      const description = byName[name].inputSchema.properties.content.description;
      expect(description).toContain("roomType?: string, roomTypeShort?: string");
      expect(description).toContain("longer than 20 characters, also set roomTypeShort");
    }
  });

  it("stores the short name beside the full one and returns both", async () => {
    const u = await seedUser("roomer@example.test", "editor");
    const { trip } = await seedTrip(u.id, { name: "Suite Trip" });
    const c = mcpDirect(authFor(u.id));
    const created = await c.call("create_itinerary", { tripId: trip.id, type: "Lodging", content: stay({ roomTypeShort: "1br Suite" }) });
    expect(created.isError, created.text).toBe(false);
    expect(created.structured.itinerary.content).toMatchObject({ roomType: FULL, roomTypeShort: "1br Suite" });
  });

  it("rejects a short name over 20 characters and leaves the full name unlimited", async () => {
    const u = await seedUser("roomer@example.test", "editor");
    const { trip } = await seedTrip(u.id, { name: "Suite Trip" });
    const c = mcpDirect(authFor(u.id));
    const tooLong = await c.call("create_itinerary", { tripId: trip.id, type: "Lodging", content: stay({ roomTypeShort: "x".repeat(21) }) });
    expect(tooLong.isError).toBe(true);
    const atLimit = await c.call("create_itinerary", { tripId: trip.id, type: "Lodging", content: stay({ roomTypeShort: "x".repeat(20) }) });
    expect(atLimit.isError, atLimit.text).toBe(false);
    const fullOnly = await c.call("create_itinerary", { tripId: trip.id, type: "Lodging", content: stay({}) });
    expect(fullOnly.isError, fullOnly.text).toBe(false);
    expect(fullOnly.structured.itinerary.content.roomTypeShort).toBeUndefined();
  });
});
