import { useEffect, useState } from "react";
import { useNavigate } from "react-router";
import { auth } from "../auth";
import { ErrorBox, Spinner } from "../components/ui";

// StrictMode runs effects twice in dev; the code may only be exchanged once.
const inflight = new Map<string, Promise<string | null>>();

export function AuthCallbackPage() {
  const navigate = useNavigate();
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    const search = window.location.search;
    let p = inflight.get(search);
    if (!p) {
      p = auth.handleCallback(search);
      inflight.set(search, p);
    }
    let live = true;
    p.then(
      (to) => live && to !== null && navigate(to, { replace: true }),
      (e: unknown) => live && setError(e instanceof Error ? e.message : String(e)),
    );
    return () => {
      live = false;
    };
  }, [navigate]);
  if (error) {
    return (
      <main>
        <div className="card stack">
          <ErrorBox error={{ message: error, details: [] }} title="Sign-in failed" />
          <div className="row"><button className="primary" onClick={() => navigate("/signin", { replace: true })}>Back to sign in</button></div>
        </div>
      </main>
    );
  }
  return <main><Spinner label="Signing you in…" /></main>;
}
