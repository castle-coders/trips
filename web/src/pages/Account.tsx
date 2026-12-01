import { useState, useEffect, useRef, useCallback } from "react";
import { useAuth } from "../lib/auth";
import {
  account,
  DEV_EMAIL_KEY,
  LINK_TOKEN_KEY,
  LINK_TOKEN_EXPIRES_KEY,
  formatOAuthDate,
  oauthAppName,
  oauthErrorMessage,
  oauthScopeLabel,
  isConnectionChange,
  type MeResponse,
} from "../lib/api";
import { autoLoadDecision, type LiveLoadOutcome } from "../lib/offline/pageRules";
import type { OAuthGrant } from "../lib/types";
import { Link } from "react-router-dom";
import { useConnection, getConnectionState } from "../lib/offline/connection";
import { OfflineSection } from "../components/OfflineSection";
import { DevicesSection } from "../components/DevicesSection";
import { FormError } from "../components/FormError";
import { errorText } from "../lib/stepUp";

export function Account() {
  const { refreshUser, logout, signingOut, endForLink, pendingLink, confirmLink, cancelLink, linkResult, clearLinkResult } = useAuth();
  const [me, setMe] = useState<MeResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  // The reduced view has been on screen with no `me`: on return to live it stays until the live
  // answer arrives, instead of `Loading...` or the error of the reload gap.
  const [reduced, setReduced] = useState(false);

  const [name, setName] = useState("");
  const [profileMsg, setProfileMsg] = useState("");
  const [profileErr, setProfileErr] = useState("");
  const [profileSaving, setProfileSaving] = useState(false);

  const [emailMsg, setEmailMsg] = useState("");
  const [emailErr, setEmailErr] = useState("");
  const [linkStarting, setLinkStarting] = useState(false);
  const [confirming, setConfirming] = useState(false);
  // The gate released without a navigation (timer or pageshow): the button is usable again.
  const wasSigningOut = useRef(false);
  useEffect(() => {
    if (wasSigningOut.current && !signingOut) setLinkStarting(false);
    wasSigningOut.current = signingOut;
  }, [signingOut]);

  // Connected apps (OAuth grants)
  const [grants, setGrants] = useState<OAuthGrant[]>([]);
  const [grantsLoading, setGrantsLoading] = useState(true);
  const [grantsErr, setGrantsErr] = useState("");
  const [grantsFailed, setGrantsFailed] = useState(false);
  const [grantsMsg, setGrantsMsg] = useState("");
  const [confirmRevokeId, setConfirmRevokeId] = useState<string | null>(null);
  const [revokingId, setRevokingId] = useState<string | null>(null);

  // Nothing on this page is fetched unless the app is live (TDD 11.5). Automatic loads are spaced by
  // `autoLoadDecision` (TDD 11.7); Retry is explicit. All state stays in this component while the
  // state is not live (the reduced view replaces the sections, it does not unmount the page), so
  // typed input and the revoke confirmation survive a blip. A response that arrives after a newer
  // request, or after the page left live, is not applied.
  const live = useConnection() === "live";
  const meSeq = useRef(0);
  const grantsSeq = useRef(0);
  const loadId = useRef(0);
  const lastStartAt = useRef<number | null>(null);
  const lastOutcome = useRef<LiveLoadOutcome | null>(null);
  const meOnScreen = useRef(false);
  const lastName = useRef("");
  const waitTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

  const startLoad = useCallback((explicit: boolean) => {
    const d = autoLoadDecision({
      now: Date.now(),
      lastStartAt: lastStartAt.current,
      last: lastOutcome.current,
      liveOnScreen: meOnScreen.current,
      explicit,
    });
    if (d.kind === "skip") return;
    if (waitTimer.current) clearTimeout(waitTimer.current);
    waitTimer.current = null;
    if (d.kind === "wait") {
      setLoading(false);
      setError((e) => e || "Failed to load account");
      waitTimer.current = setTimeout(() => {
        waitTimer.current = null;
        startLoad(false);
      }, d.ms);
      return;
    }

    const id = ++loadId.current;
    const seq = ++meSeq.current;
    lastStartAt.current = Date.now();
    lastOutcome.current = "running";
    setError("");
    if (!meOnScreen.current) setLoading(true);
    account.getMe()
      .then((data) => {
        if (id === loadId.current) lastOutcome.current = "ok";
        if (seq !== meSeq.current) return;
        meOnScreen.current = true;
        setMe(data);
        // Take the server's name only when the field still holds the last loaded one.
        const prevLast = lastName.current;
        lastName.current = data.name;
        setName((cur) => (cur === prevLast ? data.name : cur));
      })
      .catch((err) => {
        if (id === loadId.current) lastOutcome.current = isConnectionChange(err) ? "connection" : "failed";
        if (seq === meSeq.current) {
          setError(err?.message || "Failed to load account");
          // A real failure ends the wait: the error and Retry show. A change of connection does not.
          if (!isConnectionChange(err) || getConnectionState() === "live") setReduced(false);
        }
      })
      .finally(() => { if (seq === meSeq.current) setLoading(false); });

    const gseq = ++grantsSeq.current;
    setGrantsErr("");
    setGrantsFailed(false);
    account.listGrants()
      .then((data) => { if (gseq === grantsSeq.current) setGrants(data); })
      .catch((err) => {
        if (gseq !== grantsSeq.current) return;
        setGrantsErr(oauthErrorMessage(err));
        setGrantsFailed(true);
      })
      .finally(() => { if (gseq === grantsSeq.current) setGrantsLoading(false); });
  }, []);

  const retire = useCallback(() => {
    // The load's answer is not applied, and it never stays `running`. A late failure on the
    // connection still records itself while no newer load has started.
    meSeq.current += 1;
    grantsSeq.current += 1;
    if (lastOutcome.current === "running") lastOutcome.current = "ok";
    if (waitTimer.current) clearTimeout(waitTimer.current);
    waitTimer.current = null;
  }, []);

  useEffect(() => {
    if (!live) return;
    startLoad(false);
    return retire;
  }, [live, startLoad, retire]);

  // Show merge result. After a merge the user id changes and this page remounts under the new key,
  // so the new instance sees `linkResult` still set, shows the message once and clears it.
  useEffect(() => {
    if (linkResult === "merged") {
      setEmailMsg("Accounts linked successfully! Your emails have been merged.");
      clearLinkResult();
    } else if (linkResult === "same") {
      clearLinkResult();
    }
  }, [linkResult, clearLinkResult]);

  const handleProfileSave = async (e: React.FormEvent) => {
    e.preventDefault();
    setProfileMsg("");
    setProfileErr("");
    setProfileSaving(true);
    try {
      const updated = await account.updateProfile({ name });
      setMe(updated);
      lastName.current = updated.name;
      await refreshUser();
      setProfileMsg("Profile updated");
    } catch (err) {
      setProfileErr((err as Error).message);
    } finally {
      setProfileSaving(false);
    }
  };

  const handleLinkEmail = async () => {
    setEmailMsg("");
    setEmailErr("");
    setLinkStarting(true);
    try {
      const { token, expiresAt } = await account.generateLinkToken();
      localStorage.setItem(LINK_TOKEN_KEY, token);
      localStorage.setItem(LINK_TOKEN_EXPIRES_KEY, expiresAt);

      // The link flow ends this session. Saved trips leave the device first (TDD 10.3).
      await endForLink();

      if (import.meta.env.DEV) {
        localStorage.removeItem(DEV_EMAIL_KEY);
        window.location.href = "/account";
      } else {
        // Clear the CF Access session, then redirect to the server-rendered
        // link page. That path is under the invite/link CF Access app
        // ("Allow Everyone"), so the new (unknown) email won't be blocked
        // by External Evaluation.
        localStorage.removeItem(LINK_TOKEN_KEY);
        localStorage.removeItem(LINK_TOKEN_EXPIRES_KEY);
        // A top-level navigation, not a fetch: only a top-level request carries the team-domain
        // cookie, so only it ends the Access session the link login would otherwise reuse. Access
        // returns to the app's own origin (same Access account), which sends the browser on to the
        // link page, as `logout` in auth.tsx does for `/`.
        const returnTo = `${window.location.origin}/api/auth/link/${encodeURIComponent(token)}`;
        window.location.assign(`/cdn-cgi/access/logout?returnTo=${encodeURIComponent(returnTo)}`);
      }
    } catch (err) {
      setEmailErr(errorText(err));
      setLinkStarting(false);
    }
  };

  const handleConfirmLink = async () => {
    setConfirming(true);
    setEmailErr("");
    try {
      await confirmLink();
    } catch (err) {
      setEmailErr(errorText(err));
    } finally {
      setConfirming(false);
    }
  };

  const handleSetPrimary = async (emailId: string) => {
    setEmailMsg("");
    setEmailErr("");
    try {
      const updated = await account.setPrimaryEmail(emailId);
      setMe((prev) => prev ? { ...prev, emails: updated, email: updated.find((e) => e.isPrimary)?.email ?? prev.email } : prev);
      await refreshUser();
      setEmailMsg("Primary email updated");
    } catch (err) {
      setEmailErr(errorText(err));
    }
  };

  const handleRemoveEmail = async (emailId: string) => {
    setEmailMsg("");
    setEmailErr("");
    try {
      const updated = await account.removeEmail(emailId);
      setMe((prev) => prev ? { ...prev, emails: updated } : prev);
      setEmailMsg("Email removed");
    } catch (err) {
      setEmailErr(errorText(err));
    }
  };

  const handleRevokeGrant = async (grant: OAuthGrant) => {
    setGrantsMsg("");
    setGrantsErr("");
    setRevokingId(grant.id);
    try {
      await account.revokeGrant(grant.id);
      setGrants((prev) => prev.filter((g) => g.id !== grant.id));
      setGrantsMsg(`Disconnected ${oauthAppName(grant)}`);
    } catch (err) {
      setGrantsErr(oauthErrorMessage(err));
    } finally {
      setRevokingId(null);
      setConfirmRevokeId(null);
    }
  };

  const signOutSection = (
    <section className="rounded-lg border border-gray-200 bg-white p-5">
      <h2 className="mb-4 text-lg font-semibold text-gray-900">Sign Out</h2>
      <p className="mb-4 text-sm text-gray-500">
        Sign out via Cloudflare Access. You may need to sign in again on your next visit.
      </p>
      <button
        onClick={logout}
        disabled={signingOut}
        className="rounded-lg border border-gray-300 px-4 py-2.5 text-sm font-medium text-gray-700 hover:bg-gray-50 disabled:opacity-50"
      >
        {signingOut ? "Signing out..." : "Sign out"}
      </button>
    </section>
  );

  const header = (
    <div className="mb-8 flex items-center justify-between">
      <h1 className="text-2xl font-bold text-gray-900">Account</h1>
      <Link to="/" className="text-sm font-medium text-accent hover:text-accent-hover">
        Back to trips
      </Link>
    </div>
  );

  if (!live && !me && !reduced) setReduced(true);

  if (!live || (reduced && !me)) {
    return (
      <div className="mx-auto max-w-lg px-4 py-6 sm:px-6 sm:py-10">
        {header}
        <OfflineSection />
        <p className="mb-8 text-sm text-gray-500">The rest of this page needs a connection.</p>
        {signOutSection}
      </div>
    );
  }

  if (loading) {
    return <p className="py-20 text-center text-gray-400">Loading...</p>;
  }
  if (!me) {
    if (error) {
      return (
        <div className="py-20 text-center">
          <p className="text-red-500">{error}</p>
          <button
            onClick={() => startLoad(true)}
            className="mt-4 rounded-lg border border-gray-300 px-4 py-2.5 text-sm font-medium text-gray-700 hover:bg-gray-50"
          >
            Retry
          </button>
        </div>
      );
    }
    return <p className="py-20 text-center text-gray-400">Loading...</p>;
  }

  const inputClass =
    "w-full rounded-lg border border-gray-300 px-3 py-2.5 text-sm focus:border-accent focus:outline-none";

  return (
    <div className="mx-auto max-w-lg px-4 py-6 sm:px-6 sm:py-10">
      {header}

      {/* Pending link confirmation banner */}
      {pendingLink && (
        <section className="mb-8 rounded-lg border border-amber-300 bg-amber-50 p-5">
          <h2 className="mb-2 text-lg font-semibold text-gray-900">Confirm Account Link</h2>
          <p className="mb-4 text-sm text-gray-700">
            You are about to merge this account into{" "}
            <span className="font-medium">{pendingLink.preview.destinationAccount.name}</span>{" "}
            (<span className="font-medium">{pendingLink.preview.destinationAccount.email}</span>).
            All your trips and data will be transferred to that account, and this account will be deleted.
          </p>
          <FormError message={emailErr} className="mb-3 text-sm text-red-600" />
          <div className="flex gap-3">
            <button
              onClick={handleConfirmLink}
              disabled={confirming}
              className="rounded-lg bg-accent px-4 py-2.5 text-sm font-medium text-white hover:bg-accent-hover disabled:opacity-50"
            >
              {confirming ? "Linking..." : "Confirm and link accounts"}
            </button>
            <button
              onClick={cancelLink}
              className="rounded-lg border border-gray-300 px-4 py-2.5 text-sm font-medium text-gray-700 hover:bg-gray-50"
            >
              Cancel
            </button>
          </div>
        </section>
      )}

      <section className="mb-8 rounded-lg border border-gray-200 bg-white p-5">
        <h2 className="mb-4 text-lg font-semibold text-gray-900">Profile</h2>
        <p className="mb-4 text-sm text-gray-500">
          Signed in as <span className="font-medium text-gray-700">{me.email}</span>
        </p>
        <form onSubmit={handleProfileSave} className="space-y-4">
          <div>
            <label className="mb-1 block text-sm font-medium text-gray-700">Name</label>
            <input
              className={inputClass}
              value={name}
              onChange={(e) => setName(e.target.value)}
              required
            />
          </div>
          {profileErr && <p className="text-sm text-red-600">{profileErr}</p>}
          {profileMsg && <p className="text-sm text-green-600">{profileMsg}</p>}
          <button
            type="submit"
            disabled={profileSaving || name === me.name}
            className="rounded-lg bg-accent px-4 py-2.5 text-sm font-medium text-white hover:bg-accent-hover disabled:opacity-50"
          >
            {profileSaving ? "Saving..." : "Save changes"}
          </button>
        </form>
      </section>

      <section className="mb-8 rounded-lg border border-gray-200 bg-white p-5">
        <h2 className="mb-4 text-lg font-semibold text-gray-900">Linked Emails</h2>
        <p className="mb-4 text-sm text-gray-500">
          Manage the email addresses associated with your account. You can sign in with any linked email.
        </p>

        <ul className="mb-4 divide-y divide-gray-100">
          {me.emails.map((em) => (
            <li key={em.id} className="flex items-center justify-between py-3">
              <div className="flex items-center gap-2">
                <span className="text-sm text-gray-900">{em.email}</span>
                {em.isPrimary && (
                  <span className="rounded-full bg-accent/10 px-2 py-0.5 text-xs font-medium text-accent">
                    Primary
                  </span>
                )}
              </div>
              {!em.isPrimary && (
                <div className="flex gap-2">
                  <button
                    onClick={() => handleSetPrimary(em.id)}
                    className="text-xs font-medium text-accent hover:text-accent-hover"
                  >
                    Set primary
                  </button>
                  <button
                    onClick={() => handleRemoveEmail(em.id)}
                    className="text-xs font-medium text-red-600 hover:text-red-700"
                  >
                    Remove
                  </button>
                </div>
              )}
            </li>
          ))}
        </ul>

        <FormError message={emailErr} className="mb-3 text-sm text-red-600" />
        {emailMsg && <p className="mb-3 text-sm text-green-600">{emailMsg}</p>}

        <button
          onClick={handleLinkEmail}
          disabled={linkStarting}
          className="rounded-lg border border-gray-300 px-4 py-2.5 text-sm font-medium text-gray-700 hover:bg-gray-50 disabled:opacity-50"
        >
          {linkStarting ? "Starting..." : "Link another email"}
        </button>
        <p className="mt-2 text-xs text-gray-400">
          You'll be signed out and asked to sign in with the email you want to link.
        </p>
      </section>

      <section className="mb-8 rounded-lg border border-gray-200 bg-white p-5">
        <h2 className="mb-4 text-lg font-semibold text-gray-900">Connected apps</h2>
        <p className="mb-4 text-sm text-gray-500">
          Apps you have allowed to access your trips. Revoking an app signs it out immediately.
        </p>

        {grantsLoading ? (
          <p className="py-4 text-center text-sm text-gray-400">Loading...</p>
        ) : grantsFailed && !grants.length ? null : (
          <div className="overflow-x-auto rounded-lg border border-gray-200">
            <table className="w-full text-left text-sm">
              <thead className="border-b border-gray-200 bg-gray-50">
                <tr>
                  <th className="px-4 py-3 font-medium text-gray-500">App</th>
                  <th className="px-4 py-3 font-medium text-gray-500">Permissions</th>
                  <th className="px-4 py-3 font-medium text-gray-500">Connected</th>
                  <th className="px-4 py-3 font-medium text-gray-500"></th>
                </tr>
              </thead>
              <tbody className="divide-y divide-gray-100">
                {grants.map((g) => (
                  <tr key={g.id}>
                    <td className="max-w-[160px] truncate px-4 py-3 text-gray-900" title={g.clientId}>
                      {oauthAppName(g)}
                    </td>
                    <td className="px-4 py-3 text-gray-600">
                      {g.scopes.map(oauthScopeLabel).join(", ") || "None"}
                    </td>
                    <td className="whitespace-nowrap px-4 py-3 text-gray-600">
                      {formatOAuthDate(g.createdAt)}
                    </td>
                    <td className="whitespace-nowrap px-4 py-3 text-right">
                      {confirmRevokeId === g.id ? (
                        <span className="inline-flex items-center gap-2">
                          <span className="text-xs text-gray-500">Revoke access?</span>
                          <button
                            onClick={() => handleRevokeGrant(g)}
                            disabled={revokingId === g.id}
                            className="text-xs font-medium text-red-600 hover:text-red-700 disabled:opacity-50"
                          >
                            {revokingId === g.id ? "Revoking..." : "Revoke"}
                          </button>
                          <button
                            onClick={() => setConfirmRevokeId(null)}
                            disabled={revokingId === g.id}
                            className="text-xs font-medium text-gray-500 hover:text-gray-700 disabled:opacity-50"
                          >
                            Cancel
                          </button>
                        </span>
                      ) : (
                        <button
                          onClick={() => setConfirmRevokeId(g.id)}
                          className="text-xs font-medium text-red-600 hover:text-red-700"
                        >
                          Revoke
                        </button>
                      )}
                    </td>
                  </tr>
                ))}
                {!grants.length && (
                  <tr>
                    <td colSpan={4} className="px-4 py-6 text-center text-gray-400">
                      No apps are connected. Connect Trips from Claude or Gemini to see them here.
                    </td>
                  </tr>
                )}
              </tbody>
            </table>
          </div>
        )}

        {grantsErr && <p className="mt-3 text-sm text-red-600">{grantsErr}</p>}
        {grantsMsg && <p className="mt-3 text-sm text-green-600">{grantsMsg}</p>}
      </section>

      <section className="mb-8 rounded-lg border border-gray-200 bg-white p-5">
        <h2 className="mb-4 text-lg font-semibold text-gray-900">Signed-in devices</h2>
        <p className="mb-4 text-sm text-gray-500">
          Installed copies of Trips that are signed in to your account. Signing a device out ends it immediately.
        </p>
        <DevicesSection load={account.listDevices} revoke={account.revokeDevice} />
      </section>

      <OfflineSection />

      {signOutSection}
    </div>
  );
}
