import type { Trip } from "../types";

export const GRACE_DAYS = 3;
export const MAX_TRIPS = 50;

function pad(n: number, width: number): string {
  return String(n).padStart(width, "0");
}

/** "YYYY-MM-DD" from the device's local calendar. */
export function localDateString(d: Date): string {
  return `${pad(d.getFullYear(), 4)}-${pad(d.getMonth() + 1, 2)}-${pad(d.getDate(), 2)}`;
}

/** localDateString of `now` minus GRACE_DAYS calendar days. */
export function graceCutoff(now: Date): string {
  // Calendar arithmetic on the local date; noon avoids any DST edge.
  const d = new Date(now.getFullYear(), now.getMonth(), now.getDate() - GRACE_DAYS, 12);
  return localDateString(d);
}

// The API sends "YYYY-MM-DD". Compare on the date part only, in case a longer ISO string appears.
function datePart(s: string | null | undefined): string | null {
  return s ? s.slice(0, 10) : null;
}

export function inOfflineSet(trip: Trip, now: Date): boolean {
  const end = datePart(trip.endDate);
  return !end || end >= graceCutoff(now);
}

export function selectOfflineSet(trips: Trip[], now: Date): Trip[] {
  const kept = trips.filter((t) => inOfflineSet(t, now));
  const dated = kept
    .filter((t) => datePart(t.startDate))
    .sort((a, b) => {
      const x = datePart(a.startDate)!;
      const y = datePart(b.startDate)!;
      return x < y ? -1 : x > y ? 1 : 0;
    });
  const undated = kept.filter((t) => !datePart(t.startDate));
  return [...dated, ...undated].slice(0, MAX_TRIPS);
}
