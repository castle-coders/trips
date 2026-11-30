import { useCallback, useEffect, useRef, useState } from "react";
import { Link } from "react-router-dom";
import { trips as tripsApi, isConnectionChange } from "../lib/api";
import { offline } from "../lib/offline";
import { useConnection, getConnectionState } from "../lib/offline/connection";
import { useOffline } from "../lib/offline/offlineContext";
import type { Trip } from "../lib/types";
import { TripCard } from "../components/TripCard";
import { InstallCard } from "../components/InstallCard";
import { useAuth } from "../lib/auth";
import { autoLoadDecision, type LiveLoadOutcome } from "../lib/offline/pageRules";

type Tab = "upcoming" | "past";
type Source = "live" | "saved" | "none";

function sortTrips(list: Trip[]): Trip[] {
  return [...list].sort((a, b) => {
    if (!a.startDate && !b.startDate) return 0;
    if (!a.startDate) return 1;
    if (!b.startDate) return -1;
    return a.startDate < b.startDate ? -1 : a.startDate > b.startDate ? 1 : 0;
  });
}

function isPastTrip(trip: Trip): boolean {
  if (!trip.endDate) return false;
  const today = new Date().toISOString().slice(0, 10);
  return trip.endDate < today;
}

export function Dashboard() {
  const [trips, setTrips] = useState<Trip[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [showCreate, setShowCreate] = useState(false);
  const [newName, setNewName] = useState("");
  const [tab, setTab] = useState<Tab>("upcoming");
  const [source, setSource] = useState<Source>("none");
  const [retryCount, setRetryCount] = useState(0);
  const [tick, setTick] = useState(0);
  const { user, logout, signingOut } = useAuth();
  const { installed, savedTripIds } = useOffline();
  const conn = useConnection();
  const canEdit = user?.role === "admin" || user?.role === "editor";
  const userId = user?.id;

  /** A tab outside `live` has no store: it keeps the trips on screen and reads nothing. */
  const noSavedCopy = conn !== "live" && !installed;

  const upcomingTrips = trips.filter((t) => !isPastTrip(t));
  const pastTrips = trips.filter(isPastTrip);
  // Any list on screen counts, live or saved: a failure shows as a line above it, not instead of it.
  const listOnScreen = trips.length > 0 && source !== "none";
  const visibleTrips = tab === "upcoming" ? upcomingTrips : pastTrips;

  // Automatic live loads are spaced (TDD 11.7). When the last live load started, how it ended, and
  // whether a live list for this user is on screen, live in refs so a re-run of the effect sees them.
  const lastStartAtRef = useRef<number | null>(null);
  const lastOutcomeRef = useRef<LiveLoadOutcome | null>(null);
  const liveUserRef = useRef<string | null>(null);
  // The user whose saved list is on screen. A return to live reloads in the background over it.
  const savedUserRef = useRef<string | null>(null);
  const explicitRef = useRef(false);
  // The running live load belongs to the page instance, not to one run of the effect: a rerun
  // (StrictMode, a blip, `tick`) keeps waiting for it. Only unmount, or a newer load, retires it.
  const mountedRef = useRef(false);
  const loadRef = useRef<{ seq: number; userId: string | null } | null>(null);
  const seqRef = useRef(0);
  // Bumped when a write patches the list: a live load that started before it must not apply.
  const writeRef = useRef(0);
  const userIdRef = useRef<string | null>(null);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  // Reloads on a change of connection state (or user, or Retry), never on an outcome. A wait timer
  // bumps `tick`, which runs the effect again.
  useEffect(() => {
    // Set by the cleanup: guards the saved-list read and the effect's own state changes. The live
    // load has its own token (`loadRef`) and survives a rerun.
    let cancelled = false;
    const current = () => !cancelled;
    let timer: ReturnType<typeof setTimeout> | null = null;

    // State changes made by the effect itself run after it, and only if it is still current.
    const settle = (fn: () => void) => {
      void Promise.resolve().then(() => {
        if (current()) fn();
      });
    };

    userIdRef.current = userId ?? null;
    const liveOnScreen = !!userId && liveUserRef.current === userId;
    const savedOnScreen = !!userId && savedUserRef.current === userId;

    if (conn === "live") {
      const explicit = explicitRef.current;
      const decision = autoLoadDecision({
        now: Date.now(),
        lastStartAt: lastStartAtRef.current,
        last: lastOutcomeRef.current,
        liveOnScreen,
        explicit,
      });
      if (decision.kind === "load") {
        explicitRef.current = false;
        const seq = ++seqRef.current;
        const load = { seq, userId: userId ?? null };
        loadRef.current = load;
        lastStartAtRef.current = Date.now();
        lastOutcomeRef.current = "running";
        // The load is still the current one, the page is mounted and the user is the same.
        const writesAtStart = writeRef.current;
        // A reload with a live or saved list of this user on screen runs in the background: no
        // `Loading...`, the list stays (TDD 11.7).
        const background = liveOnScreen || savedOnScreen;
        const valid = () =>
          mountedRef.current && loadRef.current === load && userIdRef.current === load.userId;
        void Promise.resolve().then(() => {
          if (!valid()) return;
          if (background) return;
          setError("");
          setLoading(true);
        });
        tripsApi
          .list()
          .then((data) => {
            if (!valid()) return;
            loadRef.current = null;
            if (writeRef.current !== writesAtStart) {
              // A write patched the list while this answer was in flight: ask again.
              lastOutcomeRef.current = "ok";
              explicitRef.current = true;
              setRetryCount((n) => n + 1);
              return;
            }
            lastOutcomeRef.current = "ok";
            liveUserRef.current = load.userId;
            savedUserRef.current = null;
            setTrips(sortTrips(data));
            setSource("live");
            setError("");
            setLoading(false);
          })
          .catch((err) => {
            if (!valid()) return;
            loadRef.current = null;
            lastOutcomeRef.current = isConnectionChange(err) ? "connection" : "failed";
            setLoading(false);
            // The connection store has moved already: the banner says so, no error text.
            if (isConnectionChange(err) && getConnectionState() !== "live") return;
            setError(err?.message || "Failed to load trips");
          });
      } else if (decision.kind === "wait") {
        // Show the error with Retry now, and try again once when the gap is over.
        // With a list on screen the timer reloads by itself and nothing failed in this live period.
        const listShown = liveOnScreen || savedOnScreen;
        settle(() => {
          if (!listShown) setError((e) => e || "Failed to load trips");
          setLoading(false);
        });
        timer = setTimeout(() => setTick((n) => n + 1), decision.ms);
      } else if (lastOutcomeRef.current !== "running") {
        // Live data from a load inside the gap is on screen.
        settle(() => setLoading(false));
      }
    } else if (liveOnScreen) {
      // A live list is on screen: keep it, read-only, instead of swapping to the saved list. The
      // installed app first asks whether the store still belongs to this user.
      if (!installed) {
        settle(() => setLoading(false));
      } else {
        void (async () => {
          const st = await offline.status(userId!);
          if (!current() || getConnectionState() === "live") return;
          if (st !== null) {
            setLoading(false);
            return;
          }
          const bundles = await offline.listBundles(userId!);
          if (!current() || getConnectionState() === "live") return;
          liveUserRef.current = null;
          savedUserRef.current = userId!;
          setTrips(sortTrips(bundles.map((b) => b.trip)));
          setSource("saved");
          setError("");
          setLoading(false);
        })();
      }
    } else if (installed && userId) {
      offline.listBundles(userId).then((bundles) => {
        if (!current()) return;
        savedUserRef.current = userId;
        setTrips(sortTrips(bundles.map((b) => b.trip)));
        setSource("saved");
        setError("");
        setLoading(false);
      });
    }
    // Not live in a tab with nothing on screen: nothing to read. The render says a connection is
    // needed (`noSavedCopy` below).

    return () => {
      cancelled = true;
      if (timer) clearTimeout(timer);
    };
  }, [conn, installed, userId, retryCount, tick]);

  const retry = useCallback(() => {
    explicitRef.current = true;
    const onScreen = liveUserRef.current ?? savedUserRef.current;
    // Visible feedback: the error line goes now and comes back if the load fails again.
    setError("");
    if (onScreen === null || onScreen !== userIdRef.current) setLoading(true);
    setRetryCount((n) => n + 1);
  }, []);

  const handleCreate = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!newName.trim()) return;
    const trip = await tripsApi.create({ name: newName.trim() });
    writeRef.current++;
    setTrips((prev) => sortTrips([...prev, trip]));
    setNewName("");
    setShowCreate(false);
  };

  return (
    <div className="mx-auto max-w-5xl px-4 py-6 sm:px-6 sm:py-10">
      <div className="mb-8 flex flex-col gap-4 sm:flex-row sm:items-center sm:justify-between">
        <div className="flex items-center gap-3">
          <img src="/favicon.png" alt="Clawdbot Logo" className="h-12 w-12 shrink-0" />
          <div>
            <h1 className="text-2xl font-bold text-gray-900">My Trips</h1>
            <p className="text-sm text-gray-500">
              {visibleTrips.length} trip{visibleTrips.length !== 1 ? "s" : ""}
            </p>
          </div>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <Link
            to="/account"
            className="rounded-lg border border-gray-300 px-3 py-2 text-sm font-medium text-gray-700 hover:bg-gray-50"
          >
            Account
          </Link>
          {user?.role === "admin" && (
            <Link
              to="/admin"
              className="rounded-lg border border-gray-300 px-3 py-2 text-sm font-medium text-gray-700 hover:bg-gray-50"
            >
              Admin
            </Link>
          )}
          {canEdit && conn === "live" && source !== "saved" && (
            <button
              onClick={() => setShowCreate(true)}
              className="rounded-lg bg-accent px-3 py-2 text-sm font-medium text-white hover:bg-accent-hover"
            >
              + New Trip
            </button>
          )}
          <button
            onClick={logout}
            disabled={signingOut}
            className="rounded-lg border border-gray-300 px-3 py-2 text-sm font-medium text-gray-700 hover:bg-gray-50 disabled:cursor-not-allowed disabled:opacity-60"
          >
            {signingOut ? "Signing out..." : "Sign out"}
          </button>
        </div>
      </div>

      {showCreate && canEdit && conn === "live" && source !== "saved" && (
        <form
          onSubmit={handleCreate}
          className="mb-6 flex flex-col gap-3 rounded-lg border border-gray-200 bg-white p-4 sm:flex-row"
        >
          <input
            className="flex-1 rounded-lg border border-gray-300 px-3 py-2 text-sm focus:border-accent focus:outline-none"
            placeholder="Trip name..."
            value={newName}
            onChange={(e) => setNewName(e.target.value)}
            autoFocus
          />
          <button
            type="submit"
            className="rounded-lg bg-accent px-4 py-2 text-sm font-medium text-white hover:bg-accent-hover"
          >
            Create
          </button>
          <button
            type="button"
            onClick={() => setShowCreate(false)}
            className="rounded-lg border border-gray-300 px-4 py-2 text-sm font-medium text-gray-700 hover:bg-gray-50"
          >
            Cancel
          </button>
        </form>
      )}

      <InstallCard />

      {(!loading || noSavedCopy) && trips.length > 0 && (
        <div className="mb-6 flex gap-1 border-b border-gray-200">
          <button
            onClick={() => setTab("upcoming")}
            className={`px-4 py-2 text-sm font-medium ${
              tab === "upcoming"
                ? "border-b-2 border-accent text-accent"
                : "text-gray-500 hover:text-gray-700"
            }`}
          >
            Upcoming{upcomingTrips.length > 0 ? ` (${upcomingTrips.length})` : ""}
          </button>
          <button
            onClick={() => setTab("past")}
            className={`px-4 py-2 text-sm font-medium ${
              tab === "past"
                ? "border-b-2 border-accent text-accent"
                : "text-gray-500 hover:text-gray-700"
            }`}
          >
            Past{pastTrips.length > 0 ? ` (${pastTrips.length})` : ""}
          </button>
        </div>
      )}

      {!loading && error && conn === "live" && listOnScreen && (
        <div className="mb-4 flex items-center justify-between gap-3 rounded-lg border border-red-200 bg-red-50 px-4 py-2">
          <p className="text-sm text-red-600">{error}</p>
          <button
            onClick={retry}
            className="rounded-lg border border-gray-300 px-3 py-1 text-sm font-medium text-gray-700 hover:bg-gray-50"
          >
            Retry
          </button>
        </div>
      )}

      {loading && !noSavedCopy ? (
        <p className="py-20 text-center text-gray-400">Loading...</p>
      ) : error && conn === "live" && !listOnScreen ? (
        <div className="py-20 text-center">
          <p className="text-red-500">{error}</p>
          <button
            onClick={retry}
            className="mt-4 rounded-lg border border-gray-300 px-4 py-2 text-sm font-medium text-gray-700 hover:bg-gray-50"
          >
            Retry
          </button>
        </div>
      ) : (source === "none" || noSavedCopy) && trips.length === 0 ? (
        <div className="py-20 text-center text-gray-400">
          <p>A connection is needed to load your trips.</p>
          <p className="mt-2 text-sm">
            The installed app keeps your current and upcoming trips on this device.
          </p>
        </div>
      ) : trips.length === 0 && source === "saved" ? (
        <p className="py-20 text-center text-gray-400">No trips are saved on this device.</p>
      ) : trips.length === 0 ? (
        <p className="py-20 text-center text-gray-400">
          No trips yet. Create one to get started.
        </p>
      ) : visibleTrips.length === 0 ? (
        <p className="py-20 text-center text-gray-400">
          No {tab} trips.
        </p>
      ) : (
        <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
          {visibleTrips.map((trip) => (
            <TripCard
              key={trip.id}
              trip={trip}
              saved={source === "live" && savedTripIds.has(trip.id)}
            />
          ))}
        </div>
      )}

      {!loading && !(error && conn === "live" && !listOnScreen) && tab === "past" && installed && conn !== "live" && (
        <p className="mt-4 text-center text-sm text-gray-400">
          Older trips need a connection.
        </p>
      )}
    </div>
  );
}
