import { useEffect, useState } from "react";
import { ApiError } from "../lib/api";
import { useAuth } from "../lib/auth";
import { formatDateTime } from "../lib/format";
import type { AdminDevice, Device } from "../lib/types";

interface Props {
  /** Loads the list (a QUIET read). Called once when the section mounts. */
  load: () => Promise<Array<Device | AdminDevice>>;
  /** Ends another device's session. Not called for the row marked "This device". */
  revoke: (id: string) => Promise<void>;
  /** Adds the user's name and email (Admin). */
  showUser?: boolean;
}

/** The table of signed-in devices, for the Account and Admin pages. The page supplies the heading. */
export function DevicesSection({ load, revoke, showUser = false }: Props) {
  const { logout, signingOut } = useAuth();
  const [devices, setDevices] = useState<Array<Device | AdminDevice>>([]);
  const [loading, setLoading] = useState(true);
  const [err, setErr] = useState("");
  const [failed, setFailed] = useState(false);
  const [confirmId, setConfirmId] = useState<string | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    load()
      .then((data) => { if (!cancelled) setDevices(data); })
      .catch((e) => {
        if (cancelled) return;
        setErr(e instanceof Error && e.message ? e.message : "Failed to load devices");
        setFailed(true);
      })
      .finally(() => { if (!cancelled) setLoading(false); });
    return () => { cancelled = true; };
  }, [load]);

  const handleSignOut = async (d: Device | AdminDevice) => {
    setErr("");
    if (d.current) {
      // The normal sign-out: it ends this device and wipes the saved trips.
      setConfirmId(null);
      await logout();
      return;
    }
    setBusyId(d.id);
    try {
      await revoke(d.id);
      setDevices((prev) => prev.filter((x) => x.id !== d.id));
    } catch (e) {
      // H5: a 404 means the device is already gone (ended elsewhere or purged): the row goes, as on success.
      if (e instanceof ApiError && e.status === 404) {
        setDevices((prev) => prev.filter((x) => x.id !== d.id));
        return;
      }
      setErr(e instanceof Error && e.message ? e.message : "Something went wrong");
    } finally {
      setBusyId(null);
      setConfirmId(null);
    }
  };

  const cols = showUser ? 5 : 4;
  const th = "px-4 py-3 font-medium text-gray-500";

  return (
    <>
      {loading ? (
        <p className="py-4 text-center text-sm text-gray-400">Loading...</p>
      ) : failed && !devices.length ? null : (
        <div className="overflow-x-auto rounded-lg border border-gray-200 bg-white">
          <table className="w-full text-left text-sm">
            <thead className="border-b border-gray-200 bg-gray-50">
              <tr>
                {showUser && <th className={th}>User</th>}
                <th className={th}>Device</th>
                <th className={`${th} hidden sm:table-cell`}>Signed in</th>
                <th className={th}>Last active</th>
                <th className={th}></th>
              </tr>
            </thead>
            <tbody className="divide-y divide-gray-100">
              {devices.map((d) => (
                <tr key={d.id}>
                  {showUser && "userEmail" in d && (
                    <td className="max-w-[200px] truncate px-4 py-3 text-gray-600" title={d.userEmail}>
                      {d.userName} ({d.userEmail})
                    </td>
                  )}
                  <td className="px-4 py-3 text-gray-900">
                    {d.label}
                    {d.current && (
                      <span className="ml-2 rounded-full bg-accent/10 px-2 py-0.5 text-xs font-medium text-accent">
                        This device
                      </span>
                    )}
                  </td>
                  <td className="hidden px-4 py-3 text-gray-600 sm:table-cell">{formatDateTime(d.createdAt)}</td>
                  <td className="px-4 py-3 text-gray-600">{formatDateTime(d.lastSeenAt)}</td>
                  <td className="whitespace-nowrap px-4 py-3 text-right">
                    {confirmId === d.id ? (
                      <span className="inline-flex items-center gap-2">
                        <span className="text-xs text-gray-500">Sign out this device?</span>
                        <button
                          onClick={() => handleSignOut(d)}
                          disabled={busyId === d.id || (d.current && signingOut)}
                          className="text-xs font-medium text-red-600 hover:text-red-700 disabled:opacity-50"
                        >
                          {busyId === d.id || (d.current && signingOut) ? "Signing out..." : "Sign out"}
                        </button>
                        <button
                          onClick={() => setConfirmId(null)}
                          disabled={busyId === d.id || (d.current && signingOut)}
                          className="text-xs font-medium text-gray-500 hover:text-gray-700 disabled:opacity-50"
                        >
                          Cancel
                        </button>
                      </span>
                    ) : (
                      <button
                        onClick={() => setConfirmId(d.id)}
                        className="text-xs font-medium text-red-600 hover:text-red-700"
                      >
                        Sign out
                      </button>
                    )}
                  </td>
                </tr>
              ))}
              {!devices.length && (
                <tr>
                  <td colSpan={cols} className="px-4 py-6 text-center text-gray-400">
                    No devices are signed in.
                  </td>
                </tr>
              )}
            </tbody>
          </table>
        </div>
      )}
      {err && <p className="mt-3 text-sm text-red-600">{err}</p>}
    </>
  );
}
