import { useState } from "react";
import { Navigate, useNavigate } from "react-router";
import { auth } from "../auth";
import { useUser } from "../lib/useUser";

export function SignInPage() {
  const user = useUser();
  const navigate = useNavigate();
  const [busy, setBusy] = useState(false);
  if (user) return <Navigate to="/" replace />;
  const go = async (fn: () => Promise<void>) => {
    setBusy(true);
    await fn();
    navigate("/", { replace: true });
  };
  return (
    <main>
      <div className="pitch card">
        <h1>LoadTester</h1>
        <p>
          Register a REST API (with an OpenAPI spec) or an MCP server, describe a load-test goal in plain English,
          and review the AI-drafted k6 plan. Approve it, watch the run, and get latency results with a short report.
        </p>
        <div className="row">
          <button className="primary" disabled={busy} onClick={() => go(() => auth.signIn())}>Sign in</button>
          <button disabled={busy} onClick={() => go(() => auth.signUp())}>Create account</button>
        </div>
        <p className="hint">Mock mode: signing in uses a fake local user.</p>
      </div>
    </main>
  );
}
