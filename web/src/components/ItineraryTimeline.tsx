import { useState } from "react";
import type { Itinerary } from "../lib/types";
import { clusterByKey, sharedEntryKey } from "../lib/sharedReservations";
import { Plane, Bed, TrainFront, Car, Utensils, Bus, MapPin, Map as MapIcon, History, SquareParking, ChevronDown, ChevronUp, Plus } from "lucide-react";

const getTypeIcon = (type: string) => {
  const props = { className: "w-3 h-3" };
  switch (type) {
    case "Flight": return <Plane {...props} />;
    case "Lodging": case "Lodging-arrival": case "Lodging-departure": return <Bed {...props} />;
    case "Rail": return <TrainFront {...props} />;
    case "Car": return <Car {...props} />;
    case "Restaurant": return <Utensils {...props} />;
    case "Transport": return <Bus {...props} />;
    case "Activity": return <MapPin {...props} />;
    case "Parking": case "Parking-entry": case "Parking-exit": return <SquareParking {...props} />;
    default: return <MapIcon {...props} />;
  }
};

const typeColors: Record<string, string> = {
  Flight: "bg-blue-100 text-blue-700",
  Lodging: "bg-purple-100 text-purple-700",
  "Lodging-arrival": "bg-purple-100 text-purple-700",
  "Lodging-departure": "bg-purple-100 text-purple-700",
  Rail: "bg-orange-100 text-orange-700",
  Car: "bg-green-100 text-green-700",
  Restaurant: "bg-red-100 text-red-700",
  Transport: "bg-yellow-100 text-yellow-700",
  Activity: "bg-pink-100 text-pink-700",
  Parking: "bg-sky-100 text-sky-700",
  "Parking-entry": "bg-sky-100 text-sky-700",
  "Parking-exit": "bg-sky-100 text-sky-700",
};

const statusStyles: Record<string, string> = {
  Confirmed: "bg-emerald-50 text-emerald-700",
  Pending: "bg-amber-50 text-amber-700",
  Cancelled: "bg-red-50 text-red-600 line-through",
};

// A display-only entry used for rendering the timeline
interface TimelineEntry {
  key: string;
  item: Itinerary;
  displayType: string;
  title: string;
  timeLabel: string;
  secondaryTimeLabel?: string;
  sortTime: number;
  legIndex?: number; // for flights with multiple legs
}

function wallClockToUTC(time: string): string {
  const hasOffset = /[Z+\-]\d*$/.test(time);
  return hasOffset ? time : time + "Z";
}

function formatTime(time: string, tz?: string): string {
  // The stored datetime string is a wall-clock time (as entered by the user),
  // not a UTC timestamp. Append "Z" so Date() treats it as UTC and preserves
  // the numeric values rather than reinterpreting them in the browser's locale.
  const utcTime = wallClockToUTC(time);
  const d = new Date(utcTime);

  const opts: Intl.DateTimeFormatOptions = {
    weekday: "short",
    month: "short",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
    timeZone: "UTC",
  };

  if (tz) {
    try {
      // Format the stored values directly (as UTC) then append the tz abbreviation.
      const formatted = d.toLocaleString("en-US", opts);
      const abbr = new Intl.DateTimeFormat("en-US", {
        timeZone: tz,
        timeZoneName: "short",
      }).formatToParts(d).find((p) => p.type === "timeZoneName")?.value;
      return abbr ? `${formatted} ${abbr}` : formatted;
    } catch { /* fall through on invalid tz */ }
  }

  return d.toLocaleString("en-US", opts);
}

function buildEntries(items: Itinerary[]): TimelineEntry[] {
  const entries: TimelineEntry[] = [];

  for (const item of items) {
    const c = item.content as Record<string, string>;

    if (item.type === "Lodging") {
      const name = c.propertyName || "Lodging";
      // Combine a bare time ("15:00") with a separate date field if the time lacks a date component.
      const hasDate = (t: string) => /^\d{4}-\d{2}-\d{2}/.test(t);
      const mergeDateTime = (date: string | undefined, time: string | undefined) =>
        time ? (date && !hasDate(time) ? `${date}T${time}` : time) : undefined;
      const checkInDateTime = mergeDateTime(c.checkInDate, c.checkInTime);
      const checkOutDateTime = mergeDateTime(c.checkOutDate, c.checkOutTime);
      const arrivalDateTime = c.arrivalDateTime || undefined;
      const departureDateTime = c.departureDateTime || undefined;
      const arrivalSortTime = arrivalDateTime || checkInDateTime;
      const departureSortTime = departureDateTime || checkOutDateTime;

      let arrivalTimeLabel = "";
      let arrivalSecondaryTimeLabel: string | undefined;
      if (arrivalDateTime && checkInDateTime) {
        arrivalTimeLabel = `Planned arrival: ${formatTime(arrivalDateTime, c.arrivalDateTimeTz || undefined)}`;
        arrivalSecondaryTimeLabel = `Check-in: ${formatTime(checkInDateTime, c.checkInTimeTz || undefined)}`;
      } else if (arrivalDateTime) {
        arrivalTimeLabel = formatTime(arrivalDateTime, c.arrivalDateTimeTz || undefined);
      } else if (checkInDateTime) {
        arrivalTimeLabel = formatTime(checkInDateTime, c.checkInTimeTz || undefined);
      }

      let departureTimeLabel = "";
      let departureSecondaryTimeLabel: string | undefined;
      if (departureDateTime && checkOutDateTime) {
        departureTimeLabel = `Planned departure: ${formatTime(departureDateTime, c.departureDateTimeTz || undefined)}`;
        departureSecondaryTimeLabel = `Check-out: ${formatTime(checkOutDateTime, c.checkOutTimeTz || undefined)}`;
      } else if (departureDateTime) {
        departureTimeLabel = formatTime(departureDateTime, c.departureDateTimeTz || undefined);
      } else if (checkOutDateTime) {
        departureTimeLabel = formatTime(checkOutDateTime, c.checkOutTimeTz || undefined);
      }

      // Arrival entry
      if (arrivalSortTime) {
        entries.push({
          key: `${item.id}-arrival`,
          item,
          displayType: "Lodging-arrival",
          title: `${name} — Check-in`,
          timeLabel: arrivalTimeLabel,
          secondaryTimeLabel: arrivalSecondaryTimeLabel,
          sortTime: new Date(wallClockToUTC(arrivalSortTime)).getTime(),
        });
      }
      // Departure entry
      if (departureSortTime) {
        entries.push({
          key: `${item.id}-departure`,
          item,
          displayType: "Lodging-departure",
          title: `${name} — Check-out`,
          timeLabel: departureTimeLabel,
          secondaryTimeLabel: departureSecondaryTimeLabel,
          sortTime: new Date(wallClockToUTC(departureSortTime)).getTime(),
        });
      }
      // Fallback if no dates at all
      if (!arrivalSortTime && !departureSortTime) {
        entries.push({
          key: item.id,
          item,
          displayType: "Lodging",
          title: name,
          timeLabel: "",
          sortTime: Infinity,
        });
      }
      continue;
    }

    // Parking: separate entry and exit timeline entries (a stay can span days)
    if (item.type === "Parking") {
      const name = c.facilityName || "Parking";
      const details = [c.spaceNumber, c.licensePlate].filter(Boolean).join(" · ");
      const subtitle = details || undefined;
      let pushed = false;
      if (c.entryTime) {
        entries.push({
          key: `${item.id}-entry`,
          item,
          displayType: "Parking-entry",
          title: `${name} — Entry`,
          timeLabel: formatTime(c.entryTime, c.entryTimeTz || undefined),
          secondaryTimeLabel: subtitle,
          sortTime: new Date(wallClockToUTC(c.entryTime)).getTime(),
        });
        pushed = true;
      }
      if (c.exitTime) {
        entries.push({
          key: `${item.id}-exit`,
          item,
          displayType: "Parking-exit",
          title: `${name} — Exit`,
          timeLabel: formatTime(c.exitTime, c.exitTimeTz || undefined),
          secondaryTimeLabel: subtitle,
          sortTime: new Date(wallClockToUTC(c.exitTime)).getTime(),
        });
        pushed = true;
      }
      if (!pushed) {
        entries.push({ key: item.id, item, displayType: "Parking", title: name, timeLabel: "", sortTime: Infinity });
      }
      continue;
    }

    // Flights: one timeline entry per leg
    if (item.type === "Flight") {
      const cc = item.content as Record<string, unknown>;
      const allLegs = ((cc.legs as Array<Record<string, string>>) || []).map((l) => ({
        airline: l.airline || "", flightNumber: l.flightNumber || "",
        departureAirport: l.departureAirport || "", departureTime: l.departureTime || "",
        departureTimeTz: l.departureTimeTz || "", arrivalAirport: l.arrivalAirport || "",
        arrivalTime: l.arrivalTime || "", arrivalTimeTz: l.arrivalTimeTz || "",
      }));
      for (let li = 0; li < allLegs.length; li++) {
        const leg = allLegs[li];
        const legTitle = `${leg.airline || ""} ${leg.flightNumber || ""} — ${leg.departureAirport || ""} to ${leg.arrivalAirport || ""}`.trim();
        const time = leg.departureTime;
        const depTz = leg.departureTimeTz || undefined;
        const arrTz = leg.arrivalTimeTz || undefined;
        const depLabel = time ? formatTime(time, depTz) : "";
        const arrLabel = leg.arrivalTime ? formatTime(leg.arrivalTime, arrTz) : "";
        const timeLabel = arrLabel ? `${depLabel} → ${arrLabel}` : depLabel;
        entries.push({
          key: allLegs.length > 1 ? `${item.id}-leg-${li}` : item.id,
          item,
          displayType: "Flight",
          title: legTitle,
          timeLabel,
          sortTime: time ? new Date(wallClockToUTC(time)).getTime() : Infinity,
          legIndex: li,
        });
      }
      continue;
    }

    // All other types
    let title: string;
    switch (item.type) {
      case "Rail":
        title = `${c.trainOperator || ""} ${c.trainNumber || ""} — ${c.departureStation || ""} to ${c.arrivalStation || ""}`.trim();
        break;
      case "Car":
        title = `${c.rentalCompany || ""} — ${c.vehicleType || "Car"}`.trim();
        break;
      case "Restaurant":
        title = c.restaurantName || "Restaurant";
        break;
      case "Transport":
        title = `${c.operator || ""} — ${c.departureLocation || ""} to ${c.arrivalLocation || ""}`.trim();
        break;
      case "Activity":
        title = c.name || "Activity";
        break;
      default:
        title = item.type;
    }

    const timeKey =
      c.departureTime ? "departureTime" :
      c.pickUpTime ? "pickUpTime" :
      c.reservationTime ? "reservationTime" :
      c.startTime ? "startTime" : "";
    const time = timeKey ? c[timeKey] : "";
    const timeTz = timeKey ? c[`${timeKey}Tz`] || undefined : undefined;

    // For transit-style items (Rail, Transport) show the arrival alongside the
    // departure as "departure → arrival", matching how flight legs render.
    const depLabel = time ? formatTime(time, timeTz) : "";
    const arrLabel = c.arrivalTime ? formatTime(c.arrivalTime, c.arrivalTimeTz || undefined) : "";
    const timeLabel = arrLabel ? `${depLabel} → ${arrLabel}` : depLabel;

    entries.push({
      key: item.id,
      item,
      displayType: item.type,
      title,
      timeLabel,
      sortTime: time ? new Date(wallClockToUTC(time)).getTime() : Infinity,
    });
  }

  return entries.sort((a, b) => a.sortTime - b.sortTime);
}

function formatDayHeader(date: Date): string {
  return date.toLocaleDateString("en-US", {
    weekday: "long",
    month: "long",
    day: "numeric",
    year: "numeric",
    timeZone: "UTC",
  });
}

function groupByDay(entries: TimelineEntry[]): { date: string; entries: TimelineEntry[] }[] {
  const groups: { date: string; entries: TimelineEntry[] }[] = [];
  let currentDate = "";

  for (const entry of entries) {
    let dayKey: string;
    if (!isFinite(entry.sortTime)) {
      dayKey = "Unscheduled";
    } else {
      const d = new Date(entry.sortTime);
      dayKey = formatDayHeader(d);
    }

    if (dayKey !== currentDate) {
      currentDate = dayKey;
      groups.push({ date: dayKey, entries: [] });
    }
    groups[groups.length - 1].entries.push(entry);
  }

  return groups;
}

function TrashIcon() {
  return (
    <svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 20 20" fill="currentColor" className="h-4 w-4">
      <path fillRule="evenodd" d="M8.75 1A2.75 2.75 0 006 3.75v.443c-.795.077-1.584.176-2.365.298a.75.75 0 10.23 1.482l.149-.022.841 10.518A2.75 2.75 0 007.596 19h4.807a2.75 2.75 0 002.742-2.53l.841-10.52.149.023a.75.75 0 00.23-1.482A41.03 41.03 0 0014 4.193V3.75A2.75 2.75 0 0011.25 1h-2.5zM10 4c.84 0 1.673.025 2.5.075V3.75c0-.69-.56-1.25-1.25-1.25h-2.5c-.69 0-1.25.56-1.25 1.25v.325C8.327 4.025 9.16 4 10 4zM8.58 7.72a.75.75 0 00-1.5.06l.3 7.5a.75.75 0 101.5-.06l-.3-7.5zm4.34.06a.75.75 0 10-1.5-.06l-.3 7.5a.75.75 0 101.5.06l.3-7.5z" clipRule="evenodd" />
    </svg>
  );
}

/** The address line a card shows under its times, for the types that have one. */
function addressOf(item: Itinerary): string | undefined {
  const c = item.content as Record<string, unknown>;
  const address =
    item.type === "Lodging" || item.type === "Restaurant" || item.type === "Parking"
      ? c.address
      : item.type === "Activity"
      ? c.location
      : undefined;
  return typeof address === "string" && address ? address : undefined;
}

function AddressLine({ address }: { address: string }) {
  return (
    <p className="mt-0.5 flex items-center gap-1 text-sm text-gray-500">
      <MapPin className="h-3 w-3 shrink-0" />
      <a
        href={`https://maps.google.com/maps?q=${encodeURIComponent(address)}`}
        target="_blank"
        rel="noopener noreferrer"
        onClick={(e) => e.stopPropagation()}
        className="hover:underline"
      >
        {address}
      </a>
    </p>
  );
}

function travelersOf(entry: TimelineEntry): Array<Record<string, string>> {
  const c = entry.item.content as Record<string, unknown>;
  return (c.travelers as Array<Record<string, string>> | undefined) || [];
}

/** Traveler chips for one entry; a flight leg shows that leg's seats. */
function TravelerChips({ entry, className = "" }: { entry: TimelineEntry; className?: string }) {
  const travelers = travelersOf(entry);
  if (!travelers.length) return null;
  const c = entry.item.content as Record<string, unknown>;

  let seats: Array<Record<string, string>> | undefined;
  if (entry.item.type === "Flight" && entry.legIndex != null) {
    const rawLegs = c.legs as Array<Record<string, unknown>> | undefined;
    seats = rawLegs?.[entry.legIndex]?.seatAssignments as Array<Record<string, string>> | undefined;
  } else {
    seats = c.seatAssignments as Array<Record<string, string>> | undefined;
  }
  const seatMap = new Map(seats?.map((s) => [s.participantId, s.seatNumber]) || []);

  return (
    <div className={`flex flex-wrap gap-1.5 ${className}`}>
      {travelers.map((t) => {
        const seatNumber = seatMap.get(t.participantId);
        // Ticket numbers stay out of the timeline; they are in the item's edit form.
        const details = [seatNumber && `Seat ${seatNumber}`, t.driverRole].filter(Boolean);
        return (
          <span
            key={t.participantId}
            className="inline-flex items-center gap-1 rounded-full bg-gray-100 px-2 py-0.5 text-xs text-gray-600"
          >
            <span className="font-medium">{t.name}</span>
            {details.length > 0 && (
              <span className="text-gray-400">
                ({details.join(", ")})
              </span>
            )}
          </span>
        );
      })}
    </div>
  );
}

export function ItineraryTimeline({
  items,
  onEdit,
  onDelete,
  onHistory,
  onAddReservation,
  showCost = true,
}: {
  items: Itinerary[];
  onEdit?: (item: Itinerary) => void;
  onDelete?: (item: Itinerary) => void;
  /** Opens the item's audit history (rendered only when provided, i.e. for Editor+). */
  onHistory?: (item: Itinerary) => void;
  /** Starts a new reservation for the same thing as `item` (for a flight, as its leg `legIndex`). Shown on shared cards. */
  onAddReservation?: (item: Itinerary, legIndex?: number) => void;
  showCost?: boolean;
}) {
  const activeEntries = buildEntries(items.filter((i) => i.status !== "Cancelled"));
  const cancelledEntries = buildEntries(items.filter((i) => i.status === "Cancelled"));
  const [copiedKey, setCopiedKey] = useState<string | null>(null);
  const [showCancelled, setShowCancelled] = useState(false);

  const copyConfirmation = (key: string, value: string) => {
    navigator.clipboard.writeText(value);
    setCopiedKey(key);
    setTimeout(() => setCopiedKey((cur) => (cur === key ? null : cur)), 2000);
  };

  if (!activeEntries.length && !cancelledEntries.length) {
    return (
      <p className="py-8 text-center text-sm text-gray-400">
        No itinerary items yet.
      </p>
    );
  }

  // One card for a flight leg, train, hotel check-in or check-out, or activity that several
  // reservations share: the shared details once, then a row per reservation. Each row is still one
  // itinerary item, so edit, history and delete act on that item.
  const renderShared = (cluster: TimelineEntry[]) => {
    // Prefer a reservation that recorded the arrival, so the card shows both ends of the journey.
    const head = cluster.find((e) => e.timeLabel.includes("→")) ?? cluster[0];
    const colorKey = head.displayType;
    const badgeLabel = colorKey.startsWith("Lodging") ? "Lodging" : colorKey;
    const address = cluster.map((e) => addressOf(e.item)).find(Boolean);
    const sharedStatus = cluster.every((e) => e.item.status === head.item.status) ? head.item.status : null;
    // A traveler count only when every reservation names its travelers.
    const travelerCount = cluster.every((e) => travelersOf(e).length > 0)
      ? new Set(cluster.flatMap((e) => travelersOf(e).map((t) => t.participantId))).size
      : 0;
    const currencies = new Set(cluster.map((e) => e.item.currency || "USD"));
    // A total only when it is complete and in one currency.
    const total =
      showCost && currencies.size === 1 && cluster.every((e) => e.item.totalCost != null)
        ? cluster.reduce((sum, e) => sum + (e.item.totalCost ?? 0), 0)
        : null;
    const summary = [
      travelerCount > 0 && `${travelerCount} ${travelerCount === 1 ? "traveler" : "travelers"}`,
      total != null && `${[...currencies][0]} ${total.toFixed(2)} total`,
    ].filter(Boolean).join(" · ");

    return (
      <div key={`shared-${cluster[0].key}`} className="relative flex gap-4 pl-12">
        <div className={`absolute left-3 top-1 h-5 w-5 rounded-full ${typeColors[colorKey]} flex items-center justify-center`}>
          {getTypeIcon(colorKey)}
        </div>
        <div className="min-w-0 flex-1 rounded-lg border border-gray-200 bg-white p-3 sm:p-4">
          <div className="mb-1 flex flex-wrap items-center gap-1.5 sm:gap-2">
            <span className={`rounded px-2 py-0.5 text-xs font-medium ${typeColors[colorKey]}`}>{badgeLabel}</span>
            {sharedStatus && (
              <span className={`rounded px-2 py-0.5 text-xs font-medium ${statusStyles[sharedStatus]}`}>{sharedStatus}</span>
            )}
            <span className="ml-auto text-xs text-gray-500">{cluster.length} reservations</span>
          </div>
          <h4 className="font-medium text-gray-900">{head.title}</h4>
          <p className="text-sm text-gray-500">{head.timeLabel}</p>
          {head.secondaryTimeLabel && <p className="text-sm text-gray-500">{head.secondaryTimeLabel}</p>}
          {address && <AddressLine address={address} />}

          <div className="mt-3 divide-y divide-gray-100 border-y border-gray-200">
            {cluster.map((entry) => {
              const confirmation = entry.item.confirmationNumber;
              const c = entry.item.content as Record<string, unknown>;
              // The short name when the booking has one; either way a long name is cut with an ellipsis
              // and the full room type stays on hover.
              const str = (v: unknown) => (typeof v === "string" ? v.trim() : "");
              const fullRoomType = entry.item.type === "Lodging" ? str(c.roomType) : "";
              const roomType = entry.item.type === "Lodging" ? str(c.roomTypeShort) || fullRoomType : "";
              // A lodging booking may give a head count without naming who stays.
              const guests = entry.item.type === "Lodging" && !travelersOf(entry).length ? Number(c.numberOfGuests) || 0 : 0;
              const middle = "order-last basis-full sm:order-none sm:min-w-0 sm:flex-1 sm:basis-0";
              return (
                <div
                  key={entry.key}
                  className={`flex flex-wrap items-center gap-x-2 gap-y-1 py-2 ${onEdit ? "-mx-2 cursor-pointer rounded px-2 hover:bg-gray-50" : ""}`}
                  onClick={() => onEdit?.(entry.item)}
                >
                  <div className="flex shrink-0 items-center gap-2 sm:min-w-28">
                    <div className="flex flex-col items-start gap-0.5">
                    {confirmation ? (
                      <button
                        type="button"
                        onClick={(e) => {
                          e.stopPropagation();
                          copyConfirmation(entry.key, confirmation);
                        }}
                        className={`text-xs font-medium transition-colors ${copiedKey === entry.key ? "text-green-600" : "text-gray-600 hover:text-gray-900"}`}
                        title="Click to copy confirmation number"
                      >
                        {copiedKey === entry.key ? "Copied!" : `#${confirmation}`}
                      </button>
                    ) : (
                      <span className="text-xs text-gray-400">No confirmation #</span>
                    )}
                    {roomType && (
                      <span className="max-w-28 truncate text-xs text-gray-500" title={fullRoomType || roomType}>
                        {roomType}
                      </span>
                    )}
                    </div>
                    {!sharedStatus && (
                      <span className={`rounded px-2 py-0.5 text-xs font-medium ${statusStyles[entry.item.status]}`}>
                        {entry.item.status}
                      </span>
                    )}
                  </div>
                  {/* Travelers take their own line on a phone, the middle of the row from sm up. */}
                  {guests > 0 ? (
                    <span className={`text-xs font-medium text-gray-600 ${middle}`}>
                      {guests} {guests === 1 ? "guest" : "guests"}
                    </span>
                  ) : (
                    <TravelerChips entry={entry} className={middle} />
                  )}
                  <div className="ml-auto flex shrink-0 items-center gap-1">
                    {showCost && entry.item.totalCost != null && (
                      <span className="mr-1 text-sm font-medium text-gray-700">
                        {entry.item.currency || "USD"} {entry.item.totalCost.toFixed(2)}
                      </span>
                    )}
                    {onHistory && (
                      <button
                        type="button"
                        onClick={(e) => {
                          e.stopPropagation();
                          onHistory(entry.item);
                        }}
                        className="shrink-0 rounded p-1 text-gray-300 hover:bg-gray-100 hover:text-gray-600"
                        title="History"
                      >
                        <History className="h-4 w-4" />
                      </button>
                    )}
                    {onDelete && (
                      <button
                        type="button"
                        onClick={(e) => {
                          e.stopPropagation();
                          if (window.confirm(confirmation ? `Delete reservation #${confirmation}?` : "Delete this reservation?")) {
                            onDelete(entry.item);
                          }
                        }}
                        className="shrink-0 rounded p-1 text-gray-300 hover:bg-red-50 hover:text-red-500"
                        title="Delete"
                      >
                        <TrashIcon />
                      </button>
                    )}
                  </div>
                </div>
              );
            })}
          </div>

          {(onAddReservation || summary) && (
            <div className="mt-2 flex flex-wrap items-center justify-between gap-x-3 gap-y-1 text-sm text-gray-500">
              {onAddReservation ? (
                <button
                  type="button"
                  onClick={() => onAddReservation(head.item, head.legIndex)}
                  className="inline-flex items-center gap-1 font-medium text-accent hover:text-accent-hover"
                >
                  <Plus className="h-3.5 w-3.5" />
                  Add a reservation
                </button>
              ) : (
                <span />
              )}
              {summary && <span>{summary}</span>}
            </div>
          )}
        </div>
      </div>
    );
  };

  const renderDayGroups = (entries: TimelineEntry[], mergeSharedFlights: boolean) => (
    <div className="space-y-6">
      {groupByDay(entries).map((group) => (
        <div key={group.date}>
          <h3 className="mb-3 text-sm font-semibold text-gray-500 uppercase tracking-wide">
            {group.date}
          </h3>
          <div className="relative space-y-4">
            <div className="absolute top-0 bottom-0 left-5 w-px bg-gray-200" />
            {(mergeSharedFlights
              ? clusterByKey(group.entries, (e) =>
                  sharedEntryKey(e.item, {
                    displayType: e.displayType,
                    legIndex: e.legIndex,
                    timeLabels: [e.timeLabel, e.secondaryTimeLabel ?? ""],
                  })
                )
              : group.entries.map((e) => [e])
            ).map((cluster) => {
        if (cluster.length > 1) return renderShared(cluster);
        const entry = cluster[0];
        const colorKey = entry.displayType;
        const badgeLabel = entry.displayType.startsWith("Lodging")
          ? "Lodging"
          : entry.displayType.startsWith("Parking")
          ? "Parking"
          : entry.displayType;
        return (
          <div key={entry.key} className="relative flex gap-4 pl-12">
            <div
              className={`absolute left-3 top-1 h-5 w-5 rounded-full ${typeColors[colorKey] || "bg-gray-100 text-gray-700"} flex items-center justify-center`}
            >
              {getTypeIcon(colorKey)}
            </div>
            <div
              className={`flex-1 rounded-lg border border-gray-200 bg-white p-3 sm:p-4 ${onEdit ? "cursor-pointer hover:border-gray-300" : ""}`}
              onClick={() => onEdit?.(entry.item)}
            >
              <div className="mb-1 flex items-center gap-1.5 sm:gap-2">
                <div className="flex flex-1 flex-wrap items-center gap-1.5 sm:gap-2">
                  <span
                    className={`rounded px-2 py-0.5 text-xs font-medium ${typeColors[colorKey]}`}
                  >
                    {badgeLabel}
                  </span>
                  <span
                    className={`rounded px-2 py-0.5 text-xs font-medium ${statusStyles[entry.item.status]}`}
                  >
                    {entry.item.status}
                  </span>
                  {entry.item.confirmationNumber && (
                    <button
                      type="button"
                      onClick={(e) => {
                        e.stopPropagation();
                        copyConfirmation(entry.key, entry.item.confirmationNumber!);
                      }}
                      className={`text-xs transition-colors ${copiedKey === entry.key ? "text-green-600" : "text-gray-400 hover:text-gray-600"}`}
                      title="Click to copy confirmation number"
                    >
                      {copiedKey === entry.key ? "Copied!" : `#${entry.item.confirmationNumber}`}
                    </button>
                  )}
                </div>
                {onHistory && (
                  <button
                    type="button"
                    onClick={(e) => {
                      e.stopPropagation();
                      onHistory(entry.item);
                    }}
                    className="ml-auto shrink-0 rounded p-1 text-gray-300 hover:bg-gray-100 hover:text-gray-600"
                    title="History"
                  >
                    <History className="h-4 w-4" />
                  </button>
                )}
                {onDelete && (
                  <button
                    type="button"
                    onClick={(e) => {
                      e.stopPropagation();
                      if (window.confirm("Delete this item?")) {
                        onDelete(entry.item);
                      }
                    }}
                    className="ml-auto shrink-0 rounded p-1 text-gray-300 hover:bg-red-50 hover:text-red-500"
                    title="Delete"
                  >
                    <TrashIcon />
                  </button>
                )}
              </div>
              <h4 className="font-medium text-gray-900">{entry.title}</h4>
              <p className="text-sm text-gray-500">{entry.timeLabel}</p>
              {entry.secondaryTimeLabel && (
                <p className="text-sm text-gray-500">{entry.secondaryTimeLabel}</p>
              )}
              {(() => {
                const address = addressOf(entry.item);
                return address ? <AddressLine address={address} /> : null;
              })()}
              {showCost && entry.item.totalCost != null && (
                <p className="mt-1 text-sm font-medium text-gray-700">
                  {entry.item.currency || "USD"}{" "}
                  {entry.item.totalCost.toFixed(2)}
                </p>
              )}
              <TravelerChips entry={entry} className="mt-2" />
            </div>
          </div>
        );
      })}
          </div>
        </div>
      ))}
    </div>
  );

  return (
    <div>
      {activeEntries.length ? (
        renderDayGroups(activeEntries, true)
      ) : (
        <p className="py-8 text-center text-sm text-gray-400">
          No active itinerary items.
        </p>
      )}

      {cancelledEntries.length > 0 && (
        <div className="mt-8 border-t border-gray-200 pt-4">
          <button
            type="button"
            onClick={() => setShowCancelled((v) => !v)}
            aria-expanded={showCancelled}
            className="flex items-center gap-1 text-sm font-semibold uppercase tracking-wide text-gray-500 hover:text-gray-700"
          >
            Cancelled ({new Set(cancelledEntries.map((e) => e.item.id)).size})
            {showCancelled ? <ChevronUp className="h-3.5 w-3.5" /> : <ChevronDown className="h-3.5 w-3.5" />}
          </button>
          {showCancelled && (
            <div className="mt-4 opacity-75">{renderDayGroups(cancelledEntries, false)}</div>
          )}
        </div>
      )}
    </div>
  );
}
