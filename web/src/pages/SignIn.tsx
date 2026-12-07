import { useState } from "react";
import { Navigate, useNavigate } from "react-router";
import { auth } from "../auth";
import { toErrorInfo } from "../api/errors";
import { ErrorBox } from "../components/ui";
import { getConfig } from "../config";
import { useUser } from "../lib/useUser";

export function SignInPage() {
  const user = useUser();
  const navigate = useNavigate();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<{ message: string; details: string[] } | null>(null);
  const cognito = getConfig().auth.mode === "cognito";
  if (user) return <Navigate to="/" replace />;
  const go = async (fn: () => Promise<void>) => {
    setBusy(true);
    setError(null);
    try {
      await fn();
      // Cognito redirects away; mock sets the user, then we leave.
      if (!cognito) navigate("/", { replace: true });
    } catch (e) {
      setError(toErrorInfo(e));
      setBusy(false);
    }
  };
  return (
    <main>
      <div className="pitch card">
        <h1>LoadTester</h1>
        <p>
          Register a REST API (with an OpenAPI spec) or an MCP server, describe a load-test goal in plain English,
          and review the AI-drafted k6 plan. Approve it, watch the run, and get latency results with a short report.
        </p>
        <ErrorBox error={error} />
        <div className="row">
          <button className="primary" disabled={busy} onClick={() => go(() => auth.signIn())}>Sign in</button>
          <button disabled={busy} onClick={() => go(() => auth.signUp())}>Create account</button>
          {cognito && auth.googleEnabled && <button disabled={busy} onClick={() => go(() => auth.signInWithGoogle())}>Continue with Google</button>}
        </div>
        {!cognito && <p className="hint">Mock mode: signing in uses a fake local user.</p>}
      </div>
    </main>
  );
}
