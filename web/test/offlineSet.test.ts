// Set the zone before any Date is created. Node re-reads TZ when process.env.TZ is assigned.
process.env.TZ = "America/Los_Angeles";

import { afterAll, describe, expect, it } from "vitest";
import {
  GRACE_DAYS,
  MAX_TRIPS,
  graceCutoff,
  inOfflineSet,
  localDateString,
  selectOfflineSet,
} from "../src/lib/offline/offlineSet";
import { buildTrip } from "./helpers";

function withTz<T>(tz: string, fn: () => T): T {
  const prev = process.env.TZ;
  process.env.TZ = tz;
  try {
    return fn();
  } finally {
    process.env.TZ = prev;
  }
}

afterAll(() => {
  process.env.TZ = "America/Los_Angeles";
});

// A local date at 12:00, the default "now" for most cases.
const at = (y: number, m: number, d: number, h = 12, min = 0) => new Date(y, m - 1, d, h, min);
const ended = (endDate: string | null, now: Date) => inOfflineSet(buildTrip({ endDate }), now);

describe("test environment", () => {
  it("runs west of UTC so a toISOString implementation would be caught", () => {
    expect(new Date(2026, 0, 1, 12).getTimezoneOffset()).toBe(480);
  });
});

describe("constants", () => {
  it("keeps three days of grace and fifty trips", () => {
    expect(GRACE_DAYS).toBe(3);
    expect(MAX_TRIPS).toBe(50);
  });
});

describe("localDateString", () => {
  it("uses the device's local calendar, not UTC", () => {
    // 23:30 local on Jan 1 is already Jan 2 in UTC.
    const d = new Date(2026, 0, 1, 23, 30);
    expect(d.toISOString().slice(0, 10)).toBe("2026-01-02");
    expect(localDateString(d)).toBe("2026-01-01");
  });

  it("uses the local date just after local midnight", () => {
    expect(localDateString(new Date(2026, 0, 2, 0, 5))).toBe("2026-01-02");
  });

  it("pads month and day", () => {
    expect(localDateString(at(2026, 3, 5))).toBe("2026-03-05");
  });
});

describe("graceCutoff", () => {
  it("is three days before today", () => {
    expect(graceCutoff(at(2026, 6, 10))).toBe("2026-06-07");
  });

  it("crosses a year end", () => {
    expect(graceCutoff(at(2026, 1, 2))).toBe("2025-12-30");
  });

  it("crosses a month end", () => {
    expect(graceCutoff(at(2026, 3, 2))).toBe("2026-02-27");
    expect(graceCutoff(at(2026, 5, 1))).toBe("2026-04-28");
  });

  it("handles a leap day", () => {
    expect(graceCutoff(at(2028, 3, 2))).toBe("2028-02-28");
    expect(graceCutoff(at(2028, 3, 3))).toBe("2028-02-29");
    expect(graceCutoff(at(2026, 3, 2))).toBe("2026-02-27"); // not a leap year
  });

  it("does not depend on the time of day", () => {
    expect(graceCutoff(at(2026, 6, 10, 0, 1))).toBe("2026-06-07");
    expect(graceCutoff(at(2026, 6, 10, 23, 59))).toBe("2026-06-07");
  });

  it("is correct across the spring-forward change (2026-03-08, Los Angeles)", () => {
    expect(graceCutoff(at(2026, 3, 9, 0, 30))).toBe("2026-03-06");
    expect(graceCutoff(at(2026, 3, 10))).toBe("2026-03-07");
    expect(graceCutoff(at(2026, 3, 11, 23, 30))).toBe("2026-03-08");
  });

  it("is correct across the fall-back change (2026-11-01, Los Angeles)", () => {
    expect(graceCutoff(at(2026, 11, 1, 0, 30))).toBe("2026-10-29");
    expect(graceCutoff(at(2026, 11, 2))).toBe("2026-10-30");
    expect(graceCutoff(at(2026, 11, 4, 23, 30))).toBe("2026-11-01");
  });

  it("is correct in a zone east of UTC", () => {
    withTz("Pacific/Auckland", () => {
      expect(graceCutoff(new Date(2026, 0, 2, 0, 30))).toBe("2025-12-30");
      expect(graceCutoff(new Date(2026, 8, 30, 12))).toBe("2026-09-27"); // after NZ spring-forward
    });
  });
});

describe("inOfflineSet", () => {
  const now = at(2026, 6, 10);

  it("keeps a trip with no end date", () => {
    expect(ended(null, now)).toBe(true);
    expect(ended("", now)).toBe(true);
    expect(inOfflineSet(buildTrip({ startDate: null, endDate: null }), now)).toBe(true);
  });

  it("keeps a trip that ends in the future", () => {
    expect(ended("2026-06-11", now)).toBe(true);
    expect(ended("2027-01-01", now)).toBe(true);
  });

  it("keeps a trip that ends today or yesterday", () => {
    expect(ended("2026-06-10", now)).toBe(true);
    expect(ended("2026-06-09", now)).toBe(true);
  });

  it("keeps a trip that ended exactly 3 days ago", () => {
    expect(ended("2026-06-07", now)).toBe(true);
  });

  it("drops a trip that ended 4 days ago", () => {
    expect(ended("2026-06-06", now)).toBe(false);
  });

  it("drops a trip that ended long ago", () => {
    expect(ended("2020-01-01", now)).toBe(false);
  });

  it("compares only the date part of a longer ISO string", () => {
    expect(ended("2026-06-07T00:00:00.000Z", now)).toBe(true);
    expect(ended("2026-06-06T23:59:59.000Z", now)).toBe(false);
  });

  it("applies the rule across a year end", () => {
    const n = at(2026, 1, 2);
    expect(ended("2025-12-30", n)).toBe(true);
    expect(ended("2025-12-29", n)).toBe(false);
  });

  it("applies the rule across a month end", () => {
    const n = at(2026, 3, 2);
    expect(ended("2026-02-27", n)).toBe(true);
    expect(ended("2026-02-26", n)).toBe(false);
  });

  it("applies the rule around a leap day", () => {
    const n = at(2028, 3, 3);
    expect(ended("2028-02-29", n)).toBe(true);
    expect(ended("2028-02-28", n)).toBe(false);
  });

  it("keeps a trip on its last evening for a device west of UTC", () => {
    // 23:30 local on 2026-01-01 is 2026-01-02 07:30 UTC.
    const n = new Date(2026, 0, 1, 23, 30);
    expect(ended("2026-01-01", n)).toBe(true);
    // Three days later in the evening: still in on the 4th local day, out on the 5th.
    expect(ended("2026-01-01", new Date(2026, 0, 4, 23, 30))).toBe(true);
    expect(ended("2026-01-01", new Date(2026, 0, 5, 0, 30))).toBe(false);
  });

  it("uses the local day at the boundary late in the evening", () => {
    // Local 2026-06-10 23:30 is 2026-06-11 06:30 UTC. Cutoff must be 06-07, not 06-08.
    const n = new Date(2026, 5, 10, 23, 30);
    expect(ended("2026-06-07", n)).toBe(true);
    expect(ended("2026-06-06", n)).toBe(false);
  });

  it("is correct across daylight-saving changes", () => {
    expect(ended("2026-03-07", at(2026, 3, 10))).toBe(true);
    expect(ended("2026-03-06", at(2026, 3, 10))).toBe(false);
    expect(ended("2026-10-30", at(2026, 11, 2))).toBe(true);
    expect(ended("2026-10-29", at(2026, 11, 2))).toBe(false);
  });
});

describe("selectOfflineSet", () => {
  const now = at(2026, 6, 10);
  const trip = (id: string, startDate: string | null, endDate: string | null) =>
    buildTrip({ id, startDate, endDate });
  const ids = (ts: { id: string }[]) => ts.map((t) => t.id);

  it("drops trips that ended more than 3 days ago", () => {
    const out = selectOfflineSet(
      [trip("old", "2026-05-01", "2026-06-06"), trip("edge", "2026-05-01", "2026-06-07")],
      now,
    );
    expect(ids(out)).toEqual(["edge"]);
  });

  it("returns an empty list for no trips", () => {
    expect(selectOfflineSet([], now)).toEqual([]);
  });

  it("orders dated trips by start date ascending, then undated in API order", () => {
    const input = [
      trip("u1", null, null),
      trip("c", "2026-09-01", "2026-09-05"),
      trip("u2", null, null),
      trip("a", "2026-06-08", "2026-06-12"),
      trip("b", "2026-07-01", null),
      trip("u3", "", null),
    ];
    expect(ids(selectOfflineSet(input, now))).toEqual(["a", "b", "c", "u1", "u2", "u3"]);
  });

  it("keeps input order for trips with equal start dates", () => {
    const input = [
      trip("x", "2026-07-01", "2026-07-02"),
      trip("y", "2026-07-01", "2026-07-03"),
      trip("z", "2026-07-01", "2026-07-04"),
      trip("early", "2026-06-20", "2026-06-21"),
    ];
    expect(ids(selectOfflineSet(input, now))).toEqual(["early", "x", "y", "z"]);
  });

  it("keeps a trip with a start date but no end date, in the dated group", () => {
    const input = [trip("u", null, null), trip("s", "2026-08-01", null)];
    expect(ids(selectOfflineSet(input, now))).toEqual(["s", "u"]);
  });

  it("does not mutate the input array or its order", () => {
    const input = [trip("b", "2026-08-01", null), trip("a", "2026-07-01", null), trip("old", "2020-01-01", "2020-01-02")];
    const copy = [...input];
    selectOfflineSet(input, now);
    expect(input).toEqual(copy);
    expect(ids(input)).toEqual(["b", "a", "old"]);
  });

  describe("the cap", () => {
    const many = (n: number, start = (i: number) => `2026-07-${String((i % 28) + 1).padStart(2, "0")}`) =>
      Array.from({ length: n }, (_, i) => trip(`t${String(i).padStart(2, "0")}`, start(i), null));

    it("gives exactly 50 of 60 trips", () => {
      expect(selectOfflineSet(many(60), now)).toHaveLength(50);
    });

    it("drops the latest-starting trips", () => {
      // t00 starts latest, t59 earliest: start dates descend with index.
      const input = Array.from({ length: 60 }, (_, i) =>
        trip(`t${i}`, `2026-${String(12 - Math.floor(i / 28)).padStart(2, "0")}-${String(28 - (i % 28)).padStart(2, "0")}`, null),
      );
      const out = selectOfflineSet(input, now);
      const starts = out.map((t) => t.startDate!);
      expect(starts).toEqual([...starts].sort());
      const allStarts = input.map((t) => t.startDate!).sort();
      expect(starts).toEqual(allStarts.slice(0, 50));
    });

    it("drops undated trips before dated ones", () => {
      const input = [...many(30).map((t) => ({ ...t, id: `u${t.id}`, startDate: null })), ...many(40)];
      const out = selectOfflineSet(input, now);
      expect(out).toHaveLength(50);
      expect(out.filter((t) => t.startDate).length).toBe(40);
      expect(ids(out.slice(40))).toEqual(ids(input.slice(0, 10)));
    });

    it("applies the cap after the grace filter", () => {
      const old = Array.from({ length: 20 }, (_, i) => trip(`old${i}`, "2020-01-01", "2020-01-02"));
      const out = selectOfflineSet([...old, ...many(45)], now);
      expect(out).toHaveLength(45);
      expect(out.some((t) => t.id.startsWith("old"))).toBe(false);
    });

    it("returns all trips when there are exactly 50", () => {
      expect(selectOfflineSet(many(50), now)).toHaveLength(50);
    });

    it("applies no further filter to a long admin list of qualifying trips", () => {
      const out = selectOfflineSet(many(49), now);
      expect(out).toHaveLength(49);
    });
  });
});
