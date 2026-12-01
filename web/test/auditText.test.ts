// Headline subjects in the Activity feed (AUDIT_TDD 9.2). PWA_DEVICE_RESULTS F7: an event whose
// stored label is only the type read "changed Restaurant Restaurant".

import { describe, expect, it } from "vitest";
import { channelLabel, describeEvent, entityNoun, viaLabel } from "../src/lib/auditText";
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

describe("device_session events", () => {
  const dev = (action: "create" | "revoke") =>
    event({ channel: "device_session", entityType: "device_session", entityLabel: "Chrome on Mac", action, before: null, after: null, changes: null, tripId: null });

  it("labels the channel and uses the noun", () => {
    expect(channelLabel("device_session")).toBe("Installed app");
    expect(entityNoun(dev("create"))).toBe("device");
  });

  it("has no via suffix", () => {
    expect(viaLabel(dev("create"))).toBeNull();
    expect(describeEvent(dev("revoke")).via).toBeNull();
  });

  it("reads sensibly for create and revoke, with who ended the device and why", () => {
    // As the API writes them (DEVICE_SESSION_TDD 9): the owner's own channel for their endings,
    // the admin as actor (channel web) when an admin ends someone's device.
    const own = (reason: string) => ({
      ...dev("revoke"),
      metadata: { reason },
      before: { id: "dev-1", userId: "user-olive", label: "Chrome on Mac", lastSeenAt: "2026-11-30T00:00:00.000Z" },
    });
    const byAdmin = {
      ...own("admin"),
      actorName: "Ada Admin",
      actorEmail: "ada@trips.test",
      channel: "web" as const,
    };
    expect(describeEvent(dev("create")).headline).toBe("Olive Owner signed in the installed app on Chrome on Mac");
    expect(describeEvent(own("signed_out")).headline).toBe("Olive Owner signed out the installed app on Chrome on Mac");
    expect(describeEvent(own("user")).headline).toBe("Olive Owner signed out device Chrome on Mac from the device list");
    expect(describeEvent(byAdmin).headline).toBe("Ada Admin signed out device Chrome on Mac as an admin");
    expect(describeEvent(byAdmin).headline).not.toContain("Olive");
    expect(describeEvent(own("idle")).headline).toBe("Olive Owner's device Chrome on Mac was signed out: unused for too long");
    expect(describeEvent(own("max_age")).headline).toBe("Olive Owner's device Chrome on Mac was signed out: reached its maximum age");
    expect(describeEvent(own("reuse_detected")).headline).toBe(
      "Olive Owner's device Chrome on Mac was signed out: its sign-in was used twice, which can mean it was copied",
    );
    expect(describeEvent(own("limit")).headline).toBe("Olive Owner's device Chrome on Mac was signed out: too many signed-in devices");
    expect(describeEvent(dev("revoke")).headline).toBe("Olive Owner's device Chrome on Mac was signed out");
    expect(describeEvent({ ...dev("create"), entityLabel: "" }).headline).toBe("Olive Owner signed in the installed app");
  });
});
