import { useEffect, useState, useCallback, useRef } from "react";
import { useParams, Link, useNavigate } from "react-router-dom";
import { ChevronDown, ChevronUp, History } from "lucide-react";
import {
  trips as tripsApi,
  participants as participantsApi,
  itineraries as itinerariesApi,
  invitesApi,
  usersApi,
  audit as auditApi,
  ApiError,
  isConnectionChange,
  type Invite,
  type UserSummary,
} from "../lib/api";
import type { Trip, Participant, Itinerary, AuditEntityType, AuditPage } from "../lib/types";
import { formatDateRange, formatDateTime } from "../lib/format";
import { useAuth } from "../lib/auth";
import { offline, type TripBundle } from "../lib/offline";
import { getConnectionState, useConnection } from "../lib/offline/connection";
import { useOffline } from "../lib/offline/offlineContext";
import {
  autoLoadDecision,
  isReadOnly,
  notLiveView,
  shouldWriteThrough,
  type LiveLoadOutcome,
} from "../lib/offline/pageRules";
import { FormError } from "../components/FormError";
import { errorText } from "../lib/stepUp";
import { ItineraryTimeline } from "../components/ItineraryTimeline";
import { EditTripModal } from "../components/EditTripModal";
import { ItineraryForm } from "../components/ItineraryForm";
import { reservationPrefill } from "../lib/sharedReservations";
import { ActivityFeed } from "../components/ActivityFeed";
import { HistoryModal } from "../components/HistoryModal";

// Activity filter: entity types that live under a trip (specs/AUDIT_TDD.md 9.3).
const TRIP_ENTITY_TYPES: Array<{ value: AuditEntityType; label: string }> = [
  { value: "trip", label: "Trip" },
  { value: "itinerary", label: "Itinerary item" },
  { value: "expense", label: "Expense" },
  { value: "participant", label: "Participant" },
  { value: "document", label: "Document" },
  { value: "invite", label: "Invite" },
];

const EMPTY_AUDIT_PAGE: AuditPage = { events: [], nextCursor: null };

// Per-item history target; the modal title is the item's label.
interface HistoryTarget {
  entityType: "itinerary" | "participant";
  id: string;
  title: string;
}

// Short label for an itinerary item, used as the history modal title and in the
// item history list. Mirrors the titles ItineraryTimeline derives, kept minimal.
function itineraryLabel(item: Itinerary): string {
  const c = item.content as Record<string, unknown>;
  const s = (v: unknown) => (typeof v === "string" ? v.trim() : "");
  switch (item.type) {
    case "Flight": {
      const legs = Array.isArray(c.legs) ? (c.legs as Array<Record<string, unknown>>) : [];
      const first = legs[0] ?? {};
      return `${s(first.airline)} ${s(first.flightNumber)}`.trim() || "Flight";
    }
    case "Lodging":
      return s(c.name) || "Lodging";
    case "Rail":
      return `${s(c.trainOperator)} ${s(c.trainNumber)}`.trim() || "Rail";
    case "Car":
      return s(c.rentalCompany) || "Car";
    case "Restaurant":
      return s(c.restaurantName) || "Restaurant";
    case "Transport":
      return s(c.operator) || "Transport";
    case "Activity":
      return s(c.name) || "Activity";
    case "Parking":
      return s(c.facilityName) || "Parking";
    default:
      return item.type;
  }
}

const LOAD_ERROR = "Failed to load trip";
// Shown near the submit button of a form that is open while the page is read-only (TDD 11.7).
// `offline`: the draft stays in the open page. `signin_needed`: Sign in is a full navigation.
const KEPT_LINE = "No connection. Your changes are kept.";
const SIGNED_OUT_LINE = "Signed out. Signing in reloads the page, and changes not saved here will be lost.";

/** The last live load of one (trip, user) key, for `autoLoadDecision`. */
interface LiveLoadRecord {
  key: string;
  startAt: number;
  outcome: LiveLoadOutcome;
  /** The error text of a failed load, shown while the page waits to try again. */
  message: string;
}

export function TripDetail() {
  const { tripId } = useParams<{ tripId: string }>();
  const { user, signingOut } = useAuth();
  const navigate = useNavigate();
  const conn = useConnection();
  const { installed, refresh } = useOffline();
  const userId = user?.id;

  const [trip, setTrip] = useState<Trip | null>(null);
  const [participants, setParticipants] = useState<Participant[]>([]);
  const [items, setItems] = useState<Itinerary[]>([]);
  const [pendingInvites, setPendingInvites] = useState<Invite[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  // A failed live read while the state is still live: the error comes with a Retry (TDD 11.3).
  const [canRetry, setCanRetry] = useState(false);
  // Not live and nothing to show for this trip: the line that replaces the page (FDD 5.5).
  const [notice, setNotice] = useState("");
  // Set only while the page shows a saved copy.
  const [savedAt, setSavedAt] = useState<string | null>(null);
  // Not live, or the data on screen is a saved copy: no write control. Write controls come back
  // when fresh data has loaded, not when the state flips (TDD 11.7).
  const readOnly = isReadOnly(conn, savedAt !== null);
  const disabledNote = conn === "signin_needed" ? SIGNED_OUT_LINE : KEPT_LINE;
  // The two lists whose read failed on the connection: shown as "could not load", never as empty.
  const [invitesFailed, setInvitesFailed] = useState(false);
  const [usersFailed, setUsersFailed] = useState(false);
  const [editingTrip, setEditingTrip] = useState(false);
  const [editingItem, setEditingItem] = useState<Itinerary | null>(null);
  const [addingItem, setAddingItem] = useState(false);
  // Seeds the add form with a flight, stay or tour already in the trip ("Add a reservation" on a shared card).
  const [addPrefill, setAddPrefill] = useState<Itinerary | null>(null);

  const [showParticipants, setShowParticipants] = useState(false);

  // Invite form state
  const [showInvite, setShowInvite] = useState(false);
  const [inviteMode, setInviteMode] = useState<"existing" | "new">("existing");
  const [inviteUserId, setInviteUserId] = useState("");
  const [inviteName, setInviteName] = useState("");
  const [inviteError, setInviteError] = useState("");
  const [inviteSuccess, setInviteSuccess] = useState("");
  const [inviteSending, setInviteSending] = useState(false);
  const [participantInviteError, setParticipantInviteError] = useState("");
  const [allUsers, setAllUsers] = useState<UserSummary[]>([]);
  const [inviteSendingForParticipant, setInviteSendingForParticipant] = useState<Record<string, boolean>>({});
  const [copiedInviteId, setCopiedInviteId] = useState<string | null>(null);
  const [copyingInviteId, setCopyingInviteId] = useState<string | null>(null);

  // Activity section (specs/AUDIT_TDD.md 9.3): collapsed by default so nothing is
  // fetched until an Editor or Owner opens it.
  const [showActivity, setShowActivity] = useState(false);
  const [activityActor, setActivityActor] = useState("");
  const [activityEntityType, setActivityEntityType] = useState<"" | AuditEntityType>("");
  const [activitySinceDate, setActivitySinceDate] = useState("");
  const [activityUntilDate, setActivityUntilDate] = useState("");
  const [historyTarget, setHistoryTarget] = useState<HistoryTarget | null>(null);
  // Bumped whenever the page's data state changes (every write handler sets one of these
  // after its API call), so an open Activity feed reloads and shows the new event at the top.
  const [activityVersion, setActivityVersion] = useState(0);
  useEffect(() => {
    setActivityVersion((v) => v + 1);
  }, [trip, items, participants, pendingInvites]);

  // Where the trip, participants and items on screen came from, written in the same synchronous
  // block as the three setState calls of the load that produced them (they render in one batch).
  // The write-through below only trusts "live" data for this trip and this user.
  const source = useRef<{ kind: "live" | "saved"; tripId: string; userId: string | undefined } | null>(null);
  // The sequence write handlers compare against. Bumped when a live load starts and when it applies
  // (or a saved view replaces the data), and when the trip changes: a write answered under a
  // different number reloads instead of patching state.
  const loadSeq = useRef(0);
  // Which live load, and which saved/notice view, is current. A load that is no longer current drops
  // its answer. A flip of the connection state does NOT retire a live load; a new live load, a trip
  // change and unmount do.
  const liveId = useRef(0);
  const viewId = useRef(0);
  const tripKey = `${tripId ?? ""}\u0000${userId ?? ""}`;
  const activeKey = useRef(tripKey);
  // The last triple handed to saveLoadedTrip, so a re-run of the effect never writes it twice.
  const lastWritten = useRef<{ trip: Trip; participants: Participant[]; items: Itinerary[] } | null>(null);
  // When the last live load of this trip for this user started and how it ended (autoLoadDecision).
  const liveLoad = useRef<LiveLoadRecord | null>(null);
  // The latest `load`, for handlers whose answer arrives after a render with an older connection state.
  const loadRef = useRef<(explicit?: boolean, afterWrite?: boolean) => Promise<number | undefined>>(
    async () => undefined
  );
  // Bumped each time a write handler patches state. A live load notes it at its start: if it changed
  // by the time the load would apply, the load's answer may be older than the write.
  const writeSeq = useRef(0);
  // False after unmount (also between the two runs of StrictMode's check): no reload then.
  const mounted = useRef(false);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  // Write-through (TDD 11.4, 11.7): the guard is shouldWriteThrough, with the state read now.
  useEffect(() => {
    const last = lastWritten.current;
    const alreadyWritten =
      last !== null && last.trip === trip && last.participants === participants && last.items === items;
    const ok = shouldWriteThrough({
      installed,
      userId,
      tripId,
      conn: getConnectionState(),
      signingOut,
      trip,
      participants,
      items,
      source: source.current,
      alreadyWritten,
    });
    // shouldWriteThrough is false without a user and a trip; the checks only narrow the types.
    if (!ok || !userId || !trip) return;
    lastWritten.current = { trip, participants, items };
    void offline.saveLoadedTrip(userId, trip, participants, items).then(() => refresh());
    // `conn` is a trigger: live data applied while the state was not `live` is written when it returns.
  }, [trip, participants, items, installed, userId, tripId, signingOut, refresh, conn]);

  // Going read-only closes the history modal. An open form or modal stays open with what was typed,
  // its submit disabled (TDD 11.7).
  useEffect(() => {
    if (readOnly) setHistoryTarget(null);
  }, [readOnly]);

  // Trip feed loader. ActivityFeed reloads whenever this identity changes, so it is
  // keyed on the filter state and on activityVersion.
  const loadActivity = useCallback(
    (cursor: string | null) => {
      if (!tripId) return Promise.resolve(EMPTY_AUDIT_PAGE);
      return auditApi.trip(tripId, {
        cursor: cursor ?? undefined,
        actorUserId: activityActor || undefined,
        entityType: activityEntityType || undefined,
        since: activitySinceDate ? `${activitySinceDate}T00:00:00.000Z` : undefined,
        until: activityUntilDate ? `${activityUntilDate}T23:59:59.999Z` : undefined,
      });
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps -- activityVersion is a reload trigger
    [tripId, activityActor, activityEntityType, activitySinceDate, activityUntilDate, activityVersion]
  );

  // Per-item loader for HistoryModal; changes identity with the selected item.
  const loadHistory = useCallback(
    (cursor: string | null) => {
      if (!tripId || !historyTarget) return Promise.resolve(EMPTY_AUDIT_PAGE);
      return auditApi.entity(tripId, historyTarget.entityType, historyTarget.id, {
        cursor: cursor ?? undefined,
      });
    },
    [tripId, historyTarget]
  );
  const closeHistory = useCallback(() => setHistoryTarget(null), []);

  const showCopied = (id: string) => {
    setCopiedInviteId(id);
    setTimeout(() => setCopiedInviteId((cur) => cur === id ? null : cur), 2000);
  };

  /**
   * Copies an invite's link. The device entrance lists invites with an empty token (TDD 10.4b H1): such a
   * row fetches the list again with the step-up options and copies from that answer, or shows the
   * step-up message with "Sign in". A link is never built from an empty token.
   */
  const inviteLinkTitle = (inv: Invite) =>
    inv.token ? `${window.location.origin}/invite/${inv.token}` : undefined;

  const copyInviteLink = async (inv: Invite) => {
    if (!tripId) return;
    setParticipantInviteError("");
    let token = inv.token;
    let fetched = false;
    if (!token) {
      const seq = loadSeq.current;
      setCopyingInviteId(inv.id);
      try {
        const fresh = await invitesApi.listStepUp(tripId);
        // Only a still-pending invite has a usable link (Phase 3 re-review R4).
        token = fresh.find((x) => x.id === inv.id && x.status === "pending")?.token ?? "";
        if (!token) {
          setParticipantInviteError("This invite is no longer pending");
          return;
        }
        fetched = true;
        // Keep the link on the row (page state only, never the offline store), so a second tap copies
        // inside the tap itself: Safari refuses a clipboard write made after an awaited fetch (R1).
        if (!answeredUnderOlderLoad(seq)) {
          const withToken = token;
          setPendingInvites((prev) => prev.map((x) => (x.id === inv.id ? { ...x, token: withToken } : x)));
        }
      } catch (err: unknown) {
        setParticipantInviteError(errorText(err, (e) => (e instanceof Error ? e.message : "Could not get the invite link")));
        return;
      } finally {
        setCopyingInviteId((cur) => (cur === inv.id ? null : cur));
      }
    }
    try {
      await navigator.clipboard.writeText(`${window.location.origin}/invite/${token}`);
      showCopied(inv.id);
    } catch {
      setParticipantInviteError(fetched ? "Link ready. Tap “Copy invite link” again." : "Could not copy the link");
    }
  };

  /**
   * Loads the trip for the current state. In `live` it asks autoLoadDecision first (TDD 11.7) and
   * answers the milliseconds to wait when an automatic load is too soon; the effect below arms the
   * one timer. `explicit` (Retry, a write answered under an older load) always loads.
   * `afterWrite` marks the one extra load that follows a load dropped because a write patched state
   * meanwhile: it applies whatever it reads, so the chain is one step long.
   */
  const load = useCallback(
    async (explicit = false, afterWrite = false): Promise<number | undefined> => {
      if (!tripId) return undefined;

      // Drops everything of the trip from the screen: nothing of it may stay under a new id, a
      // refusal, or a store that is no longer this user's.
      const dropData = () => {
        source.current = null;
        setTrip(null);
        setParticipants([]);
        setItems([]);
        setPendingInvites([]);
        setSavedAt(null);
      };
      // The trip is gone from the screen, and so are the drafts made against it.
      const closeForms = () => {
        setEditingTrip(false);
        setAddingItem(false);
        setAddPrefill(null);
        setEditingItem(null);
        setShowInvite(false);
        setInviteSuccess("");
      };

      // A different trip or user than the data on screen: drop it, so it is never shown (or written
      // through) under the new id while this load runs.
      const shown = source.current;
      if (shown && (shown.tripId !== tripId || shown.userId !== userId)) {
        dropData();
        setLoading(true);
      }
      // Live data of a completed load for this trip and this user is on screen.
      const liveOnScreen =
        source.current !== null &&
        source.current.kind === "live" &&
        source.current.tripId === tripId &&
        source.current.userId === userId;

      const key = `${tripId}\u0000${userId ?? ""}`;
      if (conn === "live") {
        const prev = liveLoad.current !== null && liveLoad.current.key === key ? liveLoad.current : null;
        const decision = autoLoadDecision({
          now: Date.now(),
          lastStartAt: prev ? prev.startAt : null,
          last: prev ? prev.outcome : null,
          liveOnScreen,
          explicit,
        });
        if (decision.kind === "skip") return undefined;
        if (decision.kind === "wait") {
          // The last live load failed a moment ago: show its error with Retry until the timer.
          setError(prev && prev.message ? prev.message : LOAD_ERROR);
          setCanRetry(true);
          setLoading(false);
          return decision.ms;
        }
      }

      if (conn !== "live") {
        // A saved copy, the live data already on screen, or the notice. A live load that is in
        // flight is not touched: it still completes and applies over this.
        const id = ++viewId.current;
        const current = () => mounted.current && viewId.current === id;
        let yielded = false;
        try {
          // Live data for this trip stays unless the rule says otherwise, so a blip does not swap
          // the content: the bundle is looked up (hasBundle) only when no live data is on screen.
          let bundle: TripBundle | undefined;
          let owned = false;
          if (liveOnScreen) {
            owned = installed && userId ? (await offline.status(userId)) !== null : false;
          } else if (installed && userId) {
            bundle = await offline.getBundle(userId, tripId);
          }
          if (!current()) return undefined;
          // The state is `live` again: the live path owns the page, and the load its state change
          // starts answers it. This view is not applied and the page keeps its Loading state.
          if (getConnectionState() === "live") {
            yielded = true;
            return undefined;
          }
          const view = notLiveView({
            installed,
            userId: userId ?? null,
            hasBundle: bundle !== undefined,
            liveOnScreen,
            storeOwnedByUser: owned,
          });
          setError("");
          setCanRetry(false);
          setInvitesFailed(false);
          setUsersFailed(false);
          if (view.kind === "saved" && bundle) {
            loadSeq.current++;
            source.current = { kind: "saved", tripId, userId };
            setTrip(bundle.trip);
            setParticipants(bundle.participants);
            setItems(bundle.itineraries);
            setPendingInvites([]);
            setSavedAt(bundle.syncedAt);
            setNotice("");
          } else if (view.kind === "keep") {
            // This trip is on screen from the API (read-only now): keep it.
            setNotice("");
          } else {
            // Nothing to show of this trip: a saved copy gone from the store, or live data of a
            // store that is no longer this user's, must not stay on screen.
            loadSeq.current++;
            dropData();
            closeForms();
            setNotice(view.kind === "notice" ? view.text : "");
          }
        } finally {
          if (current() && !yielded) setLoading(false);
        }
        return undefined;
      }

      const id = ++liveId.current;
      viewId.current++;
      loadSeq.current++;
      // Not current: a newer live load started, the trip changed, or the page unmounted.
      const current = () => mounted.current && liveId.current === id;
      const writesAtStart = writeSeq.current;
      const rec: LiveLoadRecord = { key, startAt: Date.now(), outcome: "running", message: "" };
      liveLoad.current = rec;
      // True when the read failed because the state left `live`: the page stays on "Loading..."
      // until the view that the state change triggers has answered.
      let waitForRerun = false;
      try {
        // Invites are an Owner-only list: a refusal is an answer and means "none shown". A failure
        // on the connection must not pass for an empty list, so it is carried out of the call.
        const invites = invitesApi
          .list(tripId)
          .then((list) => ({ list, failed: false }))
          .catch((e: unknown) => ({ list: [] as Invite[], failed: isConnectionChange(e) }));
        const [t, p, i, inv] = await Promise.all([
          tripsApi.get(tripId),
          participantsApi.list(tripId),
          itinerariesApi.list(tripId),
          invites,
        ]);
        if (!current()) return undefined;
        if (getConnectionState() !== "live") {
          // The state left `live` while the reads were in flight. The answers are still a valid live
          // answer for this user and trip: they go on screen read-only by the same rule as live data
          // on screen when the state leaves `live`. They are not written through (the guard re-reads
          // the state).
          const owned = installed && userId ? (await offline.status(userId)) !== null : false;
          if (!current()) return undefined;
          const view = notLiveView({
            installed,
            userId: userId ?? null,
            hasBundle: false,
            liveOnScreen: true,
            storeOwnedByUser: owned,
          });
          // Back to `live` during that wait: the answers are applied as live data below.
          if (view.kind !== "keep" && getConnectionState() !== "live") {
            rec.outcome = "ok";
            loadSeq.current++;
            viewId.current++;
            dropData();
            closeForms();
            setError("");
            setCanRetry(false);
            setNotice(view.kind === "notice" ? view.text : "");
            return undefined;
          }
        }
        if (!afterWrite && writeSeq.current !== writesAtStart) {
          // A write patched state after this load started: these answers may be older than it. Drop
          // them and read once more. That load skips this check, so it cannot chain.
          rec.outcome = "ok";
          waitForRerun = true;
          void loadRef.current(true, true);
          return undefined;
        }
        loadSeq.current++;
        viewId.current++;
        source.current = { kind: "live", tripId, userId };
        setTrip(t);
        setParticipants(p);
        setItems(i);
        setPendingInvites(inv.list.filter((x) => x.status === "pending"));
        setInvitesFailed(inv.failed);
        setSavedAt(null);
        setNotice("");
        setError("");
        setCanRetry(false);
        rec.outcome = "ok";
      } catch (err: unknown) {
        if (err instanceof ApiError && err.kind === "http" && (err.status === 403 || err.status === 404)) {
          // An answer: the trip is gone or closed to this user, and so is the saved copy.
          if (userId) {
            await offline.deleteBundle(userId, tripId);
            void refresh();
          }
        }
        if (!current()) return undefined;
        const message = err instanceof Error && err.message ? err.message : LOAD_ERROR;
        rec.message = message;
        if (isConnectionChange(err)) {
          rec.outcome = "connection";
          // request() has already moved the state. If it left `live`, the view for it shows.
          if (getConnectionState() !== "live") {
            waitForRerun = true;
            return undefined;
          }
          setError(message);
          setCanRetry(true);
        } else {
          rec.outcome = "failed";
          // An answer such as 403 or a bad body: whatever is on screen is not this answer's.
          dropData();
          closeForms();
          setError(message);
          setCanRetry(false);
        }
      } finally {
        if (current() && !waitForRerun) setLoading(false);
      }
      return undefined;
    },
    [tripId, userId, conn, installed, refresh]
  );
  useEffect(() => {
    loadRef.current = load;
  }, [load]);

  // Runs when the trip, the user or the connection state changes, never on an outcome. The cleanup
  // clears the wait timer only: a live load in flight survives a flip of the state and applies when
  // it settles. A different trip or user retires it (an unmount is covered by `mounted`).
  useEffect(() => {
    if (activeKey.current !== tripKey) {
      activeKey.current = tripKey;
      liveId.current++;
      viewId.current++;
      loadSeq.current++;
      liveLoad.current = null;
    }
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const run = () => {
      void load().then((ms) => {
        if (ms !== undefined && !cancelled) timer = setTimeout(run, ms);
      });
    };
    run();
    return () => {
      cancelled = true;
      if (timer !== undefined) clearTimeout(timer);
    };
  }, [load, tripKey]);

  // A write answered under an older load (the user changed, the role changed, the page reloaded)
  // must not patch state from the closure it started in: reload instead (TDD 11.7). True = dropped.
  const answeredUnderOlderLoad = (seqAtStart: number): boolean => {
    if (seqAtStart === loadSeq.current) {
      // The caller patches state next: a live load already in flight must not overwrite it.
      writeSeq.current++;
      return false;
    }
    if (mounted.current) void loadRef.current(true);
    return true;
  };

  // Determine role from participant record, falling back to global role
  const myParticipant = participants.find((p) => p.userId === user?.id);
  const tripRole = myParticipant?.role;
  // The role rules, without the connection. Forms mount on these, so a draft survives a lost
  // connection but not a lost role.
  const mayEdit =
    user?.role === "admin" ||
    tripRole === "Owner" ||
    tripRole === "Editor";
  const mayManageParticipants =
    user?.role === "admin" ||
    tripRole === "Owner";
  // Not live: no write control, whatever the role (`readOnly` only removes controls).
  const canEdit = mayEdit && !readOnly;
  const canManageParticipants = mayManageParticipants && !readOnly;
  // A lost role closes the forms (their state too, so they do not come back with the old draft).
  useEffect(() => {
    if (!mayEdit) {
      setEditingTrip(false);
      setAddingItem(false);
      setAddPrefill(null);
      setEditingItem(null);
    }
    if (!mayManageParticipants) {
      setShowInvite(false);
      setInviteSuccess("");
    }
  }, [mayEdit, mayManageParticipants]);
  // Audit history is for Editors and Owners only (global admins count as Owner).
  // Same derivation as the edit controls; the API enforces the rule independently.
  const canViewHistory = canEdit;
  const activityPeople = participants.filter(
    (p): p is Participant & { userId: string } => p.userId !== null
  );

  // Retry always loads. With a trip on screen the page stays up (an open form keeps its contents).
  const retry = () => {
    setError("");
    setCanRetry(false);
    if (!trip) setLoading(true);
    void load(true);
  };
  const retryButton = canRetry && (
    <button
      type="button"
      onClick={retry}
      className="mt-4 rounded-lg border border-gray-300 px-4 py-2 text-sm font-medium text-gray-700 hover:bg-gray-50"
    >
      Retry
    </button>
  );

  if (loading) {
    return <p className="py-20 text-center text-gray-400">Loading...</p>;
  }
  if (error && !trip) {
    return (
      <div className="py-20 text-center">
        <p className="text-red-500">{error}</p>
        {retryButton}
      </div>
    );
  }
  if (!trip) {
    if (notice) {
      return (
        <div className="mx-auto max-w-4xl px-4 py-20 text-center">
          <p className="text-gray-500">{notice}</p>
          <Link
            to="/"
            className="mt-4 inline-flex items-center text-sm font-medium text-gray-500 hover:text-gray-900 transition-colors"
          >
            &larr; Back to Trips
          </Link>
        </div>
      );
    }
    return <p className="py-20 text-center text-gray-400">Trip not found.</p>;
  }

  // Pending invites are never rendered while the page is read-only, saved copy or not live.
  const shownInvites = readOnly ? [] : pendingInvites;

  const handleSaveTrip = async (data: Partial<Trip>) => {
    const seq = loadSeq.current;
    const updated = await tripsApi.update(trip.id, data);
    if (answeredUnderOlderLoad(seq)) return;
    setTrip(updated);
  };

  const handleSaveItem = async (data: Parameters<typeof itinerariesApi.create>[1]) => {
    const seq = loadSeq.current;
    if (editingItem) {
      const updated = await itinerariesApi.update(trip.id, editingItem.id, data);
      if (answeredUnderOlderLoad(seq)) return;
      setItems(items.map((i) => (i.id === updated.id ? updated : i)));
    } else {
      const created = await itinerariesApi.create(trip.id, data);
      if (answeredUnderOlderLoad(seq)) return;
      setItems([...items, created]);
    }
  };

  return (
    <div className="mx-auto max-w-4xl px-4 py-6 sm:px-6 sm:py-10">
      {/* Header */}
      <div className="mb-6 flex items-center justify-between">
        <Link
          to="/"
          className="inline-flex items-center text-sm font-medium text-gray-500 hover:text-gray-900 transition-colors"
        >
          &larr; Back to Trips
        </Link>
        <img src="/favicon.png" alt="Clawdbot Logo" className="h-10 w-10 opacity-80" />
      </div>

      {error && (
        <div className="mb-6 rounded-lg border border-red-200 bg-red-50 px-4 py-3 text-center">
          <p className="text-sm text-red-600">{error}</p>
          {retryButton}
        </div>
      )}

      {/* Hero Header */}
      <div className="mb-6 rounded-xl border border-gray-200 bg-white p-5 sm:mb-8 sm:p-8">
        <div className="flex flex-col gap-4 sm:flex-row sm:items-start sm:justify-between">
          <div className="min-w-0">
            <h1 className="text-2xl font-bold text-gray-900 sm:text-3xl">{trip.name}</h1>
            {trip.destination && (
              <p className="mt-1 text-lg text-gray-600">{trip.destination}</p>
            )}
            <p className="mt-2 text-sm text-gray-400">
              {formatDateRange(trip.startDate, trip.endDate)}
            </p>
            {savedAt && (
              <p className="mt-1 text-xs text-gray-400">Saved {formatDateTime(savedAt)}</p>
            )}
            {trip.description && (
              <p className="mt-3 text-sm text-gray-600">{trip.description}</p>
            )}
          </div>
          {canEdit && (
            <div className="flex gap-2">
              <button
                onClick={() => setEditingTrip(true)}
                className="rounded-lg border border-gray-300 px-4 py-2 text-sm font-medium text-gray-700 hover:bg-gray-50"
              >
                Edit Trip
              </button>
              {(user?.role === "admin" || tripRole === "Owner") && (
                <button
                  onClick={async () => {
                    if (!tripId || !confirm("Delete this trip?")) return;
                    await tripsApi.delete(tripId);
                    if (userId) {
                      await offline.deleteBundle(userId, tripId);
                      void refresh();
                    }
                    navigate("/");
                  }}
                  className="rounded-lg border border-red-200 px-4 py-2 text-sm font-medium text-red-600 hover:bg-red-50"
                >
                  Delete Trip
                </button>
              )}
            </div>
          )}
        </div>
      </div>

      {/* Participants */}
      <div className="mb-8">
        <div className="mb-3 flex items-center justify-between">
          <button
            type="button"
            onClick={() => setShowParticipants((v) => !v)}
            className="flex items-center gap-1 text-sm font-semibold uppercase tracking-wide text-gray-500 hover:text-gray-700"
          >
            Participants
            {showParticipants ? <ChevronUp className="h-3.5 w-3.5" /> : <ChevronDown className="h-3.5 w-3.5" />}
          </button>
          {showParticipants && canManageParticipants && (
            <button
              onClick={() => {
                const opening = !showInvite;
                setShowInvite(opening);
                if (opening && allUsers.length === 0) {
                  setUsersFailed(false);
                  usersApi.list().then(setAllUsers).catch(() => setUsersFailed(true));
                }
              }}
              className="rounded-lg bg-accent px-4 py-2 text-sm font-medium text-white hover:bg-accent-hover"
            >
              + Add
            </button>
          )}
        </div>

        {showParticipants && showInvite && mayManageParticipants && (() => {
          const participantUserIds = new Set(participants.map((p) => p.userId));
          const availableUsers = allUsers.filter((u) => !participantUserIds.has(u.id));
          return (
          <form
            onSubmit={async (e) => {
              e.preventDefault();
              if (readOnly) return;
              if (!tripId) return;
              setInviteError("");
              setInviteSuccess("");
              setInviteSending(true);
              const seq = loadSeq.current;
              try {
                if (inviteMode === "existing") {
                  const selected = allUsers.find((u) => u.id === inviteUserId);
                  if (!selected) return;
                  const p = await participantsApi.create(tripId, {
                    userId: selected.id,
                    name: selected.name,
                    role: "Viewer",
                  });
                  if (!answeredUnderOlderLoad(seq)) setParticipants([...participants, p]);
                  setInviteUserId("");
                  setShowInvite(false);
                } else {
                  const inv = await invitesApi.create(tripId, { name: inviteName || undefined });
                  const link = `${window.location.origin}/invite/${inv.token}`;
                  setInviteSuccess(link);
                  if (!answeredUnderOlderLoad(seq)) setPendingInvites([...pendingInvites, inv]);
                  setInviteName("");
                }
              } catch (err: unknown) {
                setInviteError(errorText(err, (e) => (e instanceof Error ? e.message : "Failed to create invite")));
              } finally {
                setInviteSending(false);
              }
            }}
            className="mb-4 rounded-lg border border-gray-200 bg-white p-4"
          >
            <div className="mb-3 flex gap-1 rounded-lg bg-gray-100 p-0.5 text-sm">
              {(["existing", "new"] as const).map((m) => (
                <button
                  key={m}
                  type="button"
                  onClick={() => { setInviteMode(m); setInviteUserId(""); setInviteName(""); setInviteSuccess(""); setInviteError(""); }}
                  className={`flex-1 rounded-md px-3 py-1.5 font-medium transition-colors ${inviteMode === m ? "bg-white text-gray-900 shadow-sm" : "text-gray-500 hover:text-gray-700"}`}
                >
                  {m === "existing" ? "Existing user" : "New user"}
                </button>
              ))}
            </div>
            <div className="flex gap-3">
              {inviteMode === "existing" ? (
                <select
                  className="flex-1 rounded-lg border border-gray-300 px-3 py-2 text-sm focus:border-accent focus:outline-none"
                  value={inviteUserId}
                  onChange={(e) => setInviteUserId(e.target.value)}
                  required
                >
                  <option value="">Select a user...</option>
                  {availableUsers.map((u) => (
                    <option key={u.id} value={u.id}>{u.name}</option>
                  ))}
                </select>
              ) : (
                <input
                  className="flex-1 rounded-lg border border-gray-300 px-3 py-2 text-sm focus:border-accent focus:outline-none"
                  type="text"
                  placeholder="Name"
                  value={inviteName}
                  onChange={(e) => setInviteName(e.target.value)}
                />
              )}
              <button
                type="submit"
                disabled={inviteSending || readOnly}
                className="rounded-lg bg-accent px-4 py-2 text-sm font-medium text-white hover:bg-accent-hover disabled:opacity-50"
              >
                {inviteSending ? "..." : "Create Invite"}
              </button>
            </div>
            {readOnly && <p className="mt-2 text-sm text-gray-500">{disabledNote}</p>}
            {inviteMode === "existing" && usersFailed && allUsers.length === 0 && (
              <p className="mt-2 text-sm text-red-600">Could not load users.</p>
            )}
            <FormError message={inviteError} className="mt-2 text-sm text-red-600" />
            {inviteSuccess && !readOnly && (
              <div className="mt-3">
                <p className="mb-1 text-sm text-green-600">Invite created! Share this link:</p>
                <div className="flex items-center gap-2">
                  <input
                    className="flex-1 rounded-lg border border-gray-300 bg-gray-50 px-3 py-2 text-xs text-gray-600"
                    value={inviteSuccess}
                    readOnly
                    onFocus={(e) => e.target.select()}
                  />
                  <button
                    type="button"
                    onClick={() => navigator.clipboard.writeText(inviteSuccess)}
                    className="rounded-lg border border-gray-300 px-3 py-2 text-sm font-medium text-gray-700 hover:bg-gray-50"
                  >
                    Copy
                  </button>
                </div>
              </div>
            )}
          </form>
          );
        })()}

        {/* Participants + pending invites */}
        {showParticipants && (() => {
          // Build a map of participantId -> pending invite for deduplication
          const inviteByParticipantId = new Map(
            shownInvites.filter((inv) => inv.participantId).map((inv) => [inv.participantId!, inv])
          );
          // Standalone invites not linked to any participant
          const standaloneInvites = shownInvites.filter((inv) => !inv.participantId);
          const total = participants.length + standaloneInvites.length;
          if (total === 0 && !(canManageParticipants && invitesFailed)) return null;
          return (
            <div className="space-y-1">
              <FormError message={participantInviteError} className="text-sm text-red-600" />
              {canManageParticipants && invitesFailed && (
                <p className="text-sm text-red-600">Could not load pending invites.</p>
              )}
              {[...participants].sort((a, b) => (a.userId ? 0 : 1) - (b.userId ? 0 : 1)).map((p) => {
                const linkedInvite = inviteByParticipantId.get(p.id);
                const hasAccount = p.userId !== null;
                return (
                  <div key={p.id} className={`flex items-center justify-between rounded-lg border px-3 py-2 ${hasAccount ? "border-gray-200 bg-white" : "border-dashed border-gray-200 bg-gray-50"}`}>
                    <div className="flex items-center gap-2">
                      <div className={`flex h-6 w-6 items-center justify-center rounded-full text-xs font-bold ${hasAccount ? "bg-accent-light text-accent" : "bg-gray-100 text-gray-400"}`}>
                        {p.name[0]}
                      </div>
                      <span className={`text-sm ${hasAccount ? "text-gray-700" : "text-gray-500"}`}>
                        {p.name}{p.userId === user?.id ? " (me)" : ""}
                      </span>
                      {!canManageParticipants && p.traveling && (
                        <span className="rounded-full bg-green-100 px-2 py-0.5 text-xs text-green-700">Traveling</span>
                      )}
                      {!hasAccount && (
                        <span className={`rounded-full px-2 py-0.5 text-xs ${linkedInvite ? "bg-amber-100 text-amber-700" : "bg-gray-100 text-gray-500"}`}>
                          {linkedInvite ? "Invite pending" : "No account"}
                        </span>
                      )}
                    </div>
                    <div className="flex items-center gap-2">
                      {canViewHistory && (
                        <button
                          type="button"
                          onClick={() => setHistoryTarget({ entityType: "participant", id: p.id, title: `History: ${p.name}` })}
                          className="rounded p-1 text-gray-300 hover:bg-gray-100 hover:text-gray-600"
                          title="History"
                          aria-label={`History for ${p.name}`}
                        >
                          <History className="h-4 w-4" aria-hidden="true" />
                        </button>
                      )}
                      {canManageParticipants ? (
                        <>
                          {!hasAccount && (
                            linkedInvite ? (
                              <button
                                type="button"
                                onClick={() => void copyInviteLink(linkedInvite)}
                                disabled={copyingInviteId === linkedInvite.id}
                                title={inviteLinkTitle(linkedInvite)}
                                className={`text-xs transition-colors disabled:opacity-50 ${copiedInviteId === linkedInvite.id ? "text-green-600" : "text-accent hover:text-accent-hover"}`}
                              >
                                {copiedInviteId === linkedInvite.id ? "Copied!" : "Copy invite link"}
                              </button>
                            ) : (
                              <button
                                type="button"
                                disabled={inviteSendingForParticipant[p.id]}
                                onClick={async () => {
                                  if (!tripId) return;
                                  setParticipantInviteError("");
                                  setInviteSendingForParticipant((s) => ({ ...s, [p.id]: true }));
                                  const seq = loadSeq.current;
                                  try {
                                    const inv = await invitesApi.create(tripId, { name: p.name, participantId: p.id });
                                    if (!answeredUnderOlderLoad(seq)) setPendingInvites((prev) => [...prev, inv]);
                                  } catch (err: unknown) {
                                    setParticipantInviteError(
                                      errorText(err, (e) => (e instanceof Error ? e.message : "Failed to create invite")),
                                    );
                                  } finally {
                                    setInviteSendingForParticipant((s) => ({ ...s, [p.id]: false }));
                                  }
                                }}
                                className="text-xs text-accent hover:text-accent-hover disabled:opacity-50"
                              >
                                Invite
                              </button>
                            )
                          )}
                          <button
                            type="button"
                            onClick={async () => {
                              if (!tripId) return;
                              const seq = loadSeq.current;
                              const updated = await participantsApi.update(tripId, p.id, { traveling: !p.traveling });
                              if (answeredUnderOlderLoad(seq)) return;
                              setParticipants(participants.map((x) => x.id === p.id ? updated : x));
                            }}
                            className={`rounded-full px-2 py-0.5 text-xs font-medium transition-colors ${p.traveling ? "bg-green-100 text-green-700 hover:bg-green-200" : "bg-gray-100 text-gray-500 hover:bg-gray-200"}`}
                          >
                            {p.traveling ? "Traveling" : "Not traveling"}
                          </button>
                          {hasAccount && (
                            <select
                              className="rounded border border-gray-200 bg-transparent px-2 py-0.5 text-xs text-gray-500 focus:border-accent focus:outline-none"
                              value={p.role}
                              onChange={async (e) => {
                                if (!tripId) return;
                                const seq = loadSeq.current;
                                const updated = await participantsApi.update(tripId, p.id, { role: e.target.value as Participant["role"] });
                                if (p.userId !== null && p.userId === userId) {
                                  // Own role: the saved copy was made for the old role, so it goes
                                  // first (a reload that fails must not leave the richer copy). Then
                                  // reload, so the page holds what the API returns for the new role
                                  // and that is what is written through.
                                  if (userId) {
                                    await offline.deleteBundle(userId, tripId);
                                    void refresh();
                                  }
                                  if (mounted.current) await loadRef.current(true);
                                  return;
                                }
                                if (answeredUnderOlderLoad(seq)) return;
                                setParticipants(participants.map((x) => x.id === p.id ? updated : x));
                              }}
                            >
                              <option value="Viewer">Viewer</option>
                              <option value="Editor">Editor</option>
                              <option value="Owner">Owner</option>
                            </select>
                          )}
                          {linkedInvite && (
                            <button
                              onClick={async () => {
                                if (!tripId) return;
                                const seq = loadSeq.current;
                                await invitesApi.revoke(tripId, linkedInvite.id);
                                if (answeredUnderOlderLoad(seq)) return;
                                setPendingInvites(pendingInvites.filter((x) => x.id !== linkedInvite.id));
                              }}
                              className="text-xs text-red-400 hover:text-red-600"
                            >
                              Revoke
                            </button>
                          )}
                          {!linkedInvite && (
                            <button
                              onClick={async () => {
                                if (!tripId) return;
                                const seq = loadSeq.current;
                                await participantsApi.remove(tripId, p.id);
                                if (p.userId !== null && p.userId === userId) {
                                  // The saved copy was made with this row, so it goes first.
                                  if (userId) await offline.deleteBundle(userId, tripId);
                                  void refresh();
                                  if (user?.role !== "admin") {
                                    // The user gave up their own access: nothing of the trip stays here.
                                    navigate("/");
                                    return;
                                  }
                                  // An admin keeps access to every trip: stay, and show what the API
                                  // returns now, which is what is written through.
                                  if (mounted.current) await loadRef.current(true);
                                  return;
                                }
                                if (answeredUnderOlderLoad(seq)) return;
                                setParticipants(participants.filter((x) => x.id !== p.id));
                              }}
                              className="text-xs text-red-400 hover:text-red-600"
                            >
                              Remove
                            </button>
                          )}
                        </>
                      ) : (
                        <span className="text-xs text-gray-400">{hasAccount ? p.role : ""}</span>
                      )}
                    </div>
                  </div>
                );
              })}
              {standaloneInvites.map((inv) => {
                return (
                  <div key={inv.id} className="flex items-center justify-between rounded-lg border border-dashed border-gray-200 bg-gray-50 px-3 py-2">
                    <div className="flex items-center gap-2">
                      <div className="flex h-6 w-6 items-center justify-center rounded-full bg-gray-100 text-xs font-bold text-gray-400">
                        {inv.name ? inv.name[0] : "?"}
                      </div>
                      <span className="text-sm text-gray-500">{inv.name || "Invite"}</span>
                      <span className="rounded-full bg-amber-100 px-2 py-0.5 text-xs text-amber-700">Invite pending</span>
                    </div>
                    <div className="flex items-center gap-2">
                      <button
                        type="button"
                        onClick={() => void copyInviteLink(inv)}
                        disabled={copyingInviteId === inv.id}
                        title={inviteLinkTitle(inv)}
                        className={`text-xs transition-colors disabled:opacity-50 ${copiedInviteId === inv.id ? "text-green-600" : "text-accent hover:text-accent-hover"}`}
                      >
                        {copiedInviteId === inv.id ? "Copied!" : "Copy invite link"}
                      </button>
                      {canManageParticipants && (
                        <button
                          onClick={async () => {
                            if (!tripId) return;
                            const seq = loadSeq.current;
                            await invitesApi.revoke(tripId, inv.id);
                            if (answeredUnderOlderLoad(seq)) return;
                            setPendingInvites(pendingInvites.filter((x) => x.id !== inv.id));
                          }}
                          className="text-xs text-red-400 hover:text-red-600"
                        >
                          Revoke
                        </button>
                      )}
                    </div>
                  </div>
                );
              })}
            </div>
          );
        })()}
      </div>

      {/* Itinerary Timeline */}
      <div className="mb-6 flex items-center justify-between">
        <h2 className="text-sm font-semibold uppercase tracking-wide text-gray-500">
          Itinerary
        </h2>
        {canEdit && (
          <button
            onClick={() => setAddingItem(true)}
            className="rounded-lg bg-accent px-4 py-2 text-sm font-medium text-white hover:bg-accent-hover"
          >
            + Add Item
          </button>
        )}
      </div>
      <ItineraryTimeline
        items={items}
        onEdit={canEdit ? (item) => setEditingItem(item) : undefined}
        onDelete={canEdit ? async (item) => {
          const seq = loadSeq.current;
          await itinerariesApi.delete(trip.id, item.id);
          if (answeredUnderOlderLoad(seq)) return;
          setItems(items.filter((i) => i.id !== item.id));
        } : undefined}
        onHistory={canViewHistory ? (item) => setHistoryTarget({ entityType: "itinerary", id: item.id, title: `History: ${itineraryLabel(item)}` }) : undefined}
        onAddReservation={canEdit ? (item, legIndex) => {
          setAddPrefill(reservationPrefill(item, legIndex));
          setAddingItem(true);
        } : undefined}
        showCost={user?.role === "admin" || tripRole === "Owner" || tripRole === "Editor"}
      />

      {/* Activity (Editors and Owners only; Viewers never see this section) */}
      {canViewHistory && (
        <div className="mt-8">
          <div className="mb-3 flex items-center justify-between">
            <button
              type="button"
              onClick={() => setShowActivity((v) => !v)}
              className="flex items-center gap-1 text-sm font-semibold uppercase tracking-wide text-gray-500 hover:text-gray-700"
            >
              Activity
              {showActivity ? <ChevronUp className="h-3.5 w-3.5" /> : <ChevronDown className="h-3.5 w-3.5" />}
            </button>
          </div>
          {showActivity && (
            <div>
              <div className="mb-3 grid grid-cols-1 gap-2 sm:grid-cols-4">
                <label className="flex flex-col gap-1 text-xs text-gray-500">
                  Person
                  <select
                    className="rounded-lg border border-gray-300 px-3 py-2 text-sm text-gray-700 focus:border-accent focus:outline-none"
                    value={activityActor}
                    onChange={(e) => setActivityActor(e.target.value)}
                  >
                    <option value="">Anyone</option>
                    {activityPeople.map((p) => (
                      <option key={p.id} value={p.userId}>{p.name}</option>
                    ))}
                  </select>
                </label>
                <label className="flex flex-col gap-1 text-xs text-gray-500">
                  Item type
                  <select
                    className="rounded-lg border border-gray-300 px-3 py-2 text-sm text-gray-700 focus:border-accent focus:outline-none"
                    value={activityEntityType}
                    onChange={(e) => setActivityEntityType(e.target.value as "" | AuditEntityType)}
                  >
                    <option value="">All</option>
                    {TRIP_ENTITY_TYPES.map((t) => (
                      <option key={t.value} value={t.value}>{t.label}</option>
                    ))}
                  </select>
                </label>
                <label className="flex flex-col gap-1 text-xs text-gray-500">
                  From
                  <input
                    type="date"
                    className="rounded-lg border border-gray-300 px-3 py-2 text-sm text-gray-700 focus:border-accent focus:outline-none"
                    value={activitySinceDate}
                    max={activityUntilDate || undefined}
                    onChange={(e) => setActivitySinceDate(e.target.value)}
                  />
                </label>
                <label className="flex flex-col gap-1 text-xs text-gray-500">
                  To
                  <input
                    type="date"
                    className="rounded-lg border border-gray-300 px-3 py-2 text-sm text-gray-700 focus:border-accent focus:outline-none"
                    value={activityUntilDate}
                    min={activitySinceDate || undefined}
                    onChange={(e) => setActivityUntilDate(e.target.value)}
                  />
                </label>
              </div>
              <ActivityFeed load={loadActivity} emptyText="No changes yet" />
            </div>
          )}
        </div>
      )}

      {/* Modals */}
      {mayEdit && editingTrip && (
        <EditTripModal
          trip={trip}
          disabled={readOnly}
          disabledNote={disabledNote}
          onSave={handleSaveTrip}
          onClose={() => setEditingTrip(false)}
        />
      )}
      {mayEdit && (addingItem || editingItem) && (
        <ItineraryForm
          disabled={readOnly}
          disabledNote={disabledNote}
          initial={editingItem || undefined}
          prefill={addPrefill || undefined}
          participants={participants}
          onSave={handleSaveItem}
          onClose={() => {
            setAddingItem(false);
            setAddPrefill(null);
            setEditingItem(null);
          }}
        />
      )}
      {canViewHistory && (
        <HistoryModal
          open={historyTarget !== null}
          onClose={closeHistory}
          title={historyTarget?.title ?? "History"}
          load={loadHistory}
        />
      )}
    </div>
  );
}
