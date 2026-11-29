import { Fragment, useEffect, useState } from "react";
import { BrowserRouter, Routes, Route, Navigate } from "react-router-dom";
import { AuthProvider, useAuth } from "./lib/auth";
import { Dashboard } from "./pages/Dashboard";
import { TripDetail } from "./pages/TripDetail";
import { Admin } from "./pages/Admin";
import { Account } from "./pages/Account";
import { AcceptInvite } from "./pages/AcceptInvite";
import { DevLogin } from "./pages/DevLogin";
import { Footer } from "./components/Footer";
import {
  FailureScreen,
  NeedsConnection,
  NoAccessScreen,
  OfflineScreen,
  SignedOutScreen,
  SignInScreen,
} from "./components/ConnectionScreens";
import { OfflineBanner } from "./components/OfflineBanner";
import { useConnection } from "./lib/offline/connection";
import { noUserScreen } from "./lib/offline/pageRules";
import { OfflineProvider } from "./lib/offline/OfflineProvider";

function NoUser() {
  const { status } = useAuth();
  const conn = useConnection();
  const screen = noUserScreen(status, conn);
  // "ready" with no user while live also occurs for a moment on the success path: wait a second
  // before the failure screen. A change of state or status starts over (the key remounts the timer).
  const slow = screen === "failure" && status === "ready" && conn === "live";
  if (slow) return <DelayedFailure key={`${status}:${conn}`} />;
  switch (screen) {
    case "offline":
      return <OfflineScreen />;
    case "signin":
      return <SignInScreen />;
    case "signed_out":
      return <SignedOutScreen />;
    case "no_access":
      return <NoAccessScreen />;
    case "failure":
      return <FailureScreen />;
    default:
      return <p className="py-20 text-center text-gray-400">Authenticating...</p>;
  }
}

function DelayedFailure() {
  const [waited, setWaited] = useState(false);
  useEffect(() => {
    const t = setTimeout(() => setWaited(true), 1000);
    return () => clearTimeout(t);
  }, []);
  if (!waited) return <p className="py-20 text-center text-gray-400">Loading...</p>;
  return <FailureScreen />;
}

function ProtectedRoute({ children }: { children: React.ReactNode }) {
  const { user, loading } = useAuth();
  if (loading) return <p className="py-20 text-center text-gray-400">Loading...</p>;
  if (!user) return <NoUser />;
  // A page instance never outlives its user.
  return <Fragment key={user.id}>{children}</Fragment>;
}

function AdminRoute({ children }: { children: React.ReactNode }) {
  const { user, loading } = useAuth();
  if (loading) return <p className="py-20 text-center text-gray-400">Loading...</p>;
  if (!user) return <NoUser />;
  return (
    <Fragment key={user.id}>
      <AdminGate role={user.role}>{children}</AdminGate>
    </Fragment>
  );
}

/**
 * Admin shows a one-time client secret. Once shown it stays mounted, hidden, while the connection
 * screen is displayed, so leaving `live` does not lose it.
 */
function AdminGate({ role, children }: { role: string; children: React.ReactNode }) {
  const { refreshUser } = useAuth();
  const conn = useConnection();
  const [shown, setShown] = useState(false);
  const live = conn === "live";
  const showAdmin = live && role === "admin";
  if (showAdmin && !shown) setShown(true);
  if (live && role !== "admin") return <Navigate to="/" replace />;
  return (
    <>
      {shown && <div hidden={!showAdmin}>{children}</div>}
      {!live && <NeedsConnection onRetry={() => refreshUser()} />}
    </>
  );
}

function DevLoginGate({ children }: { children: React.ReactNode }) {
  const { devLoginPending, devLoginError, devLogin } = useAuth();
  if (import.meta.env.DEV && devLoginPending) return <DevLogin onLogin={devLogin} error={devLoginError} />;
  return <>{children}</>;
}

export default function App() {
  return (
    <AuthProvider>
      <OfflineProvider>
      <BrowserRouter>
        <DevLoginGate>
        <OfflineBanner />
        <Routes>
          <Route path="/invite/:token" element={<AcceptInvite />} />
          <Route
            path="/"
            element={
              <ProtectedRoute>
                <Dashboard />
              </ProtectedRoute>
            }
          />
          <Route
            path="/trips/:tripId"
            element={
              <ProtectedRoute>
                <TripDetail />
              </ProtectedRoute>
            }
          />
          <Route
            path="/account"
            element={
              <ProtectedRoute>
                <Account />
              </ProtectedRoute>
            }
          />
          <Route
            path="/admin"
            element={
              <AdminRoute>
                <Admin />
              </AdminRoute>
            }
          />
        </Routes>
        <Footer />
        </DevLoginGate>
      </BrowserRouter>
      </OfflineProvider>
    </AuthProvider>
  );
}
