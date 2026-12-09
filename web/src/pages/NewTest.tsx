import { useState, type FormEvent } from "react";
import { Link, useNavigate, useSearchParams } from "react-router";
import { validateGoal } from "@lt/shared/api";
import { api, toErrorInfo } from "../api";
import { Turnstile, getTurnstileSiteKey } from "../components/Turnstile";
import { Empty, ErrorBox, ErrorList, Spinner } from "../components/ui";
import { useAsync } from "../lib/useAsync";

const EXAMPLES = [
  "Can the API hold 100 requests per second for 2 minutes with p95 under 500 ms?",
  "Ramp up to 50 rps over 30 seconds and hold for 3 minutes. Focus on read endpoints.",
  "Find the point where checkout starts to slow down, up to 200 rps for 5 minutes.",
];

export function NewTestPage() {
  const [params] = useSearchParams();
  const navigate = useNavigate();
  const { data, error, loading, reload } = useAsync(() => api.listTargets(), []);
  const [picked, setPicked] = useState<string | null>(params.get("target"));
  const [goal, setGoal] = useState("");
  const [token, setToken] = useState<string | null>(getTurnstileSiteKey() ? null : "mock-token");
  const [errors, setErrors] = useState<string[]>([]);
  const [serverError, setServerError] = useState<{ message: string; details: string[] } | null>(null);
  const [busy, setBusy] = useState(false);

  const targets = data?.targets ?? [];
  const targetId = picked && targets.some((t) => t.id === picked) ? picked : (targets[0]?.id ?? "");

  async function submit(e: FormEvent) {
    e.preventDefault();
    setServerError(null);
    const errs: string[] = [];
    if (!targetId) errs.push("targetId: choose a target");
    const g = validateGoal(goal);
    if (!g.ok) errs.push(...g.errors);
    if (!token) errs.push("Complete the human check first");
    setErrors(errs);
    if (errs.length || !g.ok || !token) return;
    setBusy(true);
    try {
      const t = await api.createTest({ targetId, goal: g.value, turnstileToken: token });
      navigate(`/tests/${t.id}`);
    } catch (err) {
      setServerError(toErrorInfo(err));
      setBusy(false);
    }
  }

  return (
    <>
      <h1>New test</h1>
      <ErrorBox error={error} title="Could not load targets" />
      {error && <button onClick={reload}>Retry</button>}
      {loading && !data && <Spinner label="Loading targets…" />}
      {data && targets.length === 0 && (
        <Empty>
          <p>You need a target before you can create a test.</p>
          <Link className="btn primary" to="/targets">Add a target</Link>
        </Empty>
      )}
      {data && targets.length > 0 && (
        <form className="card stack" onSubmit={submit} noValidate>
          <ErrorList title="Fix these first" errors={errors} />
          <ErrorBox error={serverError} title="Could not create the test" />
          <div>
            <label htmlFor="nt-target">Target</label>
            <select id="nt-target" value={targetId} onChange={(e) => setPicked(e.target.value)}>
              {targets.map((t) => (
                <option key={t.id} value={t.id}>{t.name} ({t.kind === "rest" ? "REST" : "MCP"})</option>
              ))}
            </select>
          </div>
          <div>
            <label htmlFor="nt-goal">Goal</label>
            <textarea id="nt-goal" rows={5} value={goal} onChange={(e) => setGoal(e.target.value)} maxLength={2000} aria-describedby="nt-ex" />
            <div className="hint">Don't put passwords or tokens in the goal — it's sent to the AI. If the API needs a token, you'll be asked for it when you start a run.</div>
            <div id="nt-ex" className="hint">Describe it in plain English. Examples (click to use):</div>
            <div className="examples">
              {EXAMPLES.map((ex) => (
                <button type="button" key={ex} onClick={() => setGoal(ex)}>{ex}</button>
              ))}
            </div>
          </div>
          <Turnstile onToken={setToken} onError={(m) => setServerError({ message: m, details: [] })} />
          <div><button className="primary" type="submit" disabled={busy}>{busy ? "Creating…" : "Draft a plan"}</button></div>
        </form>
      )}
    </>
  );
}
