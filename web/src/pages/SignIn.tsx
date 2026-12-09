import { useState, type CSSProperties } from "react";
import { Navigate, useNavigate } from "react-router";
import { auth } from "../auth";
import { toErrorInfo } from "../api/errors";
import { Doodle } from "../components/doodles";
import { RpsMeter } from "../components/RpsMeter";
import { ErrorBox } from "../components/ui";
import { getConfig } from "../config";
import { useUser } from "../lib/useUser";

const MARQUEE =
  "this is a load tester. it sends a lot of requests at an API you own and tells you how it held up. " +
  "please only point it at things that are yours. the AI writes the plan, you read it, and nothing runs until you approve it. " +
  "watch the p95, that is the number that matters. your server is probably fine. probably. ✿ ";

export function SignInPage() {
  const user = useUser();
  const navigate = useNavigate();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<{ message: string; details: string[] } | null>(null);
  const cognito = getConfig().auth.mode === "cognito";
  // Already signed in: leave. Not mid sign-in, though: go() navigates itself, and keeping this page
  // up until then lets the page transition break up the sign-in page instead of a blank screen.
  if (user && !busy) return <Navigate to="/" replace />;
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
    <div className="landing">
      <header>
        {/* One span per letter so they can drop in one after another (styles.css .wordmark span) */}
        <h1 className="wordmark" aria-label="LoadTester">
          {[..."LoadTester"].map((ch, i) => (
            <span key={i} aria-hidden="true" style={{ "--i": i } as CSSProperties}>{ch}</span>
          ))}
        </h1>
      </header>
      <main className="landing-main">
        <div className="marquee" aria-hidden="true">
          <div className="marquee-track">
            <span>{MARQUEE}</span>
            <span>{MARQUEE}</span>
          </div>
        </div>
        <section className="intro" aria-label="About">
          <div className="intro-doodle"><Doodle kind="panic" animated /></div>
          <div className="intro-text">
            <p className="bio">
              this is a load tester. it sends a lot of requests at an API you own and tells you how it held up.
              your server is probably fine. probably.
            </p>
            <div className="cta">
              <button className="raised primary" disabled={busy} onClick={() => go(() => auth.signIn())}>Sign in</button>
              <span className="cta-or" aria-hidden="true">or</span>
              <button className="raised" disabled={busy} onClick={() => go(() => auth.signUp())}>Create account</button>
            </div>
            {cognito && auth.googleEnabled && (
              <div className="cta">
                <button className="raised small" disabled={busy} onClick={() => go(() => auth.signInWithGoogle())}>Continue with Google</button>
              </div>
            )}
            <ErrorBox error={error} />
            {!cognito && <p className="hint">Mock mode: signing in uses a fake local user.</p>}
          </div>
          <div className="intro-word" aria-hidden="true">
            <RpsMeter />
            <span>200 OK</span>
          </div>
        </section>
      </main>
    </div>
  );
}
