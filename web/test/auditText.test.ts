// Headline subjects in the Activity feed (AUDIT_TDD 9.2). PWA_DEVICE_RESULTS F7: an event whose
// stored label is only the type read "changed Restaurant Restaurant".

import { describe, expect, it } from "vitest";
import { describeEvent } from "../src/lib/auditText";
import type { AuditEvent } from "../src/lib/types";

function event(overrides: Partial<AuditEvent>): AuditEvent {
  return {
    id: "e1",
    createdAt: "2030-01-10T12:00:00Z",
    actorUserId: "u1",
    actorName: "Olive Owner",
    actorEmail: "olive@example.test",
    actorRole: "Owner",
    channel: "web",
    clientId: null,
    clientName: null,
    tripId: "t1",
    entityType: "itinerary",
    entityId: "i1",
    entityLabel: "Restaurant",
    action: "update",
    before: { type: "Restaurant", content: { restaurantName: "Cervejaria Ramiro", partySize: 3 } },
    after: { type: "Restaurant", content: { restaurantName: "Cervejaria Ramiro", partySize: 4 } },
    changes: { "content.partySize": { from: 3, to: 4 }, "content.reservationTime": { from: "a", to: "b" } },
    metadata: null,
    ...overrides,
  };
}

describe("describeEvent subject", () => {
  it("does not repeat a label that equals the type noun", () => {
    expect(describeEvent(event({})).headline).toBe("Olive Owner changed Restaurant");
  });

  it("compares the label and noun ignoring case and surrounding space", () => {
    expect(describeEvent(event({ entityLabel: " restaurant " })).headline).toBe("Olive Owner changed Restaurant");
  });

  it("names the item after the noun when the label is the item's name", () => {
    expect(describeEvent(event({ entityLabel: "Cervejaria Ramiro" })).headline).toBe(
      "Olive Owner changed Restaurant Cervejaria Ramiro",
    );
  });

  it("applies to single-field headlines too", () => {
    const e = event({ changes: { "content.partySize": { from: 3, to: 4 } } });
    const headline = describeEvent(e).headline;
    expect(headline.startsWith("Olive Owner changed Restaurant ")).toBe(true);
    expect(headline).not.toContain("Restaurant Restaurant");
  });
});
